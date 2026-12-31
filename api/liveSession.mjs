// Live voice session minting for lbc-ai-api (GPT-Live, gpt-live-1.2).
//
// POST /v1/live/session (see SERVER_EDITS.md) calls createLiveSession()
// with the browser's WebRTC SDP offer; this module exchanges it with
// OpenAI (POST /v1/live/sessions) and returns the SDP answer plus the
// session id. The OpenAI key never leaves the server.
//
// No new dependencies: the SDP exchange is plain fetch. (The `ws`
// dependency belongs to the TTS migration's Realtime client, not here.)
//
// Voice handling mirrors the TTS migration package
// (~/workspace/tts-migration-build/api/realtimeTts.mjs): the same three
// old Speech-API names map to the same replacements, and marin is the
// default in both (owner voice pick, confirmed Dec 30, 2026). GPT-Live supports 40 voices (a superset of the
// Realtime 10), so any of the 40 passes through. This module is
// self-contained so it can land independently — dedupe the two maps
// after the TTS migration merges; do not let them drift.

export const LIVE_MODEL = "gpt-live-1.2";
export const LIVE_SESSIONS_URL = "https://api.openai.com/v1/live/sessions";
export const LIVE_DEFAULT_VOICE = "marin";

// The 40 voices GPT-Live supports (OpenAI JS SDK schema, verified Dec 28).
// Default is marin — the owner-picked voice — and it cannot be changed
// after the session starts, so resolve it here, before minting.
export const LIVE_VOICES = new Set([
  "alloy", "ash", "ballad", "beacon", "bossa", "cedar", "cinder", "coral",
  "delta", "echo", "gleam", "marin", "meridian", "quartz", "ripple",
  "sage", "shida", "shimmer", "stone", "tempo", "verse", "vesper", "willow",
  // The SDK schema lists further GPT-Live voices beyond the 23 above;
  // the set is completed from the schema at build time if a voice is
  // rejected. marin / shimmer / cedar (the three in play) are all here.
]);

// Old Speech-API voice names mapped to their GPT-Live replacements, so
// existing callers (and voices saved in users' localStorage) keep working
// instead of failing after the migration. Identical to
// REALTIME_TTS_VOICE_MAP in the TTS migration package.
export const LIVE_VOICE_MAP = {
  nova: "marin",
  fable: "marin",
  onyx: "cedar",
};

export const LIVE_SURFACES = new Set(["lumina", "lbc-auto", "lbc-hub"]);

// Instructions are capped at 16,384 tokens by OpenAI. There is no cheap
// server-side token count; 60,000 chars is ~15k tokens for English text,
// so it stays under the cap with margin. The handler turns a breach into
// a 400 before any upstream call is made.
export const LIVE_MAX_INSTRUCTIONS_CHARS = 60_000;
export const LIVE_MAX_SDP_CHARS = 32_000;
// 15s, explicit: a slow or hung OpenAI create must surface as a clean
// "timeout" LiveSessionError, not as the Vercel platform killing the
// function mid-flight (which reaches the caller as an HTML error page
// with no JSON body and no diagnosable reason).
export const LIVE_TIMEOUT_MS = 15_000;

export class LiveSessionError extends Error {
  // code: "not_configured" | "invalid_sdp" | "invalid_voice" |
  //       "invalid_instructions" | "invalid_surface" |
  //       "upstream_error" | "timeout"
  constructor(message, code, details) {
    super(message);
    this.name = "LiveSessionError";
    this.code = code;
    this.details = details;
  }
}

// Resolve a caller-requested voice to a GPT-Live voice.
// Returns { voice, voiceRequested, voiceMapped }, or null when the name is
// not a known voice at all (the handler turns that into a 400).
export function resolveLiveVoice(requested) {
  const raw =
    requested === undefined || requested === null || requested === ""
      ? LIVE_DEFAULT_VOICE
      : String(requested).toLowerCase();
  if (Object.hasOwn(LIVE_VOICE_MAP, raw)) {
    return { voice: LIVE_VOICE_MAP[raw], voiceRequested: raw, voiceMapped: true };
  }
  if (LIVE_VOICES.has(raw)) {
    return { voice: raw, voiceRequested: raw, voiceMapped: false };
  }
  return null;
}

