# LBC AI API

One server-side API for the OpenAI models available to LBC.

The OpenAI key stays on the server. Do not put it in `lbc-ai`'s static page,
in `lumina-ai`'s Vite frontend, or in any GitHub file. Deploy this folder as
its own Node service and set the secrets in the hosting provider.

## Best-version routing

| Tier | Model | Use |
| --- | --- | --- |
| `best` | `gpt-6.3-astra` | Highest-quality answers and code |
| `balanced` | `gpt-6.2-sol` | Everyday app traffic |
| `fast` (default) | `gpt-6-luna` | Cheap, quick replies; preserves credit |
| `code` | `gpt-6.3-astra` | Code generation and review |
| `image` | `gpt-image-2.6-flare` | Catalogued for the image endpoint |
| `realtime` | `gpt-realtime-2.1` | Catalogued for voice/realtime |
| `embedding` | `text-embedding-3-large` | Catalogued for search/RAG |
| `transcribe` | `gpt-transcribe` | Catalogued for speech-to-text |
| `tts` | `gpt-4o-mini-tts` | Catalogued for text-to-speech |

Callers may pass an explicit `model` instead of a tier for text requests.

## Run

```bash
cp .env.example .env # then fill secrets locally, never commit .env
node --env-file=.env server.mjs
```

## Call

```bash
curl https://YOUR-API-DOMAIN/v1/chat \
  -H "Authorization: Bearer $LBC_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"tier":"fast","input":"Hello from LBC AI"}'
```

Endpoints: `GET /health`, `GET /v1/models`, `POST /v1/chat`, `POST /v1/responses`,
`POST /v1/video`, `GET /v1/video/status?request_id=...`, `POST /v1/tts`,
`POST /v1/transcribe`.

## Video (fal.ai)

Video generation runs on fal.ai so it does not spend Base44 integration
credits. Set `FAL_KEY` (from fal.ai/dashboard/keys) as a server secret;
optionally set `VIDEO_MODEL` (default `fal-ai/veo3.1/lite`, Veo 3.1 Lite:
4/6/8s clips, 16:9 or 9:16, 720p about $0.03/s silent / $0.05/s with audio).
Without `FAL_KEY`, the video endpoints return `503 video_not_configured`.

```bash
# Submit one scene (4, 6 or 8 seconds)
curl https://YOUR-API-DOMAIN/v1/video \
  -H "Authorization: Bearer $LBC_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"A fox running through snow","duration_seconds":8,"aspect_ratio":"16:9","audio":true}'
# -> {"ok":true,"request_id":"...","status":"IN_QUEUE",...}

# Poll until COMPLETED, then read video_url
curl "https://YOUR-API-DOMAIN/v1/video/status?request_id=REQUEST_ID" \
  -H "Authorization: Bearer $LBC_API_KEY"
```

Longer videos are built scene by scene by the caller (e.g. LBC Studio:
15 x 8s scenes = 2 minutes).
## Voice (OpenAI)

Uses the same server-side `OPENAI_API_KEY`; no extra secret needed.

```bash
# Text-to-speech (gpt-4o-mini-tts). text <= 4000 chars; voice defaults to
# nova (alloy, ash, ballad, coral, echo, fable, nova, onyx, sage, shimmer,
# verse). Every request automatically gets human-sounding delivery direction
# (warm, natural conversation, human pauses/breathing, emotion matching the
# content, natural pace variation, per-voice character tuning), so callers
# don't need to pass instructions. If instructions are passed, they are
# appended after that human base as additional direction (merged text capped
# at 4000 chars) rather than replacing it.
curl https://YOUR-API-DOMAIN/v1/tts \
  -H "Authorization: Bearer $LBC_API_KEY" -H "Content-Type: application/json" \
  -d '{"text":"Hello from LBC AI","voice":"nova"}'
# -> {"audio_base64":"...","format":"mp3","voice":"nova","model":"gpt-4o-mini-tts"}

# Speech-to-text (gpt-transcribe). audio_base64 <= ~10MB decoded;
# filename/mime/language optional (defaults audio.webm / audio/webm).
curl https://YOUR-API-DOMAIN/v1/transcribe \
  -H "Authorization: Bearer $LBC_API_KEY" -H "Content-Type: application/json" \
  -d '{"audio_base64":"...","filename":"clip.webm","mime":"audio/webm","language":"en"}'
# -> {"text":"...","model":"gpt-transcribe"}
```

All endpoints except `GET /health` require the LBC bearer key and fail
closed without it.
