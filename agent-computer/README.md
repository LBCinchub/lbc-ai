# LBC Agent Computer

A small computer for the LBC agent: headless Chromium (Playwright) behind an
authenticated task API, so the agent can open/search/click/type/read/screenshot
real websites from lbchub.site chat — without the user's Chrome or extension.

## API (Bearer `LBC_API_KEY`, header `X-LBC-Owner: <user id>`)
- `GET /health` — public status (`configured`, sessions, queue)
- `POST /v1/sessions` — new isolated browser context (own cookies/storage)
- `DELETE /v1/sessions/:id`
- `POST /v1/tasks` `{sessionId, steps:[{action,url|query|selector|label|text|ms}]}` → 202, queued
  actions: `open search click type read screenshot scroll wait` (max 20 steps)
- `GET /v1/tasks/:id` — status `queued|running|waiting_approval|done|blocked|failed|cancelled`, logs, results
- `POST /v1/tasks/:id/approve` `{approved:true|false}`
- `POST /v1/tasks/:id/cancel`
- Fetch layer (Firecrawl-shaped, same auth): `POST /v1/fetch/scrape` `{url}` → `{url,status,title,markdown}`;
  `POST /v1/fetch/map` `{url}` → site URLs from sitemap (or homepage links);
  `POST /v1/fetch/crawl` `{url, maxPages}` → same-origin pages as clean Markdown.
  Same SSRF guard as the browser actions; redirects re-validated per hop.

Safety: fails closed without `LBC_API_KEY`; owner-isolated sessions/tasks;
submit/login/purchase/pay/send/delete steps pause as `waiting_approval` until
approved; private/localhost URLs blocked; no secrets in code or frontend
(lbchub.site calls it only through the Base44 `lbcAgentComputer` proxy).

## Run locally
```bash
npm install && npx playwright install chromium
LBC_API_KEY=<same key as LBC API> npm start   # :8080
npm test
```

## Deploy (pick one — this repo does not deploy itself)
**A. Small server / VPS (recommended, ~$5-10/mo, 2GB+ RAM):**
```bash
docker build -t lbc-agent-computer .
docker run -d --restart=unless-stopped -p 8080:8080 -e LBC_API_KEY=<key> lbc-agent-computer
```
Put HTTPS in front (Caddy/Nginx/Cloudflare Tunnel), then in Base44 secrets set
`AGENT_COMPUTER_URL=https://<your-host>` (LBC_API_KEY already there).

**B. Container platforms:** Fly.io / Railway / Render / Google Cloud Run —
deploy this Dockerfile, set `LBC_API_KEY`, note cold starts and per-minute cost;
Cloud Run needs `--memory=2Gi --timeout=300 --concurrency=1` style settings.

**C. Vercel: not suitable** for this service — serverless functions are
short-lived/stateless and Chromium is large; sessions/queue would break.
Keep Vercel for lbc-ai-api; run the agent computer on A or B.

## Honest limits (MVP)
- In-memory queue/sessions: restart loses them; one instance only (no clustering yet).
- Headless only: no live view stream yet — screenshot + read text + logs.
- Some sites block bots/CAPTCHA; login sessions are per-session, not saved profiles.
- SSRF guard blocks private IPs/hostnames; production should also use egress firewall/DNS filtering.
- The fetch layer reads raw HTML: JS-heavy single-page apps return little text there — use a browser session (`open` + `read`) for those pages.
- Natural-language → steps planning lives in the app/agent, this service executes steps.
