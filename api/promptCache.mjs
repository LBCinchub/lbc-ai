// Prompt-cache stability + exact-repeat response cache for /v1/chat.
//
// Why this exists (the Dec 30, 2026 OpenAI bill): gpt-6.3-astra spend was
// dominated by CACHE WRITE tokens ($60.78 in one day) while cached-input
// reads were $0.0087. OpenAI's prompt cache only pays off when the FRONT of
// the prompt is byte-identical across requests: the first differing byte
// ends the reusable prefix, and everything after it is written (and billed)
// again. This API used to forward caller prompts verbatim with no cache
// key, so any churn callers put early in the prompt — re-serialized system
// blocks, reordered JSON keys, a system message buried inside `input` —
// re-wrote the whole prefix on every call.
//
// What this module does:
//  1. canonicalStringify — deterministic JSON (object keys sorted at every
//     depth), so the same logical request is byte-identical on the wire no
//     matter which client code path serialized it.
//  2. splitStablePrefix — hoists a LEADING run of system/developer messages
//     out of a messages-style `input` into the Responses API `instructions`
//     field (which OpenAI places first), so the stable agent identity sits
//     at the very front and the growing conversation tail comes after it.
//  3. derivePromptCacheKey — a stable prompt_cache_key hashed from the
//     model + effective instructions ONLY. Never from the session, the user
//     message, or the request: the key names the agent/config, so every
//     request for the same agent config routes to the same cache bucket.
//  4. ResponseCache — an exact-repeat cache (Tarek's "if it's the same
//     question, use your memory"): a hash of the full canonical request
//     maps to the stored response for a short TTL. The full request IS the
//     full context, so a hit can only return an answer to someone who sent
//     the identical context — nothing leaks across users or agents.
//
// Phase 2 (design note only, NOT built): a semantic layer in front of the
// exact cache — embed the normalized request (TIERS.embedding), look up
// near-identical past requests by cosine similarity, and reuse the answer
// above a strict threshold. It must stay opt-in per agent: a similar-but-
// different question (different car, different price) answered from cache
// is a wrong answer served confidently, so the threshold, a per-agent
// allowlist of cacheable intents, and an audit log of semantic hits all
// land before any code does.

import { createHash } from "node:crypto";

function sha256hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// Deterministic JSON: object keys sorted recursively; array order kept;
// `undefined` object values dropped, matching JSON.stringify semantics.
export function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? "null" : canonicalStringify(v))).join(",")}]`;
  }
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(",")}}`;
}

const SYSTEM_ROLES = new Set(["system", "developer"]);

// Extract plain text from a message `content` that is either a string or an
// array of text parts (chat-style {type:"text"|"input_text", text}). Returns
// null for anything else (images, tool calls, ...) — such messages are never
// hoisted, so semantics stay exactly as the caller sent them.
function messageText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (part && typeof part === "object" && typeof part.text === "string" &&
          (part.type === "text" || part.type === "input_text" || part.type === undefined)) {
        parts.push(part.text);
      } else {
        return null;
      }
    }
    return parts.join("");
  }
  return null;
}

// Split a chat request into its stable prefix (instructions) and the rest.
// - Explicit caller `instructions` always win and are never merged or
//   reordered; input is forwarded untouched.
// - Otherwise, a leading run of system/developer messages in an array input
//   is hoisted into `instructions` (joined with "\n\n", order preserved) and
//   removed from the input. Hoisting stops at the first non-system message
//   or the first system message whose content is not plain text, and never
//   empties the input (a request of ONLY system messages is left as-is).
export function splitStablePrefix({ instructions, input } = {}) {
  if (typeof instructions === "string" && instructions) {
    return { instructions, input, hoisted: false };
  }
  if (!Array.isArray(input) || input.length < 2) {
    return { instructions: instructions || undefined, input, hoisted: false };
  }
  const texts = [];
  let i = 0;
  while (i < input.length) {
    const msg = input[i];
    if (!msg || typeof msg !== "object" || !SYSTEM_ROLES.has(msg.role)) break;
    const text = messageText(msg.content);
    if (text === null) break;
    texts.push(text);
    i += 1;
  }
  if (i === 0 || i === input.length) {
    return { instructions: instructions || undefined, input, hoisted: false };
  }
  return { instructions: texts.join("\n\n"), input: input.slice(i), hoisted: true };
}

// Stable cache identity for an agent/config: model + effective instructions.
// Deliberately excludes everything per-request (user message, history tail,
// session, timestamps) so the key changes only when the agent config does.
export function derivePromptCacheKey({ model, instructions } = {}) {
  return `lbc-${sha256hex(`${model || ""}\n${instructions || ""}`).slice(0, 32)}`;
}

// Assemble the upstream Responses API body in a fixed shape. `promptCacheKey`
// (caller-supplied) wins over the derived key. The handler serializes this
// with canonicalStringify before sending.
export function buildChatUpstreamBody({ model, instructions, input, previousResponseId, promptCacheKey } = {}) {
  const body = { model };
  if (instructions) body.instructions = instructions;
  body.input = input;
  if (previousResponseId) body.previous_response_id = previousResponseId;
  body.prompt_cache_key = promptCacheKey || derivePromptCacheKey({ model, instructions });
  return body;
}

// Exact-repeat cache key: the FULL canonical request (model + instructions +
// input). Two requests share a cache entry only if they are identical in
// every byte that can affect the answer.
export function responseCacheKey({ model, instructions, input } = {}) {
  return sha256hex(canonicalStringify({ model, instructions: instructions || "", input }));
}

// Minimal TTL + bounded-size in-memory cache with insertion-order eviction.
// Values are stored and returned as deep copies so callers cannot mutate a
// cached entry (or each other's responses) by reference.
export class ResponseCache {
  constructor({ ttlMs = 600_000, maxEntries = 500 } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.entries = new Map(); // key -> { value, expiresAt }
  }

  get(key, now = Date.now()) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (now >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh recency: re-insert so eviction drops the coldest entries.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return structuredClone(entry.value);
  }

  set(key, value, now = Date.now()) {
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, { value: structuredClone(value), expiresAt: now + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value);
    }
  }

  get size() {
    return this.entries.size;
  }
}

// Response-cache configuration from the environment. Default ON for the
// /v1/chat + /v1/responses endpoints: those handlers are non-streaming and
// every request is self-contained (the full context travels in the request
// body), so an exact-repeat hit is safe. Requests chained with
// previous_response_id, or asking for streaming, always bypass the cache.
// Set RESPONSE_CACHE=off to disable; RESPONSE_CACHE_TTL_MS and
// RESPONSE_CACHE_MAX_ENTRIES tune it.
export function responseCacheConfig(env = process.env) {
  const ttl = Number(env.RESPONSE_CACHE_TTL_MS);
  const max = Number(env.RESPONSE_CACHE_MAX_ENTRIES);
  return {
    enabled: String(env.RESPONSE_CACHE || "").toLowerCase() !== "off",
    ttlMs: Number.isFinite(ttl) && ttl > 0 ? ttl : 600_000,
    maxEntries: Number.isFinite(max) && max > 0 ? Math.floor(max) : 500,
  };
}
