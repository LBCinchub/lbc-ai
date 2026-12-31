import test from "node:test";
import assert from "node:assert/strict";

// Live voice session tests (GPT-Live gpt-live-1.2, POST /v1/live/session).
// Mirrors api/image.test.mjs and the TTS migration's tts.test.mjs:
// mocked upstream, live server on localhost, no real OpenAI calls.
//
// Run: npm test        (from api/; see package.json "test" script)
//      node --test liveSession.test.mjs

process.env.OPENAI_API_KEY = "test-openai-key";
process.env.LBC_API_KEY = "test-lbc-key";
process.env.VERCEL = "1"; // do not auto-listen on import

const {
  resolveLiveVoice,
  createLiveSession,
  LiveSessionError,
  LIVE_MODEL,
  LIVE_TIMEOUT_MS,
} = await import("./liveSession.mjs");

const server = (await import("./server.mjs")).default;

const OFFER_SDP = [
  "v=0",
  "o=- 1 1 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "c=IN IP4 0.0.0.0",
  "a=mid:0",
].join("\r\n");

const ANSWER_SDP = [
  "v=0",
  "o=- 2 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "c=IN IP4 0.0.0.0",
  "a=mid:0",
].join("\r\n");

function upstreamSession(overrides = {}) {
  return {
    session: {
      id: "sess_test123",
      model: LIVE_MODEL,
      expires_at: 1790000000,
      ...overrides.session,
    },
    transport: { type: "webrtc", sdp: ANSWER_SDP, ...overrides.transport },
  };
}

function mockFetch(handler) {
  const calls = [];
  const fn = async (url, options) => {
    calls.push({ url, options });
    return handler(url, options);
  };
  fn.calls = calls;
  return fn;
}

