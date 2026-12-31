import test from "node:test";
import assert from "node:assert/strict";

// Prompt-cache stability tests (see promptCache.mjs and
// ~/workspace/cache-fix/SURVEY.md for the why: the Dec 30, 2026 bill was
// $60.78 of gpt-6.3-astra CACHE WRITES in one day against $0.0087 of
// cached reads — writes cost 1.25x input, Astra cached reads 0.05x).
//
// Run: npm test        (from api/; see package.json "test" script)
//      node --test promptCache.test.mjs

process.env.OPENAI_API_KEY = "test-openai-key";
process.env.LBC_API_KEY = "test-lbc-key";
process.env.VERCEL = "1"; // do not auto-listen on import

const {
  canonicalStringify,
  assemblePrompt,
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

// --- assemblePrompt: the two-zone structure --------------------------------

test("assemblePrompt: caller instructions become the leading developer message (never top-level)", () => {
  const out = assemblePrompt({ instructions: AGENT_INSTRUCTIONS, input: "how much is an alignment?" });
  assert.equal(out.restructured, true);
  assert.equal(out.stablePrefix, AGENT_INSTRUCTIONS);
  assert.deepEqual(out.input, [
    { role: "developer", content: AGENT_INSTRUCTIONS, prompt_cache_breakpoint: true },
    { role: "user", content: "how much is an alignment?" },
  ]);
});

test("assemblePrompt: leading system messages fold into the developer message, in order", () => {
  const out = assemblePrompt({
    input: [
      { role: "system", content: [{ type: "text", text: "Part one." }, { type: "text", text: " Part two." }] },
      { role: "developer", content: "Extra rule." },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ],
  });
  assert.equal(out.stablePrefix, "Part one. Part two.\n\nExtra rule.");
  assert.equal(out.input[0].role, "developer");
  assert.equal(out.input[0].content, out.stablePrefix);
  assert.equal(out.input[0].prompt_cache_breakpoint, true);
  assert.deepEqual(out.input.slice(1), [
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
  ]);
});

test("assemblePrompt: caller instructions come before folded system messages", () => {
  const out = assemblePrompt({
    instructions: "Top directive.",
    input: [
      { role: "system", content: AGENT_INSTRUCTIONS },
      { role: "user", content: "hi" },
    ],
  });
  assert.equal(out.stablePrefix, `Top directive.\n\n${AGENT_INSTRUCTIONS}`);
  assert.equal(out.input.length, 2);
  assert.equal(out.input[1].role, "user");
});

test("assemblePrompt: no folding when system is not leading, not text, or alone", () => {
  const userFirst = [
    { role: "user", content: "hi" },
    { role: "system", content: "late system" },
  ];
  const a = assemblePrompt({ input: userFirst });
  assert.equal(a.restructured, false);
  assert.equal(a.input, userFirst);

  const imageSystem = [
    { role: "system", content: [{ type: "image_url", image_url: { url: "x" } }] },
    { role: "user", content: "hi" },
  ];
  assert.equal(assemblePrompt({ input: imageSystem }).restructured, false);

  const onlySystem = [{ role: "system", content: "just a system prompt" }];
  const c = assemblePrompt({ input: onlySystem });
  assert.equal(c.restructured, false);
  assert.equal(c.input, onlySystem);

  const plain = assemblePrompt({ input: "a plain prompt, no instructions" });
  assert.equal(plain.restructured, false);
  assert.equal(plain.input, "a plain prompt, no instructions");
});

// --- prefix byte-stability + cache key -------------------------------------

test("prefix stability: same agent, different dynamic tails -> identical stable zone and cache key", () => {
  const mk = (tail) => {
    const assembled = assemblePrompt({
      input: [
        { role: "system", content: AGENT_INSTRUCTIONS },
        { role: "user", content: "first question" },
        { role: "assistant", content: "first answer" },
        { role: "user", content: tail },
      ],
    });
    return buildChatUpstreamBody({ model: "gpt-6.3-astra", input: assembled.input, stablePrefix: assembled.stablePrefix });
  };
  const a = mk("what time do you close?");
  const b = mk("do you have winter tires?");
  // The stable zone (first input item) is byte-identical; only the tail differs.
  assert.equal(canonicalStringify(a.input[0]), canonicalStringify(b.input[0]));
  assert.equal(a.prompt_cache_key, b.prompt_cache_key);
  assert.deepEqual(a.prompt_cache_options, { mode: "explicit" });
  assert.equal("instructions" in a, false); // top-level instructions are never sent
  assert.notEqual(canonicalStringify(a), canonicalStringify(b));
});

test("cache key: changes with agent config or model, never with the request", () => {
  const base = derivePromptCacheKey({ model: "gpt-6.3-astra", stablePrefix: AGENT_INSTRUCTIONS });
  assert.equal(base, derivePromptCacheKey({ model: "gpt-6.3-astra", stablePrefix: AGENT_INSTRUCTIONS }));
  assert.notEqual(base, derivePromptCacheKey({ model: "gpt-6.3-astra", stablePrefix: `${AGENT_INSTRUCTIONS} v2` }));
  assert.notEqual(base, derivePromptCacheKey({ model: "gpt-6-luna", stablePrefix: AGENT_INSTRUCTIONS }));
  assert.match(base, /^lbc-[0-9a-f]{32}$/);
  // Caller-supplied key wins.
  const body = buildChatUpstreamBody({ model: "gpt-6.3-astra", input: "hi", stablePrefix: AGENT_INSTRUCTIONS, promptCacheKey: "caller-key" });
  assert.equal(body.prompt_cache_key, "caller-key");
  // No stable zone -> no explicit-cache options, but a key is still derived.
  const bare = buildChatUpstreamBody({ model: "gpt-6-luna", input: "hi", stablePrefix: "" });
  assert.equal(bare.prompt_cache_options, undefined);
  assert.match(bare.prompt_cache_key, /^lbc-[0-9a-f]{32}$/);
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
  const a = responseCacheKey({ model: "gpt-6.3-astra", input: [{ role: "user", content: "hi" }] });
  const b = responseCacheKey({ model: "gpt-6.3-astra", input: [{ content: "hi", role: "user" }] });
  const c = responseCacheKey({ model: "gpt-6.3-astra", input: [{ role: "user", content: "different" }] });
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

// usageQueue: optional array of usage objects handed out one per upstream
// call (the last one repeats), to simulate OpenAI's cache accounting.
function mockUpstream(usageQueue) {
  upstreamCalls = [];
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes("api.openai.com")) {
      upstreamCalls.push(JSON.parse(options.body));
      const usage = usageQueue
        ? usageQueue[Math.min(upstreamCalls.length - 1, usageQueue.length - 1)]
        : { input_tokens: 100, output_tokens: 10 };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: `resp_${upstreamCalls.length}`,
          model: "gpt-6.3-astra",
          output: [{ content: [{ text: "Alignment is $140 flat." }] }],
          usage,
        }),
      };
    }
    return realFetch(url, options);
  };
}

