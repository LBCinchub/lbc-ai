// LBC AI unified API
// Server-side only. Never put OPENAI_API_KEY in frontend code or GitHub.
// Deploy this service separately from the static/Vite frontends and set
// OPENAI_API_KEY and LBC_API_KEY as secret environment variables there.

import http from "node:http";
import { timingSafeEqual } from "node:crypto";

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
  tts: "gpt-4o-mini-tts",
};

const TEXT_MODEL = /^(gpt-|chat-latest$|o\d)/;
const hits = new Map();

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

async function readJson(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new Error("request too large");
  }
  return raw ? JSON.parse(raw) : {};
}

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

      const upstream = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${OPENAI_API_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model,
          input,
          ...(body.instructions ? { instructions: body.instructions } : {}),
          ...(body.previous_response_id ? { previous_response_id: body.previous_response_id } : {}),
        }),
      });
      const data = await upstream.json();
      if (!upstream.ok) return json(res, upstream.status, { error: data.error?.message || "OpenAI request failed" });
      return json(res, 200, {
        id: data.id,
        model: data.model || model,
        tier: body.model ? undefined : tier,
        text: extractText(data),
        usage: data.usage,
      });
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

  return json(res, 404, { error: "not found" });
});

export default server;

if (!process.env.VERCEL) {
  server.listen(PORT, () => console.log(`lbc-ai-api listening on ${PORT}`));
}