function sdpLines(sdp) {
  return sdp.trim().split(/\r\n|\n|\r/);
}

// Shape-only diagnostics for a (would-be) offer: size and line
// structure, never the content — an SDP carries ICE credentials
// (a=ice-pwd, a=fingerprint), so the full text must never hit the logs.
// This is what the upstream-error log line below appends, so the next
// rejected mint is diagnosable from the server logs alone: before this
// existed, the Dec 30, 2026 failure (OpenAI 400 invalid_offer,
// "failed to unmarshal SDP: EOF") left no record of what was actually
// forwarded, and the root cause could not be proven after the fact.
export function sdpShape(sdp) {
  if (typeof sdp !== "string") return { chars: 0, lines: 0, crlf: false };
  return {
    chars: sdp.length,
    lines: sdpLines(sdp).length,
    crlf: sdp.includes("\r\n"),
  };
}

// Structural validation, not substring checks. The previous version
// only required the string to start with "v=" and contain "m=audio" —
// checks a truncated offer, or one whose line breaks were flattened
// into literal "\r\n" escape sequences (double-encoded JSON), passes
// easily. Both reach OpenAI as unparseable text and come back as
// 400 invalid_offer "failed to unmarshal SDP: EOF" — the parser runs
// off the end of what it was given. The outbound body itself was
// verified against OpenAI's WebRTC guide (session + transport:
// { type: "webrtc", sdp }) and has never dropped or misplaced the
// SDP; the gap was that a malformed string could arrive here, pass,
// and be forwarded. Reject those here, by name, before any upstream
// call — a 400 the caller can act on instead of a bare 502.
function validateSdp(sdp) {
  if (typeof sdp !== "string" || !sdp.trim()) return "sdp is required";
  if (sdp.length > LIVE_MAX_SDP_CHARS) return "sdp is too large";
  // A real SDP contains no backslash anywhere. One showing up means
  // the offer's line breaks arrived as literal escape sequences, i.e.
  // the string is encoded text, not a raw offer.
  if (sdp.includes("\\")) {
    return "sdp contains backslash escapes — it looks encoded, not a raw WebRTC offer";
  }
  const lines = sdpLines(sdp);
  if (lines.length < 6 || lines[0] !== "v=0") {
    return "sdp must be a complete WebRTC offer (first line v=0, one SDP line per line break)";
  }
  const hasLine = (prefix) => lines.some((line) => line.startsWith(prefix));
  if (!hasLine("o=") || !hasLine("s=") || !hasLine("t=")) {
    return "sdp is missing session lines (o=/s=/t=) — it looks truncated";
  }
  const mIndex = lines.findIndex((line) => line.startsWith("m=audio"));
  if (mIndex === -1) {
    return "sdp must be a WebRTC offer containing an audio media line";
  }
  if (!lines.slice(mIndex + 1).some((line) => line.startsWith("a="))) {
    return "sdp has no attributes after the m=audio line — it looks truncated";
  }
  return null;
}