async function withServer(fn, usageQueue) {
  mockUpstream(usageQueue);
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

test("/v1/chat: upstream body has developer-message prefix, breakpoint, stable key, no top-level instructions", async () => {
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
    assert.equal("instructions" in u1, false); // billed uncached on Astra — never sent
    assert.equal(u1.input[0].role, "developer");
    assert.equal(u1.input[0].content, AGENT_INSTRUCTIONS);
    assert.equal(u1.input[0].prompt_cache_breakpoint, true);
    assert.deepEqual(u1.input[1], { role: "user", content: "first unique question A" });
    assert.deepEqual(u1.prompt_cache_options, { mode: "explicit" });
    assert.ok(u1.prompt_cache_key);
    assert.equal(u1.prompt_cache_key, u2.prompt_cache_key); // same agent -> same key, different questions
    assert.equal(canonicalStringify(u1.input[0]), canonicalStringify(u2.input[0])); // stable zone byte-identical
  });
});

test("/v1/chat: usage numbers surface cached_tokens rising and cache_write_tokens falling on repeat calls", async () => {
  // Simulates OpenAI's accounting across two calls for the same agent with
  // different user turns: call 1 writes the prefix, call 2 reads it. The
  // handler must (a) send byte-identical stable zones + the same cache key
  // (the precondition for those numbers) and (b) surface `usage` verbatim
  // so the effect is measurable in production logs/responses. Live
  // verification against the real API happens post-deploy; this harness
  // mocks the upstream.
  const cold = { input_tokens: 950, output_tokens: 10, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 900 } };
  const warm = { input_tokens: 950, output_tokens: 10, input_tokens_details: { cached_tokens: 900, cache_write_tokens: 40 } };
  await withServer(async (base) => {
    const mk = (tail) => ({ model: "gpt-6.3-astra", instructions: AGENT_INSTRUCTIONS, input: tail });
    const r1 = await postChat(base, mk("numbers check question one"));
    const r2 = await postChat(base, mk("numbers check question two"));
    assert.equal(r1.data.usage.input_tokens_details.cache_write_tokens, 900);
    assert.equal(r1.data.usage.input_tokens_details.cached_tokens, 0);
    assert.equal(r2.data.usage.input_tokens_details.cached_tokens, 900);
    assert.equal(r2.data.usage.input_tokens_details.cache_write_tokens, 40);
    const [u1, u2] = upstreamCalls;
    assert.equal(canonicalStringify(u1.input[0]), canonicalStringify(u2.input[0]));
    assert.equal(u1.prompt_cache_key, u2.prompt_cache_key);
  }, [cold, warm]);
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
