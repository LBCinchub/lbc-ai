// Fetch layer for the agent computer, in the Firecrawl API shape
// (scrape / crawl / map -> clean Markdown). Our own code, no dependencies.
// Every URL passes the same SSRF guard as the browser actions (core.safeUrl),
// redirects are followed manually so each hop is re-validated, and response
// sizes / page counts are capped. Note: like the browser adapter, this guards
// the URL string; DNS-rebinding protection belongs to the egress firewall.
import { safeUrl } from './core.mjs';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 LBC-AgentComputer/0.1';
const MAX_BYTES = 2_000_000;          // per fetched document
const MAX_MARKDOWN = 100_000;         // chars returned per page
const TIMEOUT_MS = 15_000;

async function fetchGuarded(input, fetchImpl, { accept = 'text/html,application/xml,text/xml;q=0.9,*/*;q=0.5' } = {}) {
  let current = safeUrl(input);
  if (!current) throw Object.assign(new Error('unsafe url'), { status: 400 });
  for (let hop = 0; hop < 6; hop++) {
    const res = await fetchImpl(current, {
      redirect: 'manual',
      headers: { 'user-agent': UA, accept },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return { url: current, status: res.status, text: '', contentType: '' };
      const next = safeUrl(new URL(loc, current).toString());
      if (!next) throw Object.assign(new Error('redirect to unsafe url'), { status: 400 });
      current = next;
      continue;
    }
    const buf = await res.arrayBuffer();
    const text = new TextDecoder('utf-8', { fatal: false }).decode(buf.slice(0, MAX_BYTES));
    return { url: current, status: res.status, text, contentType: res.headers.get('content-type') || '' };
  }
  throw Object.assign(new Error('too many redirects'), { status: 400 });
}

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&nbsp;': ' ' };
export function decodeEntities(s) {
  return s.replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp);/g, m => ENTITIES[m])
          .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

export function extractTitle(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeEntities(m[1].replace(/\s+/g, ' ').trim()) : '';
}

// Small dependency-free HTML -> Markdown. Good enough for articles, docs,
// listings and supplier pages; not a full renderer.
export function htmlToMarkdown(html) {
  let h = String(html || '');
  h = h.replace(/<!--[\s\S]*?-->/g, ' ');
  h = h.replace(/<(script|style|noscript|svg|head|template|iframe|form|button|select|textarea)[\s\S]*?<\/\1>/gi, ' ');
  h = h.replace(/<br\s*\/?>/gi, '\n');
  h = h.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n, t) => '\n\n' + '#'.repeat(Number(n)) + ' ' + inline(t) + '\n');
  h = h.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, t) => '\n- ' + inline(t));
  h = h.replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi, (_, row) => {
    const cells = [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(m => inline(m[1]));
    return cells.length ? '\n| ' + cells.join(' | ') + ' |' : '';
  });
  h = h.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, t) => '\n\n```\n' + stripTags(t) + '\n```\n');
  h = h.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, t) => '\n\n> ' + inline(t) + '\n');
  h = h.replace(/<\/(p|div|section|article|main|header|footer|ul|ol|table|figure|figcaption)>/gi, '\n\n');
  h = h.replace(/<(p|div|section|article|main|header|footer|ul|ol|table|figure)[^>]*>/gi, '\n');
  h = inline(h);
  return h.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_MARKDOWN);
}
function stripTags(s) { return decodeEntities(String(s).replace(/<[^>]+>/g, '')); }
function inline(s) {
  let t = String(s);
  t = t.replace(/<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_, href, txt) => { const label = stripTags(txt).trim(); return label ? `[${label}](${href})` : ''; });
  t = t.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, (_, __, x) => '**' + stripTags(x) + '**');
  t = t.replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, (_, __, x) => '*' + stripTags(x) + '*');
  t = t.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, x) => '`' + stripTags(x) + '`');
  t = t.replace(/<img[^>]*alt=["']([^"']*)["'][^>]*>/gi, (_, alt) => (alt ? `[image: ${decodeEntities(alt)}]` : ''));
  t = t.replace(/<[^>]+>/g, '');
  return decodeEntities(t).replace(/[ \t]{2,}/g, ' ');
}