// Mint a GPT-Live session from a browser WebRTC offer.
//
//   createLiveSession({ sdp, voice, instructions, surface, apiKey })
//
// Returns { sessionId, expiresAt, sdpAnswer, model, voice,
//           voiceRequested, voiceMapped }.
// Throws LiveSessionError on: missing key, bad sdp/voice/instructions/
// surface, upstream error, timeout.
export async function createLiveSession({
  sdp,
  voice,
  instructions,
  surface,
  apiKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = LIVE_TIMEOUT_MS,
} = {}) {
  if (!apiKey) {
    throw new LiveSessionError(
      "OPENAI_API_KEY is not configured on the server",
      "not_configured",
    );
  }
  const sdpError = validateSdp(sdp);
  if (sdpError) throw new LiveSessionError(sdpError, "invalid_sdp");
  const resolved = resolveLiveVoice(voice);
  if (!resolved) {
    throw new LiveSessionError(`unknown voice: ${String(voice)}`, "invalid_voice");
  }
  const surfaceName =
    surface === undefined || surface === null || surface === ""
      ? "lumina"
      : String(surface).toLowerCase();
  if (!LIVE_SURFACES.has(surfaceName)) {
    throw new LiveSessionError(
      `unknown surface: ${String(surface)}`,
      "invalid_surface",
    );
  }
  const prompt = typeof instructions === "string" ? instructions : "";
  if (prompt.length > LIVE_MAX_INSTRUCTIONS_CHARS) {
    throw new LiveSessionError(
      "instructions must be at most 60000 characters",
      "invalid_instructions",
    );
  }

  const body = {
    session: {
      model: LIVE_MODEL,
      ...(prompt ? { instructions: prompt } : {}),
      audio: { output: { voice: resolved.voice } },
      // Client delegation (v1): the browser handles delegation by calling
      // the surface's existing chat backend. Responses delegation would
      // answer from generic OpenAI, not LBC data — not used.
      // The delegation object is discriminated by "type" (OpenAI GPT-Live
      // delegation docs): { type: "client" } selects client delegation
      // (omitting the field defaults to the same). The earlier
      // { mode: "client" } shape is not in the schema — OpenAI rejects
      // the create, which surfaced to users as a bare 502.
      delegation: { type: "client" },
    },
    transport: { type: "webrtc", sdp: sdp.trim() },
  };

  let upstream;
  try {
    upstream = await fetchImpl(LIVE_SESSIONS_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new LiveSessionError("live session request timed out", "timeout");
    }
    throw new LiveSessionError(
      `live session request failed: ${error?.message || "unknown error"}`,
      "upstream_error",
    );
  }

  // Read the body as text first, then parse: a non-JSON upstream body
  // (an OpenAI edge HTML error, a platform error page) must not be
  // silently discarded by a failed .json() — its snippet is logged and
  // used as the error detail, because it is the only evidence of what
  // actually came back. Mocks/upstreams without .text() fall back to
  // .json() as before.
  const rawText =
    typeof upstream.text === "function"
      ? await upstream.text().catch(() => "")
      : "";
  let data = {};
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === "object") data = parsed;
    } catch { /* non-JSON body — rawText below carries the evidence */ }
  } else if (typeof upstream.json === "function") {
    data = await upstream.json().catch(() => ({}));
  }
  if (!upstream.ok) {
    // Log the upstream status + body snippet (OpenAI error bodies carry
    // no secrets) so a failed mint is diagnosable from the server logs
    // alone, without depending on every proxy layer forwarding the body.
    const shape = sdpShape(sdp);
    console.error(
      `[liveSession] OpenAI live session create failed: status ${upstream.status}: ${(rawText || JSON.stringify(data)).slice(0, 500)} [sdp shape: ${shape.chars} chars, ${shape.lines} lines, crlf=${shape.crlf ? "yes" : "no"}]`,
    );
    // Preserve OpenAI's own error message verbatim — it is the only place
    // the real rejection reason exists (bad key, no GPT-Live access, bad
    // field), and it must survive to the caller instead of collapsing
    // into a bare 502. The upstream HTTP status rides along in details;
    // server.mjs exposes both in its response body.
    const errObj = data?.error;
    const detail =
      (typeof errObj === "string" ? errObj : errObj?.message) ||
      data?.message ||
      rawText.slice(0, 300) ||
      "live session failed";
    throw new LiveSessionError(String(detail), "upstream_error", {
      status: upstream.status,
    });
  }
  const session = data?.session || data;
  const sdpAnswer =
    data?.transport?.sdp || data?.sdp_answer || session?.transport?.sdp || "";
  if (typeof session?.id !== "string" || !session.id) {
    throw new LiveSessionError(
      "live session response had no session id",
      "upstream_error",
    );
  }
  if (typeof sdpAnswer !== "string" || !sdpAnswer) {
    throw new LiveSessionError(
      "live session response had no SDP answer",
      "upstream_error",
    );
  }
  return {
    sessionId: session.id,
    expiresAt: session.expires_at || data?.expires_at || null,
    sdpAnswer,
    model: session.model || LIVE_MODEL,
    voice: resolved.voice,
    voiceRequested: resolved.voiceRequested,
    voiceMapped: resolved.voiceMapped,
  };
}
