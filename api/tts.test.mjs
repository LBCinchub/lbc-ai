import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

// TTS migration tests (gpt-4o-mini-tts -> gpt-realtime-2.1-mini, Realtime API).
// Mirrors api/image.test.mjs: mocked upstream, live server on localhost,
// no real OpenAI calls. The Realtime WebSocket is mocked through the
// test-only factory hook in realtimeTts.mjs (same pattern as image.test.mjs
// replacing globalThis.fetch).
//
// Run: npm test        (from api/; see package.json "test" script)
//      node --test tts.test.mjs

process.env.OPENAI_API_KEY = "test-openai-key";
process.env.LBC_API_KEY = "test-lbc-key";
process.env.VERCEL = "1"; // do not auto-listen on import

const {
  __setWebSocketFactoryForTests,
  __resetWebSocketFactoryForTests,
  resolveTtsVoice,
  splitTtsText,
  pcmToWav,
  checkVerbatim,
} = await import("./realtimeTts.mjs");

// --- Mock Realtime WebSocket ---------------------------------------------
// Speaks the requested text back as 0.1s of silent PCM per response.create,
// with a transcript that echoes the input text (unless
// MockRealtimeSocket.transcriptFor rewrites it, for verbatim tests).

class MockRealtimeSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.sent = [];
    this.closed = false;
    MockRealtimeSocket.instances.push(this);
    queueMicrotask(() => {
      if (MockRealtimeSocket.behavior === "error-on-open") {
        this.emit("error", new Error("mock connection refused"));
        return;
      }
      this.emit("open");
    });
  }

  send(data) {
    const msg = JSON.parse(String(data));
    this.sent.push(msg);
    if (msg.type === "session.update") {
      queueMicrotask(() => {
        if (MockRealtimeSocket.behavior === "error-event") {
          this.emit("message", JSON.stringify({
            type: "error",
            error: { message: "model not found" },
          }));
          return;
        }
        this.emit("message", JSON.stringify({ type: "session.updated", session: { id: "sess_test" } }));
      });
      return;
    }
    if (msg.type === "response.create") {
      const envelope = msg?.response?.input?.[0]?.content?.[0]?.text || "";
      let text = envelope;
      try {
        text = JSON.parse(envelope).response_text || "";
      } catch {
        // Not JSON — use the raw text.
      }
      const pcm = Buffer.alloc(4800); // 0.1s of silence at 24 kHz, 16-bit mono
      const transcript = MockRealtimeSocket.transcriptFor
        ? MockRealtimeSocket.transcriptFor(text)
        : text;
      queueMicrotask(() => {
        this.emit("message", JSON.stringify({
          type: "response.output_audio.delta",
          delta: pcm.toString("base64"),
        }));
        this.emit("message", JSON.stringify({
          type: "response.output_audio_transcript.done",
          transcript,
        }));
        this.emit("message", JSON.stringify({ type: "response.done" }));
      });
      return;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.emit("close"));
  }
}
MockRealtimeSocket.instances = [];
MockRealtimeSocket.behavior = "ok";
MockRealtimeSocket.transcriptFor = null;

__setWebSocketFactoryForTests((url, options) => new MockRealtimeSocket(url, options));

const { default: server } = await import("./server.mjs");
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => {
  __resetWebSocketFactoryForTests();
  server.close();
});

test.beforeEach(() => {
  MockRealtimeSocket.instances = [];
  MockRealtimeSocket.behavior = "ok";
  MockRealtimeSocket.transcriptFor = null;
});

