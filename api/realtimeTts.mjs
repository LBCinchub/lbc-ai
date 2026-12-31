// api/realtimeTts.mjs
// Text-to-speech via OpenAI gpt-realtime-2.1-mini on the Realtime API.
//
// Why this file exists
// --------------------
// OpenAI shuts down tts-1, tts-1-hd and gpt-4o-mini-tts on 2027-01-06.
// There is NO REST replacement: gpt-realtime-2.1-mini "can't run on
// /v1/audio/speech" — it only runs on the Realtime API (WebSocket / WebRTC /
// SIP). The old /v1/tts handler called POST /v1/audio/speech; this module
// replaces that upstream call with a per-request Realtime session, while the
// public POST /v1/tts contract stays the same (see SERVER_EDITS.md).
//
// Transport choice: the `ws` package, NOT Node's built-in global WebSocket.
// The Realtime endpoint requires an `Authorization: Bearer <OPENAI_API_KEY>`
// header on the WebSocket handshake, and the built-in WebSocket constructor
// accepts only (url, protocols) — it cannot send custom headers. `ws`
// supports `headers` in its options. `ws` is a plain Node dependency, it
// installs from api/package.json and works in the Vercel Node runtime.
// (If the service ever moves to a runtime where `ws` cannot be installed,
// the socket factory is injectable: pass `createWebSocket` to
// speakViaRealtime, or set it with __setWebSocketFactoryForTests in tests.)
//
// Audio format: Realtime streams raw PCM16 mono at 24 kHz. There is no
// ffmpeg in the Vercel Node runtime, so this module wraps the PCM in a WAV
// header (zero dependencies) and /v1/tts now returns format "wav" instead
// of "mp3".
//
// Verbatim: the model is conversational and may reword text. The text is
// sent wrapped as { response_text, require_repeat_verbatim: true } and the
// spoken transcript (response.output_audio_transcript.done) is compared with
// the input. A missing number or price (e.g. "$140", "INV-163216") FAILS
// the request with a verbatim_mismatch error — altered numbers must never
// be returned as if they were the requested text. General prose rewording
// is reported in the returned `verbatim` object but does not fail the
// request on its own (see checkVerbatim).
//
// Sessions: one Realtime session per request (stateless, fits serverless).
// Long texts (up to 4000 chars) are split into sentence chunks and spoken
// with sequential response.create calls inside the one session, then the
// PCM is concatenated. The whole synthesis is bounded by an overall
// timeout (default 60 s, matching the old upstream timeout and the Vercel
// Hobby function limit). A 4000-char text is ~5 minutes of speech and may
// exceed that bound — see BUILD_NOTES.md.

import WebSocket from "ws";

export const REALTIME_TTS_MODEL = "gpt-realtime-2.1-mini";
export const REALTIME_TTS_URL = `wss://api.openai.com/v1/realtime?model=${REALTIME_TTS_MODEL}`;
export const REALTIME_TTS_SAMPLE_RATE = 24000;
export const REALTIME_TTS_DEFAULT_VOICE = "shimmer";

// The 10 voices gpt-realtime-2.1-mini supports. fable, nova and onyx do NOT
// exist here — see REALTIME_TTS_VOICE_MAP below.
export const REALTIME_TTS_VOICES = new Set([
  "alloy", "ash", "ballad", "coral", "echo",
  "sage", "shimmer", "verse", "marin", "cedar",
]);

// Old Speech-API voice names mapped to their Realtime replacements, so
// existing callers (and voices saved in users' localStorage) keep working
// instead of failing with a 400 after the migration.
export const REALTIME_TTS_VOICE_MAP = {
  nova: "shimmer",
  fable: "shimmer",
  onyx: "cedar",
};

export const REALTIME_TTS_TIMEOUT_MS = 60000;
export const REALTIME_TTS_MAX_CHUNK_CHARS = 1200;

