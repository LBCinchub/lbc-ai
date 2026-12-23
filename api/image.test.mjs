import test from "node:test";
import assert from "node:assert/strict";

process.env.OPENAI_API_KEY = "test-openai-key";
process.env.LBC_API_KEY = "test-lbc-key";
process.env.VERCEL = "1"; // do not auto-listen on import

const calls = [];
let responder = () => ({ ok: true, status: 200, json: async () => ({ data: [{ b64_json: "aGVsbG8=" }] }) });
globalThis.fetch = async (url, options = {}) => {
  calls.push({ url: String(url), options });
  return responder(String(url), options);
};

const { default: server } = await import("./server.mjs");
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

async function post(path, body, auth = "Bearer test-lbc-key") {
  // Use the real fetch captured before mocking? No: call the server via http.
  const { request } = await import("node:http");
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = request(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: auth, "content-length": Buffer.byteLength(payload) },
    }, (res) => {
      let raw = "";
      res.on("data", (c) => { raw += c; });
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(raw || "{}") }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

test("unauthenticated /v1/image is 401", async () => {
  const r = await post("/v1/image", { prompt: "cat" }, "Bearer wrong");
  assert.equal(r.status, 401);
});

test("text generation uses catalogued image model, square default", async () => {
  calls.length = 0;
  responder = () => ({ ok: true, status: 200, json: async () => ({ data: [{ b64_json: "aGVsbG8=" }] }) });
  const r = await post("/v1/image", { prompt: "anime avatar" });
  assert.equal(r.status, 200);
  assert.equal(r.body.image_base64, "aGVsbG8=");
  assert.equal(r.body.format, "png");
  assert.equal(r.body.model, "gpt-image-2.6-flare");
  assert.match(calls[0].url, /images\/generations$/);
  const sent = JSON.parse(calls[0].options.body);
  assert.equal(sent.size, "1024x1024");
  assert.equal(sent.output_format, "png");
});

test("reference photo goes to images/edits multipart", async () => {
  calls.length = 0;
  const r = await post("/v1/image", {
    prompt: "anime version of me",
    reference_image_base64: Buffer.from("fakepng").toString("base64"),
    reference_mime: "image/png",
  });
  assert.equal(r.status, 200);
  assert.match(calls[0].url, /images\/edits$/);
  assert.ok(calls[0].options.body instanceof FormData);
  assert.equal(calls[0].options.body.get("model"), "gpt-image-2.6-flare");
  assert.ok(calls[0].options.body.get("image"));
});

test("unknown primary model falls back to gpt-image-1", async () => {
  calls.length = 0;
  let n = 0;
  responder = () => (++n === 1
    ? { ok: false, status: 404, json: async () => ({ error: { message: "model not found" } }) }
    : { ok: true, status: 200, json: async () => ({ data: [{ b64_json: "aGVsbG8=" }] }) });
  const r = await post("/v1/image", { prompt: "avatar" });
  assert.equal(r.status, 200);
  assert.equal(r.body.model, "gpt-image-1");
  assert.equal(calls.length, 2);
});

test("caps: prompt length, size, reference mime", async () => {
  responder = () => ({ ok: true, status: 200, json: async () => ({ data: [{ b64_json: "x" }] }) });
  assert.equal((await post("/v1/image", { prompt: "x".repeat(4001) })).status, 400);
  assert.equal((await post("/v1/image", { prompt: "a", size: "999x999" })).status, 400);
  assert.equal((await post("/v1/image", { prompt: "a", reference_image_base64: "aGVsbG8=", reference_mime: "image/gif" })).status, 400);
  assert.equal((await post("/v1/image", {})).status, 400);
});