export function extractLinks(html, baseUrl) {
  const out = new Set();
  for (const m of String(html).matchAll(/<a[^>]*href=["']([^"'#]+)["']/gi)) {
    try {
      const u = new URL(m[1], baseUrl);
      u.hash = '';
      if (safeUrl(u.toString())) out.add(u.toString());
    } catch { /* skip bad hrefs */ }
  }
  return [...out];
}

export function parseSitemap(xml) {
  const locs = [...String(xml).matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map(m => decodeEntities(m[1]));
  return locs.filter(u => safeUrl(u));
}

export function createFetcher(fetchImpl = fetch) {
  async function scrape(input) {
    const r = await fetchGuarded(input, fetchImpl);
    const isHtml = /html/i.test(r.contentType) || /^\s*</.test(r.text);
    return {
      url: r.url,
      status: r.status,
      title: isHtml ? extractTitle(r.text) : '',
      markdown: isHtml ? htmlToMarkdown(r.text) : r.text.slice(0, MAX_MARKDOWN),
    };
  }

  async function map(input) {
    const start = safeUrl(input);
    if (!start) throw Object.assign(new Error('unsafe url'), { status: 400 });
    const origin = new URL(start).origin;
    const found = new Set();
    // Prefer the sitemap; fall back to homepage links.
    for (const path of ['/sitemap.xml', '/sitemap_index.xml']) {
      try {
        const r = await fetchGuarded(origin + path, fetchImpl, { accept: 'application/xml,text/xml,*/*' });
        if (r.status === 200 && r.text.includes('<loc>')) {
          for (const u of parseSitemap(r.text)) if (u.startsWith(origin)) found.add(u);
          // One level of sitemap-index nesting is enough for a map.
          const nested = [...found].filter(u => /sitemap[^/]*\.xml$/i.test(u)).slice(0, 5);
          for (const sm of nested) {
            try {
              const r2 = await fetchGuarded(sm, fetchImpl, { accept: 'application/xml,text/xml,*/*' });
              if (r2.status === 200) for (const u of parseSitemap(r2.text)) if (u.startsWith(origin)) found.add(u);
            } catch { /* skip dead sitemap */ }
          }
          break;
        }
      } catch { /* try the next location, then links */ }
    }
    if (!found.size) {
      const r = await fetchGuarded(start, fetchImpl);
      if (r.status === 200) for (const u of extractLinks(r.text, r.url)) if (u.startsWith(origin)) found.add(u);
      found.add(start);
    }
    return { url: start, links: [...found].slice(0, 500), count: Math.min(found.size, 500) };
  }

  async function crawl(input, { maxPages = 10 } = {}) {
    const start = safeUrl(input);
    if (!start) throw Object.assign(new Error('unsafe url'), { status: 400 });
    const cap = Math.min(50, Math.max(1, Number(maxPages) || 10));
    const origin = new URL(start).origin;
    const seen = new Set([start]);
    const queue = [start];
    const pages = [];
    while (queue.length && pages.length < cap) {
      const u = queue.shift();
      let r;
      try { r = await fetchGuarded(u, fetchImpl); } catch { continue; }
      if (r.status !== 200 || !/html/i.test(r.contentType || 'text/html')) continue;
      pages.push({ url: r.url, title: extractTitle(r.text), markdown: htmlToMarkdown(r.text) });
      for (const link of extractLinks(r.text, r.url)) {
        if (link.startsWith(origin) && !seen.has(link) && seen.size < cap * 4) { seen.add(link); queue.push(link); }
      }
    }
    return { url: start, pages, count: pages.length };
  }

  return { scrape, map, crawl };
}
