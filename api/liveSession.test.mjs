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

// --- Round 2: the Dec 30 invalid_offer / empty-SDP failure ---------------
//
// Vercel logs for the failing production mint showed OpenAI returning
// 400 invalid_offer — "Failed to parse offer: failed to unmarshal SDP:
// EOF" — i.e. the offer OpenAI received was unparseable, while every
// validator in the chain had passed it on two substring checks. The
// outbound shape below is pinned to OpenAI's WebRTC guide (server
// posts JSON containing `session` and `transport: { type: "webrtc",
// sdp }`); the malformed-offer tests pin the structural validation
// that now rejects truncated / line-flattened / escape-encoded offers
// here instead of forwarding them into a bare 502.

// A realistic Chrome-style offer: session section, ICE credentials,
// DTLS fingerprint, candidates — the shape a browser actually sends.
const FULL_OFFER_SDP = [
  "v=0",
  "o=- 4611733050430602919 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0",
  "a=extmap-allow-mixed",
  "a=msid-semantic: WMS stream1",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 103 104 9 0 8 106 105 13 110 112 113 126",
  "c=IN IP4 0.0.0.0",
  "a=rtcp:9 IN IP4 0.0.0.0",
  "a=ice-ufrag:AbCd",
  "a=ice-pwd:abcdefghijklmnopqrstuv",
  "a=ice-options:trickle",
  "a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF",
  "a=setup:actpass",
  "a=mid:0",
  "a=sendrecv",
  "a=rtcp-mux",
  "a=ssrc:1234567890 cname:stream1",
  "a=candidate:1 1 udp 2113937151 192.168.1.10 53407 typ host generation 0 network-cost 999",
  "a=end-of-candidates",
].join("\r\n");

test("createLiveSession: outbound body is exactly the documented shape, SDP byte-identical", async () => {
  const fetchImpl = mockFetch(async (url, options) => {
    assert.equal(url, "https://api.openai.com/v1/live/sessions");
    assert.equal(options.method, "POST");
    assert.equal(options.headers["content-type"], "application/json");
    const body = JSON.parse(options.body);
    // The documented top level is exactly { session, transport }.
    assert.deepEqual(Object.keys(body).sort(), ["session", "transport"]);
    // The offer rides as the raw string in transport.sdp — not nested,
    // not encoded, not trimmed of anything but outer whitespace.
    assert.deepEqual(body.transport, { type: "webrtc", sdp: FULL_OFFER_SDP });
    assert.equal(body.session.model, LIVE_MODEL);
    assert.deepEqual(body.session.delegation, { type: "client" });
    assert.equal(body.session.audio.output.voice, "marin");
    return okJson(upstreamSession(), 201);
  });
  const out = await createLiveSession({
    sdp: FULL_OFFER_SDP,
    apiKey: "test-openai-key",
    fetchImpl,
  });
  assert.equal(out.sessionId, "sess_test123");
  assert.equal(fetchImpl.calls.length, 1);
});

test("createLiveSession: malformed offers are rejected before any upstream call", async () => {
  const cases = {
    // Line breaks flattened into literal "\r\n" escape sequences
    // (double-encoded): passes the old substring checks, reads to
    // OpenAI's parser as one line that runs into EOF.
    escaped: FULL_OFFER_SDP.split("\r\n").join("\\r\\n"),
    // Line breaks replaced by spaces: same one-line collapse.
    flattened: FULL_OFFER_SDP.split("\r\n").join(" "),
    // Truncated right after the media line: no attributes follow it.
    truncated: OFFER_SDP.split("\r\n").slice(0, 6).join("\r\n"),
    // A session line cut out of the middle.
    missingSessionLine: FULL_OFFER_SDP.split("\r\n").filter((l) => !l.startsWith("t=")).join("\r\n"),
  };
  for (const [name, sdp] of Object.entries(cases)) {
    const fetchImpl = mockFetch(async () => {
      throw new Error("upstream must not be called for a malformed offer");
    });
    await assert.rejects(
      createLiveSession({ sdp, apiKey: "k", fetchImpl }),
      (e) => e instanceof LiveSessionError && e.code === "invalid_sdp",
      `case ${name} must be invalid_sdp`,
    );
    assert.equal(fetchImpl.calls.length, 0, `case ${name} must not reach OpenAI`);
  }
});

test("createLiveSession: upstream invalid_offer keeps OpenAI's text and logs the SDP shape", async () => {
  const openAiError = {
    error: {
      message: "Failed to parse offer: failed to unmarshal SDP: EOF",
      type: "invalid_request_error",
      code: "invalid_offer",
    },
  };
  const fetchImpl = mockFetch(async () => okJson(openAiError, 400));
  const logged = [];
  const realError = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  try {
    await assert.rejects(
      createLiveSession({ sdp: FULL_OFFER_SDP, apiKey: "k", fetchImpl }),
      (e) => {
        assert.equal(e.code, "upstream_error");
        assert.equal(e.details?.status, 400);
        assert.ok(e.message.includes("failed to unmarshal SDP: EOF"));
        return true;
      },
    );
  } finally {
    console.error = realError;
  }
  assert.equal(logged.length, 1);
  assert.ok(logged[0].includes("invalid_offer") || logged[0].includes("unmarshal"), "log carries OpenAI's body");
  assert.ok(
    logged[0].includes(`[sdp shape: ${FULL_OFFER_SDP.length} chars, 21 lines, crlf=yes]`),
    "log carries the forwarded offer's shape so the next failure is diagnosable",
  );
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

test("route: escape-encoded sdp is a 400 invalid_sdp, not a 502", async () => {
  const escaped = FULL_OFFER_SDP.split("\r\n").join("\\r\\n");
  const res = await postLiveSession({ sdp: escaped });
  assert.equal(res.status, 400);
  assert.equal(res.data.code, "invalid_sdp");
  assert.match(res.data.error, /encoded/);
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
