'use strict';
/**
 * The crawl files at the origin (server/web/page.js + openvibe-shared/seo): /llms.txt, /robots.txt
 * and /sitemap.xml are served from the booted app, cached like the site's other public files, list
 * the public pages and the newest public document's real time (never the clock), keep the robots
 * rules the site already had, and never name a private path or a private document.
 */
const assert = require('assert');
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { boot, request, doc, suite } = require('./helpers');
const { llmsFullTxt } = require('../server/web/page');

const t = suite('discovery');
let svc;
const alice = ids.newId('user');
const origin = () => svc.config.baseUrl;

t('boot', async () => {
    svc = await boot();
    // The public document is the newest content the sitemap may use; the private one is NEWER and
    // must be ignored by every file.
    await svc.store.apply(doc({ id: 'crawl-pub', title: 'Published page', canonical_url: 'https://openvibe.wiki/p/pub', updated_at: '2026-09-10T08:30:00Z' }));
    await svc.store.apply(doc({ id: 'crawl-prv', visibility: 'private', acl: { subjects: [alice] }, title: 'Private diary', canonical_url: 'https://openvibe.wiki/p/secret', updated_at: '2026-09-20T08:30:00Z' }));
});

t('the home page answers every crawler: bingbot and GPTBot say */*; only text/plain gets the text index', async () => {
    const any = await request(svc.base, 'GET', '/', { headers: { accept: '*/*' } });
    assert.strictEqual(any.status, 200);
    assert.match(any.headers.get('content-type'), /^text\/html/);
    assert.match(any.text, /<meta name="robots" content="index, follow/);
    assert.match((await request(svc.base, 'GET', '/', { headers: { accept: 'text/plain' } })).headers.get('content-type'), /^text\/plain/);
});

t('GET /llms.txt: what the site is, its public pages and its public endpoints, cached', async () => {
    const r = await request(svc.base, 'GET', '/llms.txt');
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/plain/);
    assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=3600, stale-while-revalidate=3600');
    assert.match(r.text, /^# OpenVibe\.Search/m);
    assert.ok(r.text.includes(`- [OpenVibe.Search: search every OpenVibe site at once](${origin()}/index.md)`), 'the front page');
    assert.ok(r.text.includes(`(${origin()}/updates.md)`), 'the update log');
    assert.ok(r.text.includes(`(${origin()}/api/v1/search?q=)`), 'the public query API');
    assert.ok(r.text.includes(`(${origin()}/sitemap.xml)`));
    assert.ok(r.text.includes('\n## Optional\n'), 'llms.txt has an Optional section');
    assert.ok(r.text.includes('MCP server: POST https://search.openvibe.network/mcp (JSON-RPC 2.0)'), 'MCP endpoint is folded into the note');
    // Nothing private or per-user: no saved searches, no owner API, no Events webhook.
    assert.ok(!/saved-searches|\/api\/v1\/owners|\/internal\/events/.test(r.text));
});

t('GET /robots.txt: every existing Disallow kept, plus the sitemap and the AI/search bots', async () => {
    const r = await request(svc.base, 'GET', '/robots.txt');
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/plain/);
    assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=3600, stale-while-revalidate=3600');
    for (const d of ['/?', '/api/', '/internal/']) assert.ok(r.text.includes(`Disallow: ${d}`), `kept Disallow: ${d}`);
    assert.ok(r.text.includes('Allow: /$') && r.text.includes('Allow: /updates'), 'the crawlable pages');
    assert.ok(r.text.includes(`Sitemap: ${origin()}/sitemap.xml`));
    for (const bot of ['GPTBot', 'ClaudeBot', 'Googlebot']) assert.ok(r.text.includes(`User-agent: ${bot}`), `names ${bot}`);
});

t('GET /sitemap.xml: the public pages, lastmod from the newest public document, no private path', async () => {
    const r = await request(svc.base, 'GET', '/sitemap.xml');
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get('content-type'), /application\/xml/);
    assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=3600, stale-while-revalidate=3600');
    // The sitemap comes from the described public pages (their canonical production URLs).
    assert.ok(r.text.includes('<loc>https://search.openvibe.network/</loc>'), 'the front page');
    assert.ok(r.text.includes('<loc>https://search.openvibe.network/updates</loc>'), 'the update log');
    // The front page's lastmod is the newest PUBLIC document's time — not the clock, and not the
    // newer private document (2026-09-20), which never appears anywhere in the file.
    const front = /<url><loc>([^<]+)<\/loc><lastmod>([^<]+)<\/lastmod>/.exec(r.text);
    assert.ok(front, 'the front page has a lastmod');
    assert.strictEqual(front[1], 'https://search.openvibe.network/');
    assert.strictEqual(front[2], '2026-09-10');
    assert.ok(!r.text.includes('2026-09-20'), 'the private document never moves the sitemap');
    for (const p of ['/api/', '/internal/', '/?', 'openvibe.wiki']) assert.ok(!r.text.includes(p), `no ${p}`);
});