export class RealtimeTtsError extends Error {
  // code: "not_configured" | "invalid_text" | "invalid_voice" |
  //       "upstream_error" | "timeout" | "no_audio" | "verbatim_mismatch"
  constructor(message, code, details) {
    super(message);
    this.name = "RealtimeTtsError";
    this.code = code;
    this.details = details;
  }
}

// Resolve a caller-requested voice to a Realtime voice.
// Returns { voice, voiceRequested, voiceMapped }, or null when the name is
// not a known voice at all (the handler turns that into a 400).
export function resolveTtsVoice(requested) {
  const raw =
    requested === undefined || requested === null || requested === ""
      ? REALTIME_TTS_DEFAULT_VOICE
      : String(requested).toLowerCase();
  if (Object.hasOwn(REALTIME_TTS_VOICE_MAP, raw)) {
    return { voice: REALTIME_TTS_VOICE_MAP[raw], voiceRequested: raw, voiceMapped: true };
  }
  if (REALTIME_TTS_VOICES.has(raw)) {
    return { voice: raw, voiceRequested: raw, voiceMapped: false };
  }
  return null;
}

// Split text into sentence chunks of at most maxChars, for sequential
// response.create calls. Splits only on sentence ends followed by
// whitespace (so decimals like 5,109.22 and abbreviations mid-sentence are
// not split); an over-long single sentence is hard-split at a word
// boundary. Joining the chunks with a single space reproduces the input.
export function splitTtsText(text, maxChars = REALTIME_TTS_MAX_CHUNK_CHARS) {
  const clean = String(text || "").trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const parts = clean.split(/(?<=[.!?])\s+(?=[A-Z0-9"“'(\[])/);
  const chunks = [];
  let current = "";
  const pushCurrent = () => {
    if (!current) return;
    while (current.length > maxChars) {
      let cut = current.lastIndexOf(" ", maxChars);
      if (cut <= 0) cut = maxChars;
      chunks.push(current.slice(0, cut));
      current = current.slice(cut).trimStart();
    }
    if (current) chunks.push(current);
    current = "";
  };
  for (const part of parts) {
    if (!part) continue;
    if (current && current.length + 1 + part.length > maxChars) pushCurrent();
    current = current ? `${current} ${part}` : part;
  }
  pushCurrent();
  return chunks;
}

// Wrap raw PCM16 mono audio in a 44-byte WAV header. No dependencies.
export function pcmToWav(pcm, sampleRate = REALTIME_TTS_SAMPLE_RATE) {
  const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate (16-bit mono)
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// ---- Verbatim checking (numbers and prices) -------------------------------
// Spoken transcripts spell numbers out ("one hundred forty", or digit by
// digit: "one six three two one six" for INV-163216), so the check parses
// number words back to digits instead of comparing raw strings.

const NUMBER_ONES = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13,
  fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19,
};
const NUMBER_TENS = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const NUMBER_SCALES = { hundred: 100, thousand: 1000, million: 1000000, billion: 1000000000 };

function parseNumberRun(run) {
  let total = 0;
  let current = 0;
  let seen = false;
  for (const word of run) {
    if (word in NUMBER_ONES) {
      current += NUMBER_ONES[word];
      seen = true;
    } else if (word in NUMBER_TENS) {
      current += NUMBER_TENS[word];
      seen = true;
    } else if (word === "hundred") {
      current = (current || 1) * 100;
      seen = true;
    } else if (word in NUMBER_SCALES) {
      total += (current || 1) * NUMBER_SCALES[word];
      current = 0;
      seen = true;
    }
  }
  return seen ? total + current : null;
}

// All digit sequences a spoken transcript contains, as digit strings:
// literal digits ("140") plus number words parsed back to digits
// ("one hundred forty" -> "140", "one six three" -> "163").
export function spokenNumbers(transcript) {
  const found = [];
  if (!transcript) return found;
  const text = String(transcript);
  for (const match of text.matchAll(/\d[\d,]*/g)) {
    found.push(match[0].replace(/,/g, ""));
  }
  const tokens = text
    .toLowerCase()
    .replace(/-/g, " ")
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const isNumberWord = (w) => w in NUMBER_ONES || w in NUMBER_TENS || w in NUMBER_SCALES;
  let i = 0;
  while (i < tokens.length) {
    if (!isNumberWord(tokens[i])) {
      i++;
      continue;
    }
    const run = [];
    let j = i;
    while (j < tokens.length && (isNumberWord(tokens[j]) || tokens[j] === "and")) {
      if (tokens[j] !== "and") run.push(tokens[j]);
      j++;
    }
    if (run.length) {
      const value = parseNumberRun(run);
      if (value !== null) found.push(String(value));
      // Digit-by-digit reading: "one six three two one six" -> "163216".
      if (run.length >= 2 && run.every((w) => w in NUMBER_ONES && NUMBER_ONES[w] <= 9)) {
        found.push(run.map((w) => String(NUMBER_ONES[w])).join(""));
      }
    }
    i = Math.max(j, i + 1);
  }
  return [...new Set(found)];
}

// Digit sequences the input text contains ("$140" -> "140",
// "INV-163216" -> "163216", "$5,109.22" -> "5109" and "22").
export function expectedNumbers(text) {
  const found = [];
  for (const match of String(text || "").matchAll(/\d[\d,]*/g)) {
    for (const part of match[0].split(".")) {
      const digits = part.replace(/,/g, "");
      if (digits) found.push(digits);
    }
  }
  return [...new Set(found)];
}

// Compare what was asked for with what the model actually spoke.
// - numbersOk: every digit sequence in the input also appears in the
//   transcript (as digits or as number words). This is the fail-loud check.
// - reworded: advisory only — token overlap below 0.75 suggests the model
//   reworded the prose. Numbers-heavy short texts can trip this even when
//   the numbers are right, so it never fails a request on its own.
// - checked: false when no transcript was received at all (nothing to
//   compare); in that case numbers cannot be verified and ok stays true,
//   but the caller should log it.
export function checkVerbatim(expected, spoken) {
  const expectedNums = expectedNumbers(expected);
  const spokenNums = spoken ? spokenNumbers(spoken) : [];
  const missingNumbers = expectedNums.filter((n) => !spokenNums.includes(n));
  const normalize = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const expectedTokens = new Set(normalize(expected).split(" ").filter(Boolean));
  const spokenTokens = new Set(normalize(spoken).split(" ").filter(Boolean));
  let tokenOverlap = 1;
  if (expectedTokens.size) {
    let hits = 0;
    for (const token of expectedTokens) if (spokenTokens.has(token)) hits++;
    tokenOverlap = hits / expectedTokens.size;
  }
  const checked = typeof spoken === "string" && spoken.trim().length > 0;
  const numbersOk = missingNumbers.length === 0;
  const reworded = checked && tokenOverlap < 0.75;
  return {
    checked,
    ok: !checked || numbersOk,
    numbersOk,
    reworded,
    tokenOverlap: Number(tokenOverlap.toFixed(3)),
    expectedNumbers: expectedNums,
    spokenNumbers: spokenNums,
    missingNumbers,
  };
}

// ---- WebSocket factory (injectable for tests) -----------------------------

let testWebSocketFactory = null;

// Test-only hook, mirroring how api/image.test.mjs replaces globalThis.fetch:
// install a mock WebSocket constructor before importing server.mjs.
export function __setWebSocketFactoryForTests(factory) {
  testWebSocketFactory = factory;
}
export function __resetWebSocketFactoryForTests() {
  testWebSocketFactory = null;
}

function createWebSocket(url, options, injectedFactory) {
  const factory = injectedFactory || testWebSocketFactory || ((u, o) => new WebSocket(u, o));
  return factory(url, options);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---- Main entry point ------------------------------------------------------
//
// speakViaRealtime({ text, voice, instructions, apiKey, ... })
//   text: string, required, up to 4000 chars (validated by the handler).
//   voice: a resolved Realtime voice id (use resolveTtsVoice first), or a
//     raw requested name — it is resolved again here as a safety net.
//   instructions: session instructions (buildTtsInstructions output).
//   apiKey: the server-side OPENAI_API_KEY.
//   timeoutMs: overall deadline for the whole synthesis (default 60 s).
//   chunkChars: max chars per response.create (default 1200).
//   createWebSocket: optional socket factory (tests).
//   logger: optional { warn, error } — defaults to silent.
//
// Returns {
//   audio: Buffer (WAV, PCM16 mono 24 kHz),
//   format: "wav",
//   voice, voiceRequested, voiceMapped,
//   model: "gpt-realtime-2.1-mini",
//   transcript: what the model actually spoke (all chunks joined),
//   verbatim: checkVerbatim result per chunk + combined,
//   durationSeconds, chunks,
// }
// Throws RealtimeTtsError on: missing key, bad voice, upstream error,
// timeout, empty audio, or a verbatim number mismatch.
export async function speakViaRealtime({
  text,
  voice,
  instructions,
  apiKey,
  timeoutMs = REALTIME_TTS_TIMEOUT_MS,
  chunkChars = REALTIME_TTS_MAX_CHUNK_CHARS,
  createWebSocket: injectedFactory,
  logger,
}) {
  if (!apiKey) {
    throw new RealtimeTtsError("OPENAI_API_KEY is not configured", "not_configured");
  }
  const cleanText = typeof text === "string" ? text.trim() : "";
  if (!cleanText) {
    throw new RealtimeTtsError("text is required", "invalid_text");
  }
  const resolved = resolveTtsVoice(voice);
  if (!resolved) {
    throw new RealtimeTtsError(`unknown voice: ${String(voice)}`, "invalid_voice");
  }
  const chunks = splitTtsText(cleanText, chunkChars);

  const warn = (...args) => logger?.warn?.(...args);

  return new Promise((resolve, reject) => {
    let settled = false;
    let socket = null;
    let timer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      try {
        socket?.close();
      } catch {
        // Socket already closed; nothing to do.
      }
      socket = null;
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const succeed = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    timer = setTimeout(() => {
      fail(new RealtimeTtsError("realtime text-to-speech timed out", "timeout"));
    }, timeoutMs);

    const sessionUpdated = deferred();
    const finishedChunks = [];
    let currentChunk = null;

    try {
      socket = createWebSocket(REALTIME_TTS_URL, {
        headers: { authorization: `Bearer ${apiKey}` },
      }, injectedFactory);
    } catch (error) {
      fail(new RealtimeTtsError(error?.message || "could not open realtime session", "upstream_error"));
      return;
    }

    socket.on("error", (error) => {
      fail(new RealtimeTtsError(error?.message || "realtime websocket error", "upstream_error"));
    });
    socket.on("close", () => {
      if (!settled) {
        fail(new RealtimeTtsError("realtime session closed before the response finished", "upstream_error"));
      }
    });
    socket.on("message", (raw) => {
      let event;
      try {
        event = JSON.parse(raw.toString());
      } catch {
        return; // Ignore non-JSON frames.
      }
      switch (event.type) {
        case "session.updated":
          sessionUpdated.resolve();
          break;
        case "response.output_audio.delta":
          if (currentChunk && typeof event.delta === "string" && event.delta) {
            currentChunk.pcm.push(Buffer.from(event.delta, "base64"));
          }
          break;
        case "response.output_audio_transcript.delta":
          if (currentChunk && typeof event.delta === "string") {
            currentChunk.transcript += event.delta;
          }
          break;
        case "response.output_audio_transcript.done":
          if (currentChunk && typeof event.transcript === "string") {
            currentChunk.transcript = event.transcript;
          }
          break;
        case "response.done": {
          if (!currentChunk) break;
          const done = currentChunk;
          currentChunk = null;
          finishedChunks.push(done);
          done.deferred.resolve();
          break;
        }
        case "response.failed":
        case "response.cancelled": {
          const message =
            event?.response?.status_details?.error?.message ||
            event?.error?.message ||
            `realtime response ${event.type}`;
          if (currentChunk) {
            const failed = currentChunk;
            currentChunk = null;
            failed.deferred.reject(new RealtimeTtsError(message, "upstream_error"));
          } else {
            fail(new RealtimeTtsError(message, "upstream_error"));
          }
          break;
        }
        case "error": {
          const message = event?.error?.message || "realtime session error";
          fail(new RealtimeTtsError(message, "upstream_error"));
          break;
        }
        default:
          break; // session.created, response.created, rate_limits, etc.
      }
    });

    (async () => {
      try {
        await new Promise((openResolve, openReject) => {
          socket.on("open", openResolve);
          socket.on("error", openReject);
        });

        socket.send(JSON.stringify({
          type: "session.update",
          session: {
            type: "realtime",
            instructions: instructions || "",
            output_modalities: ["audio"],
            reasoning: { effort: "minimal" },
            audio: {
              input: { turn_detection: null },
              output: {
                format: { type: "audio/pcm", rate: REALTIME_TTS_SAMPLE_RATE },
                voice: resolved.voice,
              },
            },
          },
        }));
        await sessionUpdated.promise;

        for (const chunkText of chunks) {
          const chunk = { deferred: deferred(), pcm: [], transcript: "" };
          currentChunk = chunk;
          socket.send(JSON.stringify({
            type: "response.create",
            response: {
              conversation: "none",
              input: [
                {
                  type: "message",
                  role: "user",
                  content: [
                    {
                      type: "input_text",
                      text: JSON.stringify({ response_text: chunkText, require_repeat_verbatim: true }),
                    },
                  ],
                },
              ],
              output_modalities: ["audio"],
            },
          }));
          await chunk.deferred.promise;
        }

        const pcm = Buffer.concat(finishedChunks.flatMap((chunk) => chunk.pcm));
        if (!pcm.length) {
          throw new RealtimeTtsError("text-to-speech returned no audio", "no_audio");
        }

        // Verbatim check, chunk by chunk. A missing number/price fails the
        // request — altered numbers must never be returned as if correct.
        const chunkChecks = chunks.map((chunkText, index) => ({
          chunk: index + 1,
          ...checkVerbatim(chunkText, finishedChunks[index]?.transcript || ""),
        }));
        const combined = checkVerbatim(cleanText, finishedChunks.map((c) => c.transcript).join(" "));
        const failedCheck = chunkChecks.find((check) => check.checked && !check.numbersOk);
        if (failedCheck) {
          throw new RealtimeTtsError(
            `spoken audio did not repeat the requested numbers verbatim (chunk ${failedCheck.chunk}: missing ${failedCheck.missingNumbers.join(", ")})`,
            "verbatim_mismatch",
            { chunk: failedCheck.chunk, ...failedCheck },
          );
        }
        for (const check of chunkChecks) {
          if (check.reworded) {
            warn("tts verbatim: model reworded the text", JSON.stringify(check));
          }
          if (!check.checked) {
            warn("tts verbatim: no transcript received, numbers could not be verified", JSON.stringify({ chunk: check.chunk }));
          }
        }

        succeed({
          audio: pcmToWav(pcm),
          format: "wav",
          voice: resolved.voice,
          voiceRequested: resolved.voiceRequested,
          voiceMapped: resolved.voiceMapped,
          model: REALTIME_TTS_MODEL,
          transcript: finishedChunks.map((c) => c.transcript).join(" "),
          verbatim: { ...combined, chunks: chunkChecks },
          durationSeconds: Number((pcm.length / (REALTIME_TTS_SAMPLE_RATE * 2)).toFixed(2)),
          chunks: chunks.length,
        });
      } catch (error) {
        if (error instanceof RealtimeTtsError) fail(error);
        else fail(new RealtimeTtsError(error?.message || "text-to-speech request failed", "upstream_error"));
      }
    })();
  });
}
