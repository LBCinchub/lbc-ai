// LBC Host: serves user sites published from LBC AI (lbchub.site).
// <slug>.lbchub.site  OR  lbc-host.vercel.app/s/<slug>
// Fetches html from Base44 getPublishedSite (public, html/title only).
const FUNCTION_URL = process.env.PUBLISHED_SITE_URL || 'https://lbchub.site/functions/getPublishedSite';
const RESERVED = new Set(['www','api','app','admin','lbchub','mail','lbchub-host']);

export function slugFromRequest(host, pathname) {
  const m = pathname.match(/^\/s\/([a-z0-9-]{3,32})\/?$/);
  if (m) return m[1];
  const h = String(host || '').toLowerCase().split(':')[0];
  if (h.endsWith('.lbchub.site')) {
    const sub = h.slice(0, -'.lbchub.site'.length);
    if (/^[a-z0-9-]{3,32}$/.test(sub) && !RESERVED.has(sub)) return sub;
  }
  return null;
}

const LANDING = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LBC Host — Built with LBC AI</title><style>body{font-family:system-ui;background:#0a0a0f;color:#fff;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center}a{color:#f5c542}</style></head><body><main><h1>⚡ LBC Host</h1><p>Sites built &amp; published with <a href="https://lbchub.site">LBC AI</a>.</p><p>Build yours free at <a href="https://lbchub.site">lbchub.site</a> → Publish → yourname.lbchub.site</p></main></body></html>`;
const NOT_FOUND = `<!doctype html><html><head><meta charset="utf-8"><title>Site not found — LBC Host</title><style>body{font-family:system-ui;background:#0a0a0f;color:#fff;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center}a{color:#f5c542}</style></head><body><main><h1>Site not found</h1><p>This address hasn't been published yet.</p><p><a href="https://lbchub.site">Build it with LBC AI →</a></p></main></body></html>`;

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const slug = slugFromRequest(req.headers.host, url.pathname);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (!slug) {
    if (url.pathname === '/' || url.pathname === '') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(LANDING);
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(404).send(NOT_FOUND);
  }
  try {
    const upstream = await fetch(FUNCTION_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug }),
    });
    if (!upstream.ok) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(404).send(NOT_FOUND);
    }
    const data = await upstream.json();
    if (!data?.html) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(404).send(NOT_FOUND);
    }
    // User html runs only on this hosting origin/subdomain, never lbchub.site.
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', "sandbox allow-scripts allow-forms allow-popups allow-modals; frame-ancestors 'self' https://lbchub.site");
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
    return res.status(200).send(data.html);
  } catch {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(502).send(NOT_FOUND.replace('Site not found', 'Temporarily unavailable'));
  }
}
