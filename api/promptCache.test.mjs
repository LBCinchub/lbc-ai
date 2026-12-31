import test from "node:test";
import assert from "node:assert/strict";

// Prompt-cache stability tests (see promptCache.mjs for the why: the
// Dec 30, 2026 bill was $60.78 of gpt-6.3-astra CACHE WRITES in one day
// against $0.0087 of cached reads — the prompt prefix was being rewritten
// instead of reused).
//
// Run: npm test        (from api/; see package.json "test" script)
//      node --test promptCache.test.mjs

process.env.OPENAI_API_KEY = "test-openai-key";
process.env.LBC_API_KEY = "test-lbc-key";
process.env.VERCEL = "1"; // do not auto-listen on import

const {
  canonicalStringify,
  splitStablePrefix,
  buildChatUpstreamBody,
  derivePromptCacheKey,
  responseCacheKey,
  ResponseCache,
  responseCacheConfig,
} = await import("./promptCache.mjs");

const server = (await import("./server.mjs")).default;

const AGENT_INSTRUCTIONS =
  "You are LBC Auto AI for Haj Rims & Tires. Labour is $180/hr. Alignment is $140 flat.";

// --- canonicalStringify ----------------------------------------------------

test("canonicalStringify: key order does not change the bytes", () => {
  const a = { role: "user", content: "hi", meta: { b: 2, a: 1 } };
  const b = { meta: { a: 1, b: 2 }, content: "hi", role: "user" };
  assert.equal(canonicalStringify(a), canonicalStringify(b));
});

test("canonicalStringify: arrays keep order, undefined is dropped", () => {
  assert.equal(canonicalStringify({ x: [3, 1, 2], y: undefined }), '{"x":[3,1,2]}');
  assert.notEqual(canonicalStringify([1, 2]), canonicalStringify([2, 1]));
});

// --- splitStablePrefix -----------------------------------------------------

test("splitStablePrefix: explicit instructions win, input untouched", () => {
  const input = [
    { role: "system", content: "ignored system" },
    { role: "user", content: "hello" },
  ];
  const out = splitStablePrefix({ instructions: AGENT_INSTRUCTIONS, input });
  assert.equal(out.instructions, AGENT_INSTRUCTIONS);
  assert.equal(out.input, input);
  assert.equal(out.hoisted, false);
});

test("splitStablePrefix: leading system message is hoisted into instructions", () => {
  const out = splitStablePrefix({
    input: [
      { role: "system", content: AGENT_INSTRUCTIONS },
      { role: "user", content: "how much is an alignment?" },
      { role: "assistant", content: "$140 flat." },
      { role: "user", content: "and brakes?" },
    ],
  });
  assert.equal(out.hoisted, true);
  assert.equal(out.instructions, AGENT_INSTRUCTIONS);
  assert.equal(out.input.length, 3);
  assert.equal(out.input[0].role, "user");
});

test("splitStablePrefix: system + developer run hoists in order; text parts join", () => {
  const out = splitStablePrefix({
    input: [
      { role: "system", content: [{ type: "text", text: "Part one." }, { type: "text", text: " Part two." }] },
      { role: "developer", content: "Extra rule." },
      { role: "user", content: "hi" },
    ],
  });
  assert.equal(out.instructions, "Part one. Part two.\n\nExtra rule.");
  assert.deepEqual(out.input, [{ role: "user", content: "hi" }]);
});

test("splitStablePrefix: no hoist when system is not leading, not text, or alone", () => {
  const userFirst = [
    { role: "user", content: "hi" },
    { role: "system", content: "late system" },
  ];
  assert.equal(splitStablePrefix({ input: userFirst }).hoisted, false);

  const imageSystem = [
    { role: "system", content: [{ type: "image_url", image_url: { url: "x" } }] },
    { role: "user", content: "hi" },
  ];
  assert.equal(splitStablePrefix({ input: imageSystem }).hoisted, false);

  const onlySystem = [{ role: "system", content: "just a system prompt" }];
  const out = splitStablePrefix({ input: onlySystem });
  assert.equal(out.hoisted, false);
  assert.equal(out.input, onlySystem);

  assert.equal(splitStablePrefix({ input: "a plain prompt" }).hoisted, false);
});

// --- prefix byte-stability + cache key -------------------------------------

test("prefix stability: same agent, different dynamic tails -> identical instructions and cache key", () => {
  const mk = (tail) => {
    const split = splitStablePrefix({
      input: [
        { role: "system", content: AGENT_INSTRUCTIONS },
        { role: "user", content: "first question" },
        { role: "assistant", content: "first answer" },
        { role: "user", content: tail },
      ],
    });
    return buildChatUpstreamBody({ model: "gpt-6.3-astra", instructions: split.instructions, input: split.input });
  };
  const a = mk("what time do you close?");
  const b = mk("do you have winter tires?");
  assert.equal(a.instructions, b.instructions);
  assert.equal(a.prompt_cache_key, b.prompt_cache_key);
  // The stable part of the upstream body is byte-identical; only input differs.
  const stable = (body) => canonicalStringify({ model: body.model, instructions: body.instructions, prompt_cache_key: body.prompt_cache_key });
  assert.equal(stable(a), stable(b));
  assert.notEqual(canonicalStringify(a), canonicalStringify(b));
});

