import test from 'node:test'; import assert from 'node:assert';
import { htmlToMarkdown, extractTitle, extractLinks, parseSitemap, createFetcher } from '../src/fetch.mjs';

const HTML = `<html><head><title> Haj Rims &amp; Tires </title><style>.x{}</style></head>
<body><h1>Welcome</h1><p>We sell <strong>tires</strong> and <a href="/services">services</a>.</p>
<ul><li>Alignments</li><li>Brakes</li></ul><script>alert(1)</script>
<table><tr><td>Cars</td><td>$140</td></tr></table></body></html>`;

test('html -> markdown', () => {
  const md = htmlToMarkdown(HTML);
  assert.match(md, /# Welcome/);
  assert.match(md, /\*\*tires\*\*/);
  assert.match(md, /\[services\]\(\/services\)/);
  assert.match(md, /- Alignments/);
  assert.match(md, /\| Cars \| \$140 \|/);
  assert.doesNotMatch(md, /alert/);
  assert.equal(extractTitle(HTML), 'Haj Rims & Tires');
});

test('link + sitemap extraction', () => {
  const links = extractLinks('<a href="/a">a</a><a href="https://other.com/x">x</a>', 'https://example.com/dir/');
  assert.ok(links.includes('https://example.com/a'));
  assert.deepEqual(parseSitemap('<urlset><url><loc>https://example.com/</loc></url><url><loc>http://127.0.0.1/x</loc></url></urlset>'),
    ['https://example.com/']);
});

// Injected fake fetch: no network, no DNS.
const fakeFetch = (routes) => async (url, opts) => {
  const r = routes[url];
  if (!r) return new Response('not found', { status: 404, headers: { 'content-type': 'text/html' } });
  if (r.redirect) return new Response('', { status: 301, headers: { location: r.redirect } });
  return new Response(r.body, { status: r.status || 200, headers: { 'content-type': r.type || 'text/html' } });
};

test('scrape follows guarded redirects and converts', async () => {
  const f = createFetcher(fakeFetch({
    'https://example.com/old': { redirect: '/new' },
    'https://example.com/new': { body: HTML },
  }));
  const out = await f.scrape('https://example.com/old');
  assert.equal(out.url, 'https://example.com/new');
  assert.equal(out.title, 'Haj Rims & Tires');
  assert.match(out.markdown, /# Welcome/);
});

test('scrape refuses private targets and unsafe redirects', async () => {
  const f = createFetcher(fakeFetch({
    'https://example.com/go': { redirect: 'http://127.0.0.1/admin' },
  }));
  await assert.rejects(() => f.scrape('http://192.168.0.1/'), /unsafe url/);
  await assert.rejects(() => f.scrape('https://example.com/go'), /unsafe url/);
});

test('map prefers sitemap, crawl stays on-origin', async () => {
  const f = createFetcher(fakeFetch({
    'https://example.com/sitemap.xml': { type: 'application/xml', body:
      '<urlset><url><loc>https://example.com/</loc></url><url><loc>https://example.com/a</loc></url></urlset>' },
    'https://example.com/': { body: '<title>Home</title><p>hi</p><a href="/a">a</a><a href="https://other.com/z">z</a>' },
    'https://example.com/a': { body: '<title>A</title><p>page a</p>' },
  }));
  const m = await f.map('https://example.com/');
  assert.equal(m.count, 2);
  const c = await f.crawl('https://example.com/', { maxPages: 5 });
  assert.equal(c.count, 2);
  assert.ok(c.pages.every(p => p.url.startsWith('https://example.com')));
});
