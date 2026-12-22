# LBC Host

Serves sites published from LBC AI (lbchub.site Build → Publish).

- `https://<slug>.lbchub.site` (after wildcard DNS, below)
- `https://lbc-host-sandy.vercel.app/s/<slug>` (works immediately)

Flow: hosting handler reads subdomain or `/s/<slug>`, POSTs `{slug}` to
`https://lbchub.site/functions/getPublishedSite`, serves returned html with
CSP sandbox headers on the hosting origin only.

## Wildcard DNS (owner must do at registrar — not automated)
1. At the lbchub.site DNS provider add: `*.lbchub.site  CNAME  cname.vercel-dns.com`
2. In Vercel project `lbc-host` → Settings → Domains → add `*.lbchub.site`
   (Vercel verifies DNS and issues wildcard SSL automatically).
3. Wait for propagation; then every published slug resolves with no per-site setup.

Optional env: `PUBLISHED_SITE_URL` overrides the Base44 function URL.
No secrets required.