async function post(path, body, auth = "Bearer test-lbc-key") {
  const { request } = await import("node:http");
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = request(`${base}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: auth,
        "content-length": Buffer.byteLength(payload),
      },
    }, (res) => {
      let raw = "";
      res.on("data", (c) => { raw += c; });
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(raw || "{}") }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

function wavPcmLength(audioBase64) {
  const buf = Buffer.from(audioBase64, "base64");
  assert.equal(buf.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(buf.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(buf.readUInt16LE(20), 1); // PCM
  assert.equal(buf.readUInt16LE(22), 1); // mono
  assert.equal(buf.readUInt32LE(24), 24000);
  return buf.length - 44;
}

// --- Unit: voice mapping ---------------------------------------------------

test("voice mapping: nova and fable become shimmer, onyx becomes cedar", () => {
  assert.deepEqual(resolveTtsVoice("nova"), { voice: "shimmer", voiceRequested: "nova", voiceMapped: true });
  assert.deepEqual(resolveTtsVoice("fable"), { voice: "shimmer", voiceRequested: "fable", voiceMapped: true });
  assert.deepEqual(resolveTtsVoice("onyx"), { voice: "cedar", voiceRequested: "onyx", voiceMapped: true });
  assert.deepEqual(resolveTtsVoice("marin"), { voice: "marin", voiceRequested: "marin", voiceMapped: false });
  assert.deepEqual(resolveTtsVoice("shimmer"), { voice: "shimmer", voiceRequested: "shimmer", voiceMapped: false });
  assert.deepEqual(resolveTtsVoice(undefined), { voice: "shimmer", voiceRequested: "shimmer", voiceMapped: false });
  assert.equal(resolveTtsVoice("not-a-voice"), null);
});

test("voice mapping is case-insensitive", () => {
  assert.equal(resolveTtsVoice("NOVA").voice, "shimmer");
  assert.equal(resolveTtsVoice("Marin").voice, "marin");
});

// --- Unit: chunking and WAV -----------------------------------------------

test("splitTtsText keeps short text whole and splits long text at sentences", () => {
  assert.deepEqual(splitTtsText("Hello world."), ["Hello world."]);
  const sentence = "The quick brown fox jumps over the lazy dog. ";
  const long = sentence.repeat(60).trim(); // ~2,760 chars
  const chunks = splitTtsText(long, 1200);
  assert.equal(chunks.length, 3);
  assert.ok(chunks.every((c) => c.length <= 1200));
  assert.equal(chunks.join(" "), long);
  // Decimals are not split mid-number.
  assert.deepEqual(splitTtsText("The total is 5,109.22 dollars. That is all.", 40), [
    "The total is 5,109.22 dollars.",
    "That is all.",
  ]);
});

test("pcmToWav writes a valid 44-byte WAV header", () => {
  const wav = pcmToWav(Buffer.alloc(4800));
  assert.equal(wav.length, 44 + 4800);
  assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.readUInt32LE(4), 36 + 4800);
  assert.equal(wav.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(wav.readUInt16LE(34), 16);
});

// --- Unit: verbatim check ---------------------------------------------------

test("checkVerbatim accepts numbers spoken as words or digit by digit", () => {
  const ok = checkVerbatim(
    "Pay $140 for INV-163216 at 2297 Richardson Side Rd.",
    "Pay one hundred forty dollars for I N V one six three two one six at two two nine seven Richardson Side Road.",
  );
  assert.equal(ok.numbersOk, true);
  assert.deepEqual(ok.missingNumbers, []);
});

test("checkVerbatim flags a missing price", () => {
  const bad = checkVerbatim("Pay $140 for the tire change.", "Pay one hundred dollars for the tire change.");
  assert.equal(bad.numbersOk, false);
  assert.deepEqual(bad.missingNumbers, ["140"]);
});

test("checkVerbatim reports unchecked when no transcript arrives", () => {
  const result = checkVerbatim("Hello there.", "");
  assert.equal(result.checked, false);
  assert.equal(result.numbersOk, true); // Nothing to compare; not a failure.
});

// --- Endpoint: auth and validation ------------------------------------------

test("unauthenticated /v1/tts is 401", async () => {
  const r = await post("/v1/tts", { text: "hello" }, "Bearer wrong");
  assert.equal(r.status, 401);
});

test("validation: missing text, text over 4000 chars, unknown voice, bad instructions", async () => {
  assert.equal((await post("/v1/tts", {})).status, 400);
  assert.equal((await post("/v1/tts", { text: "x".repeat(4001) })).status, 400);
  const unknown = await post("/v1/tts", { text: "hi", voice: "not-a-voice" });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error, /marin/);
  assert.match(unknown.body.error, /cedar/);
  assert.equal((await post("/v1/tts", { text: "hi", instructions: 42 })).status, 400);
});

// --- Endpoint: happy path and mapping ---------------------------------------

test("default voice is shimmer and the response is WAV with the realtime model", async () => {
  const r = await post("/v1/tts", { text: "Hello from LBC AI" });
  assert.equal(r.status, 200);
  assert.equal(r.body.format, "wav");
  assert.equal(r.body.voice, "shimmer");
  assert.equal(r.body.voice_requested, "shimmer");
  assert.equal(r.body.voice_mapped, false);
  assert.equal(r.body.model, "gpt-realtime-2.1-mini");
  assert.equal(wavPcmLength(r.body.audio_base64), 4800);
  assert.equal(r.body.verbatim.numbersOk, true);

  const socket = MockRealtimeSocket.instances[0];
  assert.match(socket.url, /^wss:\/\/api\.openai\.com\/v1\/realtime\?model=gpt-realtime-2\.1-mini$/);
  assert.equal(socket.options.headers.authorization, "Bearer test-openai-key");
  const sessionUpdate = socket.sent.find((m) => m.type === "session.update");
  assert.equal(sessionUpdate.session.audio.output.voice, "shimmer");
  assert.deepEqual(sessionUpdate.session.output_modalities, ["audio"]);
  assert.equal(sessionUpdate.session.reasoning.effort, "minimal");
  assert.match(sessionUpdate.session.instructions, /warm, natural conversation/);
  const responseCreate = socket.sent.find((m) => m.type === "response.create");
  assert.equal(responseCreate.response.conversation, "none");
  const envelope = JSON.parse(responseCreate.response.input[0].content[0].text);
  assert.equal(envelope.response_text, "Hello from LBC AI");
  assert.equal(envelope.require_repeat_verbatim, true);
});

test("old voice nova maps to shimmer and the response says so", async () => {
  const r = await post("/v1/tts", { text: "Hello from LBC AI", voice: "nova" });
  assert.equal(r.status, 200);
  assert.equal(r.body.voice, "shimmer");
  assert.equal(r.body.voice_requested, "nova");
  assert.equal(r.body.voice_mapped, true);
  const socket = MockRealtimeSocket.instances[0];
  const sessionUpdate = socket.sent.find((m) => m.type === "session.update");
  assert.equal(sessionUpdate.session.audio.output.voice, "shimmer");
  // The shimmer character is used for the mapped nova request.
  assert.match(sessionUpdate.session.instructions, /intimate and soothing/);
});

test("old voice onyx maps to cedar", async () => {
  const r = await post("/v1/tts", { text: "Hello", voice: "onyx" });
  assert.equal(r.status, 200);
  assert.equal(r.body.voice, "cedar");
  assert.equal(r.body.voice_mapped, true);
});

test("caller instructions are appended after the human base", async () => {
  const r = await post("/v1/tts", { text: "Hello", instructions: "sound excited" });
  assert.equal(r.status, 200);
  const socket = MockRealtimeSocket.instances[0];
  const sessionUpdate = socket.sent.find((m) => m.type === "session.update");
  assert.match(sessionUpdate.session.instructions, /warm, natural conversation/);
  assert.match(sessionUpdate.session.instructions, /sound excited/);
  // Caller direction comes after the base.
  assert.ok(
    sessionUpdate.session.instructions.indexOf("warm, natural conversation") <
    sessionUpdate.session.instructions.indexOf("sound excited"),
  );
});

// --- Endpoint: verbatim failure ----------------------------------------------

test("a transcript that drops the price fails loudly with 502", async () => {
  MockRealtimeSocket.transcriptFor = (text) => text.replace("$140", "one hundred dollars");
  const r = await post("/v1/tts", { text: "Your total is $140." });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /verbatim/);
  assert.deepEqual(r.body.verbatim.missingNumbers, ["140"]);
});

// --- Endpoint: chunking -------------------------------------------------------

test("a long text issues one response.create per chunk in a single session", async () => {
  const sentence = "The quick brown fox jumps over the lazy dog. ";
  const long = sentence.repeat(60).trim();
  const r = await post("/v1/tts", { text: long });
  assert.equal(r.status, 200);
  assert.equal(r.body.chunks, 3);
  // 3 chunks x 0.1s of PCM each.
  assert.equal(wavPcmLength(r.body.audio_base64), 3 * 4800);
  const socket = MockRealtimeSocket.instances[0];
  const creates = socket.sent.filter((m) => m.type === "response.create");
  assert.equal(creates.length, 3);
  // All chunks went over the same socket/session.
  assert.equal(MockRealtimeSocket.instances.length, 1);
});

// --- Endpoint: upstream failure ------------------------------------------------

test("realtime error event becomes a 502 with the same shape as before", async () => {
  MockRealtimeSocket.behavior = "error-event";
  const r = await post("/v1/tts", { text: "Hello" });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /model not found/);
});

test("connection failure becomes a 502", async () => {
  MockRealtimeSocket.behavior = "error-on-open";
  const r = await post("/v1/tts", { text: "Hello" });
  assert.equal(r.status, 502);
});
