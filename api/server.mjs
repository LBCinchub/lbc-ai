// LBC AI unified API
// Server-side only. Never put OPENAI_API_KEY in frontend code or GitHub.
// Deploy this service separately from the static/Vite frontends and set
// OPENAI_API_KEY and LBC_API_KEY as secret environment variables there.

import http from "node:http";
import { timingSafeEqual } from "node:crypto";

const PORT = Number(process.env.PORT || 8787);
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const LBC_API_KEY = process.env.LBC_API_KEY || "";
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
    return json(res, 200, { ok: true, service: "lbc-ai-api", default_model: TIERS.fast });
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

  return json(res, 404, { error: "not found" });
});

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(PORT, () => console.log(`lbc-ai-api listening on ${PORT}`));
}
