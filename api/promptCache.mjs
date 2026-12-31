// Prompt-cache stability + exact-repeat response cache for /v1/chat.
//
// Why this exists (the Dec 30, 2026 OpenAI bill): gpt-6.3-astra spend was
// dominated by CACHE WRITE tokens ($60.78 in one day) while cached-input
// reads were $0.0087. Per OpenAI's prompt-caching guide (see the survey in
// ~/workspace/cache-fix/SURVEY.md), cache writes cost 1.25x the input rate
// and cached reads on Astra cost 0.05x — a 25x spread on the same tokens.
// OpenAI reuses the KV state of the rendered prompt PREFIX only when it
// matches exactly, token for token, up to a cache breakpoint. This API used
// to forward caller prompts verbatim with no cache key, so any churn
// callers put early in the prompt — re-serialized system blocks, reordered
// JSON keys, per-request values in the stable zone — re-wrote the whole
// prefix on every call.
//
// The two-zone structure this module builds (survey §2):
//   Zone 1 (stable): ONE leading `developer` message inside `input` holding
//     the agent's instructions, byte-identical on every request for the
//     same agent/config, marked with an explicit cache breakpoint, plus
//     `prompt_cache_options.mode: "explicit"` and one stable
//     `prompt_cache_key` per agent/config.
//   Zone 2 (volatile): everything else — conversation history, the new user
//     turn, per-request data — after the breakpoint, free to change.
//
// Why a developer message and not the Responses API `instructions` field:
// on GPT-6.2+ (including gpt-6.3-astra) top-level `instructions` are
// appended AFTER `input` and billed at the UNCACHED rate on every request,
// even identical ones. Inside `input`, the same text can sit in the cached
// prefix. So this module never sends top-level `instructions` upstream.
//
// Exact-repeat response cache (Tarek's "if it's the same question, use
// your memory"): a hash of the full canonical request maps to the stored
// response for a short TTL. The full request IS the full context, so a hit
// can only return an answer to someone who sent the identical context —
// nothing leaks across users or agents, and there are no false hits.
//
// Semantic (fuzzy) caching is deliberately NOT built, and is not planned
// for this API's traffic: LiteLLM's docs warn it "is designed for
// single-shot prompts; on multi-turn or agentic traffic it will replay
// stale responses", and Portkey's semantic cache refuses requests over 4
// messages / 8,191 tokens — i.e. most of what this API serves. If a future
// single-shot endpoint (FAQ-style, one turn) ever wants it, it goes in as a
// separate per-tenant tier with a >=0.95 threshold and an audit log of
// every hit — never in front of agent conversations.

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
// moved, so semantics stay exactly as the caller sent them.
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

// Assemble the two-zone prompt. Returns { input, stablePrefix, restructured }
// where `input` is what goes upstream and `stablePrefix` is the stable-zone
// text ("" when there is none).
//
// - Caller `instructions` (the field that would be billed uncached) become
//   the FIRST part of the leading developer message.
// - A leading run of system/developer messages in a messages-style input is
//   folded into that same developer message (order preserved, joined with
//   "\n\n") and removed from the volatile zone. Folding stops at the first
//   non-system message or non-text content, and never empties the input:
//   a request of ONLY system messages with no caller instructions is left
//   exactly as sent.
// - A string input with instructions becomes [developer, user] items.
// - With no instructions anywhere, the input is forwarded untouched.
export function assemblePrompt({ instructions, input } = {}) {
  const prefixParts = [];
  if (typeof instructions === "string" && instructions) prefixParts.push(instructions);

  let rest = input;
  if (Array.isArray(input)) {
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
    if (texts.length > 0 && (i < input.length || prefixParts.length > 0)) {
      prefixParts.push(...texts);
      rest = input.slice(i);
    }
  }

  if (prefixParts.length === 0) {
    return { input, stablePrefix: "", restructured: false };
  }
  const stablePrefix = prefixParts.join("\n\n");
  const developerMessage = {
    role: "developer",
    content: stablePrefix,
    prompt_cache_breakpoint: true, // explicit breakpoint at the zone boundary
  };
  if (typeof input === "string") {
    return { input: [developerMessage, { role: "user", content: input }], stablePrefix, restructured: true };
  }
  if (Array.isArray(input)) {
    return { input: [developerMessage, ...rest], stablePrefix, restructured: true };
  }
  // Degenerate non-string/non-array input: wrap it so nothing is dropped.
  return { input: [developerMessage, input], stablePrefix, restructured: true };
}

// Stable cache identity for an agent/config: model + the stable-zone text.
// Deliberately excludes everything per-request (user message, history tail,
// session, timestamps) so the key changes only when the agent config does.
export function derivePromptCacheKey({ model, stablePrefix } = {}) {
  return `lbc-${sha256hex(`${model || ""}\n${stablePrefix || ""}`).slice(0, 32)}`;
}

// Assemble the upstream Responses API body. NEVER carries top-level
// `instructions` (billed uncached on GPT-6.2+). `promptCacheKey`
// (caller-supplied) wins over the derived key. `prompt_cache_options.mode`
// is set to "explicit" only when a breakpoint marker was placed (i.e. a
// stable zone exists). The handler serializes this with
// canonicalStringify before sending.
export function buildChatUpstreamBody({ model, input, stablePrefix, previousResponseId, promptCacheKey } = {}) {
  const body = { model, input };
  if (previousResponseId) body.previous_response_id = previousResponseId;
  body.prompt_cache_key = promptCacheKey || derivePromptCacheKey({ model, stablePrefix });
  if (stablePrefix) body.prompt_cache_options = { mode: "explicit" };
  return body;
}

// Exact-repeat cache key: the FULL canonical request (model + final input,
// stable zone included). Two requests share a cache entry only if they are
// identical in every byte that can affect the answer.
export function responseCacheKey({ model, input } = {}) {
  return sha256hex(canonicalStringify({ model, input }));
}

// Minimal TTL + bounded-size in-memory cache with insertion-order eviction.
// Values are stored and returned as deep copies so callers cannot mutate a
// cached entry (or each other's responses) by reference.
// Note: on serverless this lives per warm instance — it catches repeats
// that land on the same instance within the TTL. A shared store (the
// survey's Upstash Redis recommendation) is the upgrade path if hit rates
// need to span instances; the key/value contract here already matches it.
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