test("cache key: changes with agent config or model, never with the request", () => {
  const base = derivePromptCacheKey({ model: "gpt-6.3-astra", instructions: AGENT_INSTRUCTIONS });
  assert.equal(base, derivePromptCacheKey({ model: "gpt-6.3-astra", instructions: AGENT_INSTRUCTIONS }));
  assert.notEqual(base, derivePromptCacheKey({ model: "gpt-6.3-astra", instructions: `${AGENT_INSTRUCTIONS} v2` }));
  assert.notEqual(base, derivePromptCacheKey({ model: "gpt-6-luna", instructions: AGENT_INSTRUCTIONS }));
  assert.match(base, /^lbc-[0-9a-f]{32}$/);
  // Caller-supplied key wins.
  const body = buildChatUpstreamBody({ model: "gpt-6.3-astra", instructions: AGENT_INSTRUCTIONS, input: "hi", promptCacheKey: "caller-key" });
  assert.equal(body.prompt_cache_key, "caller-key");
});

// --- ResponseCache ----------------------------------------------------------

test("ResponseCache: hit, miss, expiry, eviction, copy isolation", () => {
  const cache = new ResponseCache({ ttlMs: 1000, maxEntries: 2 });
  assert.equal(cache.get("k1", 0), undefined);
  cache.set("k1", { text: "answer" }, 0);
  assert.deepEqual(cache.get("k1", 500), { text: "answer" });
  assert.equal(cache.get("k1", 1000), undefined); // expired at TTL

  cache.set("a", { n: 1 }, 0);
  cache.set("b", { n: 2 }, 0);
  cache.set("c", { n: 3 }, 0); // over capacity -> coldest ("a") evicted
  assert.equal(cache.get("a", 1), undefined);
  assert.deepEqual(cache.get("c", 1), { n: 3 });

  const copy = cache.get("c", 2);
  copy.n = 99; // mutating the returned copy must not poison the entry
  assert.deepEqual(cache.get("c", 3), { n: 3 });
});

test("responseCacheKey: identical logical requests share a key regardless of key order", () => {
  const a = responseCacheKey({ model: "gpt-6.3-astra", instructions: AGENT_INSTRUCTIONS, input: [{ role: "user", content: "hi" }] });
  const b = responseCacheKey({ model: "gpt-6.3-astra", instructions: AGENT_INSTRUCTIONS, input: [{ content: "hi", role: "user" }] });
  const c = responseCacheKey({ model: "gpt-6.3-astra", instructions: AGENT_INSTRUCTIONS, input: [{ role: "user", content: "different" }] });
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test("responseCacheConfig: defaults on, RESPONSE_CACHE=off disables, TTL tunable", () => {
  assert.deepEqual(responseCacheConfig({}), { enabled: true, ttlMs: 600_000, maxEntries: 500 });
  assert.equal(responseCacheConfig({ RESPONSE_CACHE: "off" }).enabled, false);
  assert.equal(responseCacheConfig({ RESPONSE_CACHE_TTL_MS: "5000" }).ttlMs, 5000);
  assert.equal(responseCacheConfig({ RESPONSE_CACHE_TTL_MS: "junk" }).ttlMs, 600_000);
});

// --- /v1/chat integration: mocked upstream, live server ---------------------

let upstreamCalls = [];
const realFetch = globalThis.fetch;

function mockUpstream() {
  upstreamCalls = [];
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes("api.openai.com")) {
      upstreamCalls.push(JSON.parse(options.body));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: `resp_${upstreamCalls.length}`,
          model: "gpt-6.3-astra",
          output: [{ content: [{ text: "Alignment is $140 flat." }] }],
          usage: { input_tokens: 100, output_tokens: 10 },
        }),
      };
    }
    return realFetch(url, options);
  };
}

async function withServer(fn) {
  mockUpstream();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    globalThis.fetch = realFetch;
  }
}

async function postChat(base, body) {
  const res = await realFetch(`${base}/v1/chat`, {
    method: "POST",
    headers: { authorization: "Bearer test-lbc-key", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

test("/v1/chat: upstream body carries a stable prompt_cache_key and hoisted instructions", async () => {
  await withServer(async (base) => {
    const mk = (tail) => ({
      model: "gpt-6.3-astra",
      messages: [
        { role: "system", content: AGENT_INSTRUCTIONS },
        { role: "user", content: tail },
      ],
    });
    const r1 = await postChat(base, mk("first unique question A"));
    const r2 = await postChat(base, mk("second unique question B"));
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(upstreamCalls.length, 2);
    const [u1, u2] = upstreamCalls;
    assert.equal(u1.instructions, AGENT_INSTRUCTIONS); // hoisted out of messages
    assert.deepEqual(u1.input, [{ role: "user", content: "first unique question A" }]);
    assert.ok(u1.prompt_cache_key);
    assert.equal(u1.prompt_cache_key, u2.prompt_cache_key); // same agent -> same key, different questions
  });
});

test("/v1/chat: exact repeat is served from the response cache; chained calls bypass", async () => {
  await withServer(async (base) => {
    const body = { model: "gpt-6.3-astra", instructions: AGENT_INSTRUCTIONS, input: "repeat me exactly" };
    const r1 = await postChat(base, body);
    const r2 = await postChat(base, body);
    assert.equal(upstreamCalls.length, 1); // second call never reached OpenAI
    assert.equal(r2.data.cached, true);
    assert.equal(r2.data.text, r1.data.text);
    assert.equal(r2.data.id, r1.data.id);

    const chained = { ...body, previous_response_id: "resp_1" };
    await postChat(base, chained);
    await postChat(base, chained);
    assert.equal(upstreamCalls.length, 3); // both chained calls went upstream
  });
});
