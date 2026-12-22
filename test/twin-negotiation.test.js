'use strict';
/**
 * Markdown twins by address and by Accept (server/web/page.js + openvibe-shared/agent-layer). A reader that prefers
 * Markdown, as agent fetchers do, gets a twin only where a page has one (/ and /updates); the crawl files and the
 * signed-in /saved page answer it exactly as they answer a browser, and a private page never gets a twin. A page and
 * its twin at one address say Vary: Accept and carry different validators, so no cache hands one to the other.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { ids } = require('openvibe-contracts');
const { boot, request, userToken, doc, suite } = require('./helpers');

const t = suite('twin-negotiation');
let svc;
// What agent fetchers send: Markdown first, HTML and anything else after it.
const AGENT = 'text/markdown, text/html, */*';
const get = (p, headers = {}) => request(svc.base, 'GET', p, { headers });
const varies = (r) => String(r.headers.get('vary') || '').split(/,\s*/).includes('Accept');
const alice = ids.newId('user');

t('boot', async () => {
    svc = await boot();
    await svc.store.apply(doc({ id: 'neg-pub', title: 'Negotiated kestrel', canonical_url: 'https://openvibe.wiki/p/kestrel' }));
    await svc.saved.save(alice, { name: 'Private zebra watch', q: 'zebra', filters: { owner: 'wiki', facets: [] } });
});

t('the crawl files answer a reader that prefers Markdown exactly as they answer anyone else', async () => {
    for (const [p, type] of [['/robots.txt', /^text\/plain/], ['/llms.txt', /^text\/plain/], ['/llms-full.txt', /^text\/plain/], ['/sitemap.xml', /^application\/xml/]]) {
        const plain = await get(p);
        for (const accept of [AGENT, 'text/markdown']) {
            const r = await get(p, { accept });
            assert.strictEqual(r.status, 200, `${p} with Accept: ${accept}`);
            assert.match(r.headers.get('content-type'), type, `${p} keeps its own type`);
            assert.strictEqual(r.text, plain.text, `${p} is the same file`);
        }
    }
});

t('a signed-in /saved keeps its own private page; it has no twin, by Accept or by address', async () => {
    const cookie = `ov_token=${userToken({ subjectId: alice, aud: ['openvibe.search'] })}`;
    const page = await get('/saved', { accept: AGENT, cookie });
    assert.strictEqual(page.status, 200);
    assert.match(page.headers.get('content-type'), /^text\/html/);
    assert.match(page.headers.get('cache-control'), /private|no-store/);
    assert.ok(page.text.includes('Private zebra watch'), 'the person sees their own page');
    for (const p of ['/saved.md', '/saved?format=markdown']) {
        const twin = await get(p, { cookie });
        assert.strictEqual(twin.status, 404, `${p} is not a twin`);
        assert.ok(!twin.text.includes('Private zebra watch'), `${p} shows nothing private`);
    }
});

t('/updates: the page and its twin at one address say Vary: Accept, with different validators', async () => {
    const page = await get('/updates', { accept: 'text/html' });
    const twin = await get('/updates', { accept: AGENT });
    const named = await get('/updates.md');
    assert.match(page.headers.get('content-type'), /^text\/html/);
    assert.match(twin.headers.get('content-type'), /^text\/markdown/);
    assert.ok(varies(page), 'the HTML page varies on Accept');
    assert.ok(varies(twin), 'the twin varies on Accept');
    assert.notStrictEqual(page.headers.get('etag'), twin.headers.get('etag'));
    // The named twin and the negotiated one are the same document; the slash alias too.
    assert.strictEqual(twin.headers.get('etag'), named.headers.get('etag'));
    // /updates/ is not a second page with a second twin: it sends both readers to /updates, query kept.
    for (const accept of [AGENT, 'text/html']) {
        const slash = await fetch(`${svc.base}/updates/?x=1`, { headers: { accept }, redirect: 'manual' });
        assert.strictEqual(slash.status, 301, `/updates/ with Accept: ${accept}`);
        assert.strictEqual(slash.headers.get('location'), '/updates?x=1');
    }
    assert.strictEqual((await get('/updates/', { accept: AGENT })).headers.get('etag'), named.headers.get('etag'));
    // A reader holding the HTML validator is not told its HTML is the Markdown (and the reverse).
    const mdAfterHtml = await get('/updates', { accept: AGENT, 'if-none-match': page.headers.get('etag') });
    assert.strictEqual(mdAfterHtml.status, 200);
    assert.match(mdAfterHtml.headers.get('content-type'), /^text\/markdown/);
    const htmlAfterMd = await get('/updates', { accept: 'text/html', 'if-none-match': twin.headers.get('etag') });
    assert.strictEqual(htmlAfterMd.status, 200);
    assert.match(htmlAfterMd.headers.get('content-type'), /^text\/html/);
});

t('the front page and a result page still give the Markdown-preferring reader their twin', async () => {
    const front = await get('/', { accept: AGENT });
    assert.match(front.headers.get('content-type'), /^text\/markdown/);
    assert.ok(varies(front));
    const results = await get('/?q=kestrel', { accept: AGENT });
    assert.match(results.headers.get('content-type'), /^text\/markdown/);
    assert.ok(results.text.includes('Negotiated kestrel'), 'the twin carries the results');
    // Every spelling of a result twin is the same search, not the front page under a results canonical.
    for (const p of ['/?q=kestrel&format=markdown', '/index.md?q=kestrel']) {
        const r = await get(p);
        assert.strictEqual(r.status, 200, p);
        assert.ok(r.text.includes('Negotiated kestrel'), `${p} carries the results`);
        assert.ok(r.text.includes('canonical: "https://search.openvibe.network/?q=kestrel"'), `${p} names the result page`);
    }
    const none = await get('/index.md?q=zzqqxxnothing');
    assert.ok(!none.text.includes('Negotiated kestrel'), 'another search gives another answer');
});

t('nginx gives a twin the page\'s query limit: /index.md?q= runs the same search as /?q=', () => {
    const conf = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'nginx', 'search.openvibe.network.conf'), 'utf8');
    const block = /location ~ "\^\/\(index\|updates\)\\\.md\$" \{([^}]*\{[^}]*\}[^}]*)\}/.exec(conf);
    assert.ok(block, 'the twin location');
    assert.match(block[1], /limit_req zone=ovsearch_query burst=40 nodelay;/);
});

t('shutdown', async () => { await svc.stop(); });

t.run();