t('GET /llms-full.txt: text/plain, the public routes and JSON endpoints, one line each, nothing private', async () => {
    const r = await request(svc.base, 'GET', '/llms-full.txt');
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/plain/);
    assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=3600, stale-while-revalidate=3600');
    // Every public route and public JSON endpoint is named.
    for (const p of ['/', '/updates', '/robots.txt', '/sitemap.xml', '/llms.txt', '/llms-full.txt',
        '/api/v1/search?q=', '/api/v1/suggest?q=', '/api/health', '/api/ready', '/release.json']) {
        assert.ok(r.text.includes(`${origin()}${p}`), `names ${p}`);
    }
    // One line of text each: every route line carries a description after the URL.
    assert.match(r.text, /URL: \S+\n\n?\S/, 'a one-line description follows each URL');
    // Nothing private or per-user, and never search results or document data.
    assert.ok(!/saved-searches|\/api\/v1\/owners|\/internal\/events|\/api\/v1\/documents/.test(r.text));
    assert.ok(!r.text.includes('crawl-pub') && !r.text.includes('Published page'), 'no document or result data');
});

t('GET /<key>.txt: 404 when INDEXNOW_KEY is unset', async () => {
    const r = await request(svc.base, 'GET', '/no-indexnow-key.txt');
    assert.strictEqual(r.status, 404);
});

t('GET /<key>.txt: the IndexNow key file answers when INDEXNOW_KEY is set', async () => {
    const key = crypto.randomBytes(16).toString('hex');
    const on = await boot({ env: { INDEXNOW_KEY: key } });
    try {
        const r = await request(on.base, 'GET', `/${key}.txt`);
        assert.strictEqual(r.status, 200);
        assert.match(r.headers.get('content-type'), /text\/plain/);
        assert.strictEqual(r.text, key);
        const head = await request(on.base, 'HEAD', `/${key}.txt`);
        assert.strictEqual(head.status, 200);
        assert.strictEqual(head.text, '');
        // Another path is not the key file.
        const other = await request(on.base, 'GET', '/not-the-key.txt');
        assert.strictEqual(other.status, 404);
    } finally { await on.stop(); }
});

t('GET /<key>.txt: a malformed INDEXNOW_KEY leaves the key file off without stopping boot', async () => {
    const on = await boot({ env: { INDEXNOW_KEY: 'bad key!' } });
    try {
        const health = await request(on.base, 'GET', '/api/health');
        assert.strictEqual(health.status, 200);
        const r = await request(on.base, 'GET', '/bad key!.txt');
        assert.strictEqual(r.status, 404);
    } finally { await on.stop(); }
});

t('the route index is built from routes only: every entry gets a line of text, none is private', async () => {
    const text = llmsFullTxt(origin());
    const urls = text.match(/^URL: (.+)$/gm);
    assert.ok(urls && urls.length >= 8, 'the public routes and JSON endpoints are listed');
    // Each route is followed by a non-empty line of text, and nothing private or per-user appears.
    assert.match(text, /URL: \S+\n\n?\S/, 'a one-line description follows each URL');
    assert.ok(!/saved-searches|\/api\/v1\/owners|\/internal\/events|\/api\/v1\/documents/.test(text));
});

t('the agent layer: manifest, twins, and the pages that name them', async () => {
    const m = await request(svc.base, 'GET', '/.well-known/agent.json');
    assert.strictEqual(m.status, 200);
    assert.match(m.headers.get('content-type'), /application\/json/);
    const d = JSON.parse(m.text);
    assert.strictEqual(d.id, 'search');
    assert.strictEqual(d.home, 'https://search.openvibe.network');
    assert.strictEqual(d.api, 'https://search.openvibe.network/api/v1');
    assert.deepStrictEqual(d.policy.auth, ['none', 'Network OIDC']);
    // The OpenAPI document and the MCP server it names are the ones this service answers (AGT-2).
    assert.strictEqual(d.openapi, 'https://search.openvibe.network/openapi.json');
    assert.strictEqual(d.docs, 'https://openvibe.services/docs/api/search');
    assert.deepStrictEqual([d.mcp.url, d.mcp.transport], ['https://search.openvibe.network/mcp', 'streamable-http']);
    const init = await request(svc.base, 'POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } } });
    assert.strictEqual(init.status, 200, 'the named MCP endpoint answers an initialize');
    assert.ok(/"protocolVersion"/.test(init.text));
    // A twin of the front page and of the update log, from the pages' own render. The twin's canonical is the
    // manifest's home (the site's public address), not the test server's own base URL.
    for (const [p, canonical] of [['/index.md', 'https://search.openvibe.network/'], ['/updates.md', 'https://search.openvibe.network/updates']]) {
        const tw = await request(svc.base, 'GET', p);
        assert.strictEqual(tw.status, 200, `${p} answers`);
        assert.match(tw.headers.get('content-type'), /text\/markdown/, `${p} is markdown`);
        assert.ok(tw.text.includes(`canonical: "${canonical}"`), `${p} names its page`);
    }
    // The HTML page names its twin in the Link header and the head; a result page is noindex but still twinned.
    for (const p of ['/', '/updates']) {
        const page = await request(svc.base, 'GET', p, { headers: { accept: 'text/html' } });
        assert.strictEqual(page.status, 200);
        assert.match(String(page.headers.get('link')), /rel="alternate"; type="text\/markdown"/, `${p} names its twin`);
        assert.match(page.text, /<link rel="alternate" type="text\/markdown"/, `${p} carries the head tag`);
    }
    const results = await request(svc.base, 'GET', '/?q=page&format=markdown');
    assert.match(results.headers.get('content-type'), /text\/markdown/, 'a result twin answers for an agent');
});

t('shutdown', async () => { await svc.stop(); });

t.run();