function okJson(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

// --- resolveLiveVoice -----------------------------------------------------

test("resolveLiveVoice: default is marin, known voices pass through", () => {
  assert.equal(resolveLiveVoice(undefined).voice, "marin");
  assert.equal(resolveLiveVoice("").voice, "marin");
  assert.equal(resolveLiveVoice("marin").voice, "marin");
  assert.equal(resolveLiveVoice("shimmer").voice, "shimmer");
  assert.equal(resolveLiveVoice("cedar").voice, "cedar");
  assert.equal(resolveLiveVoice("MARIN").voice, "marin");
  assert.equal(resolveLiveVoice("alloy").voice, "alloy");
});

test("resolveLiveVoice: old Speech-API names map like the TTS migration", () => {
  assert.deepEqual(resolveLiveVoice("nova"), {
    voice: "marin",
    voiceRequested: "nova",
    voiceMapped: true,
  });
  assert.equal(resolveLiveVoice("fable").voice, "marin");
  assert.equal(resolveLiveVoice("onyx").voice, "cedar");
});

test("resolveLiveVoice: unknown voice returns null", () => {
  assert.equal(resolveLiveVoice("not-a-voice"), null);
  assert.equal(resolveLiveVoice("123"), null);
});

// --- createLiveSession (unit, mocked fetch) -------------------------------

test("createLiveSession: happy path returns session id + SDP answer", async () => {
  const fetchImpl = mockFetch(async (url, options) => {
    assert.equal(url, "https://api.openai.com/v1/live/sessions");
    const body = JSON.parse(options.body);
    assert.equal(body.session.model, LIVE_MODEL);
    assert.equal(body.session.audio.output.voice, "shimmer");
    assert.equal(body.session.delegation.type, "client");
    assert.equal(body.session.delegation.mode, undefined);
    assert.equal(body.transport.type, "webrtc");
    assert.equal(body.transport.sdp, OFFER_SDP);
    return okJson(upstreamSession());
  });
  const out = await createLiveSession({
    sdp: OFFER_SDP,
    voice: "shimmer",
    instructions: "You are LBC Auto AI.",
    surface: "lbc-auto",
    apiKey: "test-openai-key",
    fetchImpl,
  });
  assert.equal(out.sessionId, "sess_test123");
  assert.equal(out.sdpAnswer, ANSWER_SDP);
  assert.equal(out.model, LIVE_MODEL);
  assert.equal(out.voice, "shimmer");
  assert.equal(out.voiceMapped, false);
});

test("createLiveSession: missing key, bad sdp, bad voice, bad surface", async () => {
  await assert.rejects(
    createLiveSession({ sdp: OFFER_SDP, apiKey: "" }),
    (e) => e instanceof LiveSessionError && e.code === "not_configured",
  );
  await assert.rejects(
    createLiveSession({ sdp: "", apiKey: "k" }),
    (e) => e instanceof LiveSessionError && e.code === "invalid_sdp",
  );
  await assert.rejects(
    createLiveSession({ sdp: "not an sdp", apiKey: "k" }),
    (e) => e instanceof LiveSessionError && e.code === "invalid_sdp",
  );
  await assert.rejects(
    createLiveSession({ sdp: OFFER_SDP, voice: "nope", apiKey: "k" }),
    (e) => e instanceof LiveSessionError && e.code === "invalid_voice",
  );
  await assert.rejects(
    createLiveSession({ sdp: OFFER_SDP, surface: "mars", apiKey: "k" }),
    (e) => e instanceof LiveSessionError && e.code === "invalid_surface",
  );
  await assert.rejects(
    createLiveSession({
      sdp: OFFER_SDP,
      instructions: "x".repeat(60_001),
      apiKey: "k",
    }),
    (e) => e instanceof LiveSessionError && e.code === "invalid_instructions",
  );
});

test("createLiveSession: upstream 401 becomes upstream_error, no key leak", async () => {
  const fetchImpl = mockFetch(async () => okJson(
    { error: { message: "Incorrect API key provided" } },
    401,
  ));
  await assert.rejects(
    createLiveSession({ sdp: OFFER_SDP, apiKey: "bad-key", fetchImpl }),
    (e) => {
      assert.equal(e.code, "upstream_error");
      assert.equal(e.message, "Incorrect API key provided");
      assert.equal(e.details?.status, 401);
      assert.ok(!e.message.includes("bad-key"), "error must not echo the key");
      return true;
    },
  );
});

test("createLiveSession: fetch throwing becomes upstream_error", async () => {
  const fetchImpl = mockFetch(async () => {
    throw new Error("network down");
  });
  await assert.rejects(
    createLiveSession({ sdp: OFFER_SDP, apiKey: "k", fetchImpl }),
    (e) => e instanceof LiveSessionError && e.code === "upstream_error",
  );
});

test("createLiveSession: OpenAI fetch carries an explicit 15s abort timeout", async () => {
  assert.equal(LIVE_TIMEOUT_MS, 15_000);
  const fetchImpl = mockFetch(async (url, options) => {
    assert.ok(options.signal instanceof AbortSignal, "fetch must carry an AbortSignal");
    assert.equal(options.signal.aborted, false);
    return okJson(upstreamSession());
  });
  await createLiveSession({ sdp: OFFER_SDP, apiKey: "k", fetchImpl });
});

test("createLiveSession: abort/timeout rejection becomes code timeout", async () => {
  const fetchImpl = mockFetch(async () => {
    const err = new Error("The operation was aborted due to timeout");
    err.name = "TimeoutError";
    throw err;
  });
  await assert.rejects(
    createLiveSession({ sdp: OFFER_SDP, apiKey: "k", fetchImpl }),
    (e) => e instanceof LiveSessionError && e.code === "timeout",
  );
});

test("createLiveSession: non-JSON upstream body is kept as the error detail and logged", async () => {
  const html = "<html><head><title>500 Internal Server Error</title></head><body>platform error page</body></html>";
  const fetchImpl = mockFetch(async () => ({
    ok: false,
    status: 500,
    text: async () => html,
    json: async () => { throw new Error("not json"); },
  }));
  const logged = [];
  const realError = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  try {
    await assert.rejects(
      createLiveSession({ sdp: OFFER_SDP, apiKey: "k", fetchImpl }),
      (e) => {
        assert.equal(e.code, "upstream_error");
        assert.equal(e.details?.status, 500);
        assert.ok(e.message.includes("500 Internal Server Error"), "raw body snippet must survive as the detail");
        return true;
      },
    );
  } finally {
    console.error = realError;
  }
  assert.equal(logged.length, 1);
  assert.ok(logged[0].includes("status 500"), "log line carries the upstream status");
  assert.ok(logged[0].includes("platform error page"), "log line carries the body snippet");
});

// --- POST /v1/live/session (live server, mocked upstream) -----------------

let baseUrl;
test.before(async () => {
  await new Promise((resolve) => server.listen(0, resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function postLiveSession(body, { auth = true } = {}) {
  const headers = { "content-type": "application/json" };
  if (auth) headers.authorization = "Bearer test-lbc-key";
  const res = await fetch(`${baseUrl}/v1/live/session`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test("route: missing auth is 401, bad sdp is 400", async () => {
  const noAuth = await postLiveSession({ sdp: OFFER_SDP }, { auth: false });
  assert.equal(noAuth.status, 401);
  const badSdp = await postLiveSession({ sdp: "nope" });
  assert.equal(badSdp.status, 400);
  assert.match(badSdp.data.error, /sdp/i);
});

test("route: malformed JSON body still returns JSON {error, code}, never HTML", async () => {
  const res = await fetch(`${baseUrl}/v1/live/session`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer test-lbc-key" },
    body: "{not json",
  });
  assert.equal(res.status, 502);
  assert.match(res.headers.get("content-type") || "", /application\/json/);
  const data = await res.json();
  assert.equal(typeof data.error, "string");
  assert.equal(data.code, "internal_error");
});

test("route: happy path returns sdpAnswer + sessionId, no key in body", async () => {
  const realFetch = globalThis.fetch;
  // Mock only the OpenAI upstream; pass the local server call through.
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith("https://api.openai.com/")) {
      assert.equal(url, "https://api.openai.com/v1/live/sessions");
      return okJson(upstreamSession());
    }
    return realFetch(url, options);
  };
  try {
    const res = await postLiveSession({
      sdp: OFFER_SDP,
      voice: "cedar",
      surface: "lbc-hub",
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.sessionId, "sess_test123");
    assert.equal(res.data.sdpAnswer, ANSWER_SDP);
    assert.equal(res.data.voice, "cedar");
    assert.equal(JSON.stringify(res.data).includes("test-openai-key"), false);
    assert.equal(JSON.stringify(res.data).includes("test-lbc-key"), false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("route: upstream 401 becomes 502 with the upstream message intact", async () => {
  const realFetch = globalThis.fetch;
  // Mock only the OpenAI upstream; pass the local server call through.
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith("https://api.openai.com/")) {
      return okJson({ error: { message: "Incorrect API key provided" } }, 401);
    }
    return realFetch(url, options);
  };
  try {
    const res = await postLiveSession({ sdp: OFFER_SDP });
    assert.equal(res.status, 502);
    assert.equal(res.data.error, "Incorrect API key provided");
    assert.equal(res.data.code, "upstream_error");
    assert.equal(res.data.upstream_status, 401);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("route: unknown voice is 400, unknown surface is 400", async () => {
  const badVoice = await postLiveSession({ sdp: OFFER_SDP, voice: "nope" });
  assert.equal(badVoice.status, 400);
  const badSurface = await postLiveSession({ sdp: OFFER_SDP, surface: "mars" });
  assert.equal(badSurface.status, 400);
});
