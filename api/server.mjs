// LBC AI unified API
// Server-side only. Never put OPENAI_API_KEY in frontend code or GitHub.
// Deploy this service separately from the static/Vite frontends and set
// OPENAI_API_KEY and LBC_API_KEY as secret environment variables there.

import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import {
  speakViaRealtime,
  resolveTtsVoice,
  RealtimeTtsError,
  REALTIME_TTS_VOICES,
  REALTIME_TTS_DEFAULT_VOICE,
} from "./realtimeTts.mjs";
import { createLiveSession, LiveSessionError } from "./liveSession.mjs";
import {
  canonicalStringify,
  assemblePrompt,
  buildChatUpstreamBody,
  responseCacheKey,
  ResponseCache,
  responseCacheConfig,
} from "./promptCache.mjs";

const PORT = Number(process.env.PORT || 8787);
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const LBC_API_KEY = process.env.LBC_API_KEY || "";
const FAL_KEY = (process.env.FAL_KEY || "").replace(/\s+/g, ""); // pasted secrets may contain spaces/line breaks
// Video generation via fal.ai (bypasses Base44 integration credits).
// Default Veo 3.1 Lite: 4/6/8s clips, 16:9 or 9:16, 720p ~$0.03/s silent,
// ~$0.05/s with audio (fal pricing, verified 2026-12-22).
const VIDEO_MODEL = (process.env.VIDEO_MODEL || "fal-ai/veo3.1/lite").trim();
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean),
);

// Best-version routing, verified against the connected project's model list
// on 2026-12-22. Callers can still pass an explicit model ID.
export const TIERS = {
  best: "gpt-6.3-astra",
  balanced: "gpt-6.2-sol",
  fast: "gpt-6-luna",
  code: "gpt-6.3-astra",
  image: "gpt-image-2.6-flare",
  realtime: "gpt-realtime-2.1",
  embedding: "text-embedding-3-large",
  transcribe: "gpt-transcribe",
  tts: "gpt-realtime-2.1-mini",
};

const TEXT_MODEL = /^(gpt-|chat-latest$|o\d)/;
const hits = new Map();

// Exact-repeat response cache for /v1/chat + /v1/responses (see
// promptCache.mjs for the why and the safety rules). Configured by
// RESPONSE_CACHE / RESPONSE_CACHE_TTL_MS / RESPONSE_CACHE_MAX_ENTRIES.
const RESPONSE_CACHE_CFG = responseCacheConfig();
const responseCache = RESPONSE_CACHE_CFG.enabled
  ? new ResponseCache({ ttlMs: RESPONSE_CACHE_CFG.ttlMs, maxEntries: RESPONSE_CACHE_CFG.maxEntries })
  : null;

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function authorized(req) {
  if (!LBC_API_KEY) return false; // fail closed
  const supplied = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(supplied);
  const b = Buffer.from(LBC_API_KEY);
  return a.length === b.length && timingSafeEqual(a, b);
}

function rateLimited(req) {
  const key = req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const windowMs = 60_000;
  const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(key, recent);
  return recent.length > 60;
}

async function readJson(req, maxBytes = 1_000_000) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > maxBytes) throw new Error("request too large");
  }
  return raw ? JSON.parse(raw) : {};
}

// Sanitized upstream error: never echo keys/tokens back to callers or logs.
function upstreamError(data, fallback) {
  const msg = data?.error?.message || data?.message || fallback;
  return String(msg)
    .replace(/sk-[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/(key|token|secret|authorization)[^\s]*/gi, "$1=[redacted]")
    .slice(0, 300);
}


// Human-sounding TTS direction, sent on every /v1/tts request so callers get a
// natural voice without having to write their own instructions. Caller-supplied
// `instructions` are appended after this base (see buildTtsInstructions), so a
// caller can steer tone/style without losing the human delivery.
const HUMAN_TTS_BASE =
  "Speak like a real person in warm, natural conversation — not a robot, " +
  "announcer, or narrator reading a script. Use natural intonation and " +
  "emphasis, gentle human pauses and breathing between phrases and " +
  "sentences, and slight natural variation in pace: a little slower for " +
  "emphasis or warmth, a little quicker when excited. Let your emotion " +
  "match the content — warm and friendly for everyday talk, brighter for " +
  "good news, softer and more empathetic for serious or sad content, calm " +
  "and reassuring for instructions. Sound relaxed and present, as if " +
  "talking to one person nearby.";

// Slight per-voice character tuning on top of the human base. Voices not
// listed here (alloy, ballad, sage, verse) use the neutral fallback.
// marin is the owner-picked default (confirmed Dec 30, 2026) and carries
// the old nova wording; cedar carries the old onyx wording.
const TTS_VOICE_CHARACTER = {
  marin: "Voice character: warm, friendly feminine tone; a smile in your voice, bright but never shrill or salesy.",
  coral: "Voice character: bright, cheerful feminine tone; upbeat and expressive, with lively but natural energy.",
  shimmer: "Voice character: soft, gentle feminine tone; intimate and soothing, slightly slower and breathier, but never whispering the whole line.",
  cedar: "Voice character: deep, warm masculine tone; calm and confident, unhurried, with a reassuring low register — never booming or announcer-like.",
  echo: "Voice character: calm, clear masculine tone; steady and conversational, friendly and matter-of-fact.",
  ash: "Voice character: clear, grounded masculine tone; relaxed and sincere, with easy natural pacing.",
};
const TTS_NEUTRAL_CHARACTER =
  "Voice character: neutral, friendly tone; clear and conversational, warm without being over-the-top.";

// Merge choice: the human base + voice character always come first; caller
// instructions are appended as additional direction and win on specifics
// (e.g. "sound excited", an accent) as long as delivery stays human. The
// merged text is capped at 4000 chars — the same bound previously applied to
// caller instructions alone — by trimming the caller part, never the base.
function buildTtsInstructions(voice, callerInstructions) {
  const base = `${HUMAN_TTS_BASE} ${TTS_VOICE_CHARACTER[voice] || TTS_NEUTRAL_CHARACTER}`;
  const caller = typeof callerInstructions === "string" ? callerInstructions.trim() : "";
  if (!caller) return base;
  const prefix = `${base}\nAdditional direction from the caller (follow this where it does not conflict with sounding human above): `;
  return prefix + caller.slice(0, Math.max(0, 4000 - prefix.length));
}

const MAX_AUDIO_BYTES = 10 * 1024 * 1024; // ~10MB decoded
const MIME_EXT = { "audio/webm": "webm", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/ogg": "ogg", "audio/flac": "flac" };

function extractText(response) {
  if (typeof response.output_text === "string") return response.output_text;
  const parts = [];
  for (const item of response.output || []) {
    for (const content of item.content || []) {
      if (typeof content.text === "string") parts.push(content.text);
    }
  }
  return parts.join("");
}


// --- fal.ai video (queue API) ---
// Submit: POST https://queue.fal.run/{model}  Authorization: Key $FAL_KEY
// Poll:   GET  https://queue.fal.run/{owner}/{app}/requests/{id}/status
// Result: GET  https://queue.fal.run/{owner}/{app}/requests/{id}
// Note: status/result URLs use only the first two model segments
// (fal-ai/veo3.1), not the full endpoint path (fal-ai/veo3.1/lite).
const VIDEO_MODEL_RE = /^[a-z0-9][a-z0-9_.-]*(\/[a-z0-9][a-z0-9_.-]*)+$/i;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

function falQueueBase() {
  // Server-side construction only — never fetch a caller-supplied URL.
  if (!VIDEO_MODEL_RE.test(VIDEO_MODEL)) return null;
  const [owner, app] = VIDEO_MODEL.split("/");
  return `https://queue.fal.run/${owner}/${app}/requests`;
}

async function falFetch(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { authorization: `Key ${FAL_KEY}`, "content-type": "application/json", ...(options.headers || {}) },
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

function falDetail(data) {
  let d = data?.detail ?? data?.error ?? data?.message ?? "";
  if (Array.isArray(d)) d = d[0]?.msg || JSON.stringify(d[0] || "");
  if (d && typeof d === "object") d = d.message || d.msg || JSON.stringify(d);
  return String(d || "").replace(/(key|token|secret|authorization)[^\s]*/gi, "$1=[redacted]").slice(0, 300);
}

function videoNotConfigured(res) {
  return json(res, 503, {
    ok: false,
    error: "video_not_configured",
    message: "Video API not set up yet: FAL_KEY is missing in this deployment's environment variables. Add it in Vercel (Production) and redeploy.",
  });
}

const IMAGE_SIZES = new Set(["1024x1024", "1024x1536", "1536x1024", "auto"]);
const IMAGE_QUALITIES = new Set(["low", "medium", "high", "auto"]);
const IMAGE_FALLBACK_MODEL = "gpt-image-1";
const MAX_REFERENCE_BYTES = 8 * 1024 * 1024;
const IMAGE_MIME_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

// Image generation/edit via OpenAI (bypasses Base44 GenerateImage credits).
// Primary model is the catalogued TIERS.image; if that model is rejected as
// unknown/unavailable, retry once with gpt-image-1. Reference photo goes to
// images/edits as multipart; text-only goes to images/generations.
async function openAiImage({ prompt, size, quality, reference }) {
  const models = [TIERS.image, IMAGE_FALLBACK_MODEL].filter((m, i, a) => a.indexOf(m) === i);
  let last = null;
  for (const model of models) {
    let upstream;
    if (reference) {
      const form = new FormData();
      form.append("image", new Blob([reference.bytes], { type: reference.mime }), `reference.${IMAGE_MIME_EXT[reference.mime]}`);
      form.append("model", model);
      form.append("prompt", prompt);
      form.append("size", size);
      form.append("quality", quality);
      form.append("output_format", "png");
      upstream = await fetch("https://api.openai.com/v1/images/edits", {
        method: "POST",
        headers: { authorization: `Bearer ${OPENAI_API_KEY}` },
        body: form,
        signal: AbortSignal.timeout(180000),
      });
    } else {
      upstream = await fetch("https://api.openai.com/v1/images/generations", {
        method: "POST",
        headers: { authorization: `Bearer ${OPENAI_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ model, prompt, size, quality, n: 1, output_format: "png" }),
        signal: AbortSignal.timeout(180000),
      });
    }
    const data = await upstream.json().catch(() => ({}));
    if (upstream.ok) {
      const b64 = data?.data?.[0]?.b64_json;
      if (typeof b64 === "string" && b64) return { image_base64: b64, model };
      return { errorStatus: 502, error: "image generation returned no image" };
    }
    last = { errorStatus: upstream.status, error: upstreamError(data, "image generation failed") };
    const modelRejected = upstream.status === 404 || /model/i.test(last.error);
    if (!modelRejected) return last;
  }
  return last || { errorStatus: 502, error: "image generation failed" };
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("access-control-allow-headers", "authorization, content-type");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  }
  if (req.method === "OPTIONS") return json(res, 204, {});

  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && url.pathname === "/health") {
    return json(res, 200, { ok: true, service: "lbc-ai-api", default_model: TIERS.fast, fal_key_len: FAL_KEY.length, fal_key_colon: FAL_KEY.includes(":") });
  }

  if (!authorized(req)) return json(res, 401, { error: "unauthorized" });
  if (rateLimited(req)) return json(res, 429, { error: "rate limited" });

  if (req.method === "GET" && url.pathname === "/v1/models") {
    return json(res, 200, { tiers: TIERS, default_tier: "fast" });
  }

  if (req.method === "POST" && (url.pathname === "/v1/chat" || url.pathname === "/v1/responses")) {
    if (!OPENAI_API_KEY) return json(res, 500, { error: "OPENAI_API_KEY is not configured on the server" });
    try {
      const body = await readJson(req);
      const tier = body.tier || "fast"; // low-credit default; request tier:"best" explicitly for gpt-6.3-astra
      const model = body.model || TIERS[tier];
      if (!model || !TEXT_MODEL.test(model)) {
        return json(res, 400, { error: "choose a text model or a text tier: best, balanced, fast, code" });
      }
      const input = body.input ?? body.messages ?? body.prompt;
      if (!input) return json(res, 400, { error: "input, messages, or prompt is required" });

      // Prompt-cache stability (promptCache.mjs): build the two-zone
      // prompt — caller instructions and any leading system messages are
      // folded into ONE leading developer message inside the input (the
      // top-level instructions field is billed UNCACHED on GPT-6.2+, so it
      // is never sent), marked with a cache breakpoint; everything volatile
      // follows. A prompt_cache_key derived from the agent config (never
      // the session/request) pins the bucket, and canonical serialization
      // makes identical requests identical bytes upstream.
      const assembled = assemblePrompt({ instructions: body.instructions, input });
      const upstreamBody = buildChatUpstreamBody({
        model,
        input: assembled.input,
        stablePrefix: assembled.stablePrefix,
        previousResponseId: body.previous_response_id,
        promptCacheKey: body.prompt_cache_key,
      });

      // Exact-repeat response cache: identical request, identical answer,
      // no upstream call. Chained (previous_response_id) and streaming
      // requests always bypass — their answers depend on server-side state.
      const cacheable = responseCache !== null && !body.previous_response_id && body.stream !== true;
      const key = cacheable
        ? responseCacheKey({ model, input: assembled.input })
        : null;
      if (cacheable) {
        const hit = responseCache.get(key);
        if (hit) return json(res, 200, { ...hit, cached: true });
      }

      const upstream = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${OPENAI_API_KEY}`,
          "content-type": "application/json",
        },
        body: canonicalStringify(upstreamBody),
      });
      const data = await upstream.json();
      if (!upstream.ok) return json(res, upstream.status, { error: data.error?.message || "OpenAI request failed" });
      const payload = {
        id: data.id,
        model: data.model || model,
        tier: body.model ? undefined : tier,
        text: extractText(data),
        usage: data.usage,
      };
      if (cacheable) responseCache.set(key, payload);
      return json(res, 200, payload);
    } catch (error) {
      return json(res, 400, { error: error.message });
    }
  }


  if (req.method === "POST" && url.pathname === "/v1/video") {
    if (!FAL_KEY) return videoNotConfigured(res);
    if (!VIDEO_MODEL_RE.test(VIDEO_MODEL)) return json(res, 500, { ok: false, error: "VIDEO_MODEL is invalid" });
    try {
      const body = await readJson(req);
      const prompt = String(body.prompt || "").trim().slice(0, 4000);
      if (!prompt) return json(res, 400, { ok: false, error: "prompt is required" });
      const rawDuration = Math.round(Number(body.duration_seconds ?? body.duration ?? 8));
      const duration = [4, 6, 8].includes(rawDuration) ? rawDuration : rawDuration <= 4 ? 4 : rawDuration <= 6 ? 6 : 8;
      const aspect = body.aspect_ratio === "9:16" ? "9:16" : "16:9";
      const { res: upstream, data } = await falFetch(`https://queue.fal.run/${VIDEO_MODEL}`, {
        method: "POST",
        body: JSON.stringify({
          prompt,
          duration: `${duration}s`,
          aspect_ratio: aspect,
          resolution: "720p",
          generate_audio: body.audio !== false,
        }),
      });
      if (!upstream.ok || !data.request_id) {
        return json(res, upstream.ok ? 502 : upstream.status, {
          ok: false,
          upstream_status: upstream.status,
          error: falDetail(data) || "video submit failed",
        });
      }
      return json(res, 202, { ok: true, request_id: data.request_id, status: "IN_QUEUE", model: VIDEO_MODEL, duration_seconds: duration, aspect_ratio: aspect });
    } catch (error) {
      return json(res, 502, { ok: false, error: error.message || "video submit failed" });
    }
  }

  if (req.method === "GET" && url.pathname === "/v1/video/status") {
    if (!FAL_KEY) return videoNotConfigured(res);
    const requestId = url.searchParams.get("request_id") || "";
    if (!REQUEST_ID_RE.test(requestId)) return json(res, 400, { ok: false, error: "valid request_id is required" });
    const base = falQueueBase();
    if (!base) return json(res, 500, { ok: false, error: "VIDEO_MODEL is invalid" });
    try {
      const { res: upstream, data } = await falFetch(`${base}/${encodeURIComponent(requestId)}/status`);
      if (!upstream.ok) {
        return json(res, upstream.status, { ok: false, upstream_status: upstream.status, error: falDetail(data) || "video status failed" });
      }
      const status = String(data.status || "IN_PROGRESS").toUpperCase();
      if (status !== "COMPLETED") {
        const failed = status === "FAILED" || status === "ERROR";
        return json(res, 200, {
          ok: !failed,
          request_id: requestId,
          status: failed ? "FAILED" : status,
          ...(failed ? { error: falDetail(data) || "video generation failed" } : {}),
          ...(typeof data.queue_position === "number" ? { queue_position: data.queue_position } : {}),
        });
      }
      const { res: resultRes, data: result } = await falFetch(`${base}/${encodeURIComponent(requestId)}`);
      if (!resultRes.ok) {
        return json(res, resultRes.status, { ok: false, upstream_status: resultRes.status, request_id: requestId, status: "FAILED", error: falDetail(result) || "video result failed" });
      }
      const videoUrl = result.video?.url || result.video_url || result.url || null;
      if (!videoUrl) return json(res, 502, { ok: false, request_id: requestId, status: "FAILED", error: "video result had no video url" });
      return json(res, 200, { ok: true, request_id: requestId, status: "COMPLETED", video_url: videoUrl, model: VIDEO_MODEL });
    } catch (error) {
      return json(res, 502, { ok: false, error: error.message || "video status failed" });
    }
  }

  if (req.method === "POST" && url.pathname === "/v1/tts") {
    if (!OPENAI_API_KEY) return json(res, 500, { error: "OPENAI_API_KEY is not configured on the server" });
    try {
      const body = await readJson(req);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) return json(res, 400, { error: "text is required" });
      if (text.length > 4000) return json(res, 400, { error: "text must be at most 4000 characters" });
      // Old voice names (nova/fable/onyx) map to Realtime voices instead of
      // 400ing, so existing callers and saved voice prefs keep working.
      const resolved = resolveTtsVoice(body.voice);
      if (!resolved) {
        return json(res, 400, { error: `voice must be one of: ${[...REALTIME_TTS_VOICES].join(", ")} (nova, fable and onyx are mapped automatically to marin, marin and cedar)` });
      }
      if (body.instructions !== undefined && typeof body.instructions !== "string") {
        return json(res, 400, { error: "instructions must be a string" });
      }
      // buildTtsInstructions is reused unchanged; it receives the RESOLVED
      // voice so the per-voice character matches the voice that will speak.
      const instructions = buildTtsInstructions(resolved.voice, body.instructions);
      // The 60 s overall timeout from the old fetch call now lives inside
      // speakViaRealtime (REALTIME_TTS_TIMEOUT_MS).
      const out = await speakViaRealtime({
        text,
        voice: resolved.voice,
        instructions,
        apiKey: OPENAI_API_KEY,
      });
      if (out.verbatim?.reworded) {
        console.warn("tts verbatim: model reworded the text", JSON.stringify(out.verbatim));
      }
      return json(res, 200, {
        audio_base64: out.audio.toString("base64"),
        format: out.format, // "wav" — Realtime returns raw PCM, no ffmpeg on Vercel
        voice: out.voice,
        // Use the handler-level resolution here, not out.voiceRequested /
        // out.voiceMapped: speakViaRealtime re-resolves the already-resolved
        // voice, so its voiceRequested would report "marin" for a "nova"
        // caller instead of the name the caller actually sent.
        voice_requested: resolved.voiceRequested,
        voice_mapped: resolved.voiceMapped,
        model: out.model,
        verbatim: out.verbatim,
        chunks: out.chunks,
      });
    } catch (error) {
      const tooLarge = error.message === "request too large";
      if (tooLarge) return json(res, 413, { error: "request too large" });
      if (error instanceof RealtimeTtsError && error.code === "verbatim_mismatch") {
        // The model spoke, but dropped or changed a number/price. Fail
        // loudly rather than returning altered numbers as if correct.
        return json(res, 502, { error: `tts_verbatim_mismatch: ${error.message}`, verbatim: error.details || undefined });
      }
      if (error instanceof RealtimeTtsError) {
        return json(res, 502, { error: upstreamError({ error: { message: error.message } }, "text-to-speech request failed") });
      }
      return json(res, 502, { error: upstreamError(null, "text-to-speech request failed") });
    }
  }

  if (req.method === "POST" && url.pathname === "/v1/transcribe") {
    if (!OPENAI_API_KEY) return json(res, 500, { error: "OPENAI_API_KEY is not configured on the server" });
    try {
      // 10MB decoded audio is ~13.4MB of base64, plus JSON overhead.
      const body = await readJson(req, 15_000_000);
      if (typeof body.audio_base64 !== "string" || !body.audio_base64.trim()) {
        return json(res, 400, { error: "audio_base64 is required" });
      }
      const b64 = body.audio_base64.trim().replace(/^data:[^;,]+;base64,/i, "").replace(/\s+/g, "");
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return json(res, 400, { error: "audio_base64 is not valid base64" });
      const audio = Buffer.from(b64, "base64");
      if (!audio.length) return json(res, 400, { error: "audio_base64 decoded to empty audio" });
      if (audio.length > MAX_AUDIO_BYTES) return json(res, 413, { error: "audio must be at most 10MB" });
      const mime = typeof body.mime === "string" && /^[a-z]+\/[a-z0-9.+-]+$/i.test(body.mime.trim())
        ? body.mime.trim().toLowerCase().split(";")[0] : "audio/webm";
      let filename = typeof body.filename === "string" ? body.filename.split(/[\\/]/).pop().trim().slice(0, 128) : "";
      if (!filename) filename = `audio.${MIME_EXT[mime] || "webm"}`;
      else if (!/\.[a-z0-9]{2,5}$/i.test(filename)) filename = `${filename}.${MIME_EXT[mime] || "webm"}`;
      let language;
      if (body.language !== undefined && body.language !== null && body.language !== "") {
        if (typeof body.language !== "string" || !/^[a-z]{2,3}(-[a-z]{2,})?$/i.test(body.language.trim())) {
          return json(res, 400, { error: "language must be a code like \"en\"" });
        }
        language = body.language.trim().toLowerCase();
      }
      const form = new FormData();
      form.append("file", new Blob([audio], { type: mime }), filename);
      form.append("model", TIERS.transcribe);
      if (language) form.append("language", language);
      const upstream = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { authorization: `Bearer ${OPENAI_API_KEY}` },
        body: form,
        signal: AbortSignal.timeout(120000),
      });
      const data = await upstream.json().catch(() => ({}));
      if (!upstream.ok) return json(res, upstream.status, { error: upstreamError(data, "transcription request failed") });
      if (typeof data.text !== "string") return json(res, 502, { error: "transcription returned no text" });
      return json(res, 200, { text: data.text, model: TIERS.transcribe });
    } catch (error) {
      const tooLarge = error.message === "request too large";
      return json(res, tooLarge ? 413 : 502, { error: tooLarge ? "request too large" : upstreamError(null, "transcription request failed") });
    }
  }

  if (req.method === "POST" && url.pathname === "/v1/live/session") {
    if (!OPENAI_API_KEY) return json(res, 500, { error: "OPENAI_API_KEY is not configured on the server" });
    try {
      const body = await readJson(req);
      const out = await createLiveSession({
        sdp: body.sdp,
        voice: body.voice,
        instructions: body.instructions,
        surface: body.surface,
        apiKey: OPENAI_API_KEY,
      });
      return json(res, 200, {
        sessionId: out.sessionId,
        expiresAt: out.expiresAt,
        sdpAnswer: out.sdpAnswer,
        model: out.model,
        voice: out.voice,
        voiceRequested: out.voiceRequested,
        voiceMapped: out.voiceMapped,
      });
    } catch (error) {
      if (error instanceof LiveSessionError) {
        const status =
          error.code === "not_configured" ? 500
          : error.code === "upstream_error" || error.code === "timeout" ? 502
          : 400;
        // error.message carries OpenAI's own rejection text for upstream
        // failures; keep it (plus the upstream HTTP status) in the body
        // so the reason survives the Base44 proxy to the user's screen
        // instead of arriving as a bare status code.
        return json(res, status, {
          error: error.message,
          code: error.code,
          ...(error.details?.status ? { upstream_status: error.details.status } : {}),
        });
      }
      // ANY other throw (bad JSON body, a bug in the mint path, …) still
      // returns JSON { error, code } — never an unhandled rejection or an
      // HTML error page, which the Base44 proxy would flatten into a
      // bare, undiagnosable 502.
      const tooLarge = error?.message === "request too large";
      return json(res, tooLarge ? 413 : 502, {
        error: tooLarge ? "request too large" : upstreamError(null, "live session request failed"),
        code: tooLarge ? "request_too_large" : "internal_error",
      });
    }
  }

  if (req.method === "POST" && url.pathname === "/v1/image") {
    if (!OPENAI_API_KEY) return json(res, 500, { error: "OPENAI_API_KEY is not configured on the server" });
    try {
      const body = await readJson(req, 15_000_000);
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      if (!prompt) return json(res, 400, { error: "prompt is required" });
      if (prompt.length > 4000) return json(res, 400, { error: "prompt must be at most 4000 characters" });
      const size = body.size === undefined || body.size === null || body.size === "" ? "1024x1024" : String(body.size);
      if (!IMAGE_SIZES.has(size)) return json(res, 400, { error: `size must be one of: ${[...IMAGE_SIZES].join(", ")}` });
      const quality = body.quality === undefined || body.quality === null || body.quality === "" ? "medium" : String(body.quality).toLowerCase();
      if (!IMAGE_QUALITIES.has(quality)) return json(res, 400, { error: `quality must be one of: ${[...IMAGE_QUALITIES].join(", ")}` });
      let reference = null;
      if (body.reference_image_base64 !== undefined && body.reference_image_base64 !== null && body.reference_image_base64 !== "") {
        if (typeof body.reference_image_base64 !== "string") return json(res, 400, { error: "reference_image_base64 must be a string" });
        const b64 = body.reference_image_base64.trim().replace(/^data:[^;,]+;base64,/i, "").replace(/\s+/g, "");
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return json(res, 400, { error: "reference_image_base64 is not valid base64" });
        const bytes = Buffer.from(b64, "base64");
        if (!bytes.length) return json(res, 400, { error: "reference_image_base64 decoded to empty image" });
        if (bytes.length > MAX_REFERENCE_BYTES) return json(res, 413, { error: "reference image must be at most 8MB" });
        const mime = typeof body.reference_mime === "string" ? body.reference_mime.trim().toLowerCase().split(";")[0] : "image/png";
        if (!IMAGE_MIME_EXT[mime]) return json(res, 400, { error: "reference_mime must be image/png, image/jpeg, or image/webp" });
        reference = { bytes, mime };
      }
      const out = await openAiImage({ prompt, size, quality, reference });
      if (out.error) return json(res, out.errorStatus || 502, { error: out.error });
      return json(res, 200, { image_base64: out.image_base64, format: "png", model: out.model, size });
    } catch (error) {
      const tooLarge = error.message === "request too large";
      return json(res, tooLarge ? 413 : 502, { error: tooLarge ? "request too large" : upstreamError(null, "image generation failed") });
    }
  }

  return json(res, 404, { error: "not found" });
});

export default server;

if (!process.env.VERCEL) {
  server.listen(PORT, () => console.log(`lbc-ai-api listening on ${PORT}`));
}
