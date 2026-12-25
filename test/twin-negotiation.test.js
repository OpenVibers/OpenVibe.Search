'use strict';
/**
 * Markdown twins by address and by Accept (server/web/page.js + openvibe-shared/agent-layer). A reader that prefers
 * Markdown, as agent fetchers do, gets a twin only where a page has one (/ and /updates); the crawl files and the
 * signed-in /saved page answer it exactly as they answer a browser, and a private page never gets a twin. A page and
 * its twin at one address say Vary: Accept and carry different validators, so no cache hands one to the other.
 * A result twin reads its query as the browser's page does (scalar, repeated and bracketed keys, cursors), says why it
 * has no page (400 refused, 503 retryable, 404 missing), is never kept, and searches at /index.md only once the vhost
 * limit is confirmed (SEARCH_NAMED_RESULT_TWINS=1).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { ids } = require('openvibe-contracts');
const { boot, request, userToken, doc, suite, silent } = require('./helpers');

const t = suite('twin-negotiation');
let svc;
// What agent fetchers send: Markdown first, HTML and anything else after it.
const AGENT = 'text/markdown, text/html, */*';
const get = (p, headers = {}) => request(svc.base, 'GET', p, { headers });
const head = (p, headers = {}) => fetch(svc.base + p, { method: 'HEAD', headers });
const manual = (p, headers = {}) => fetch(svc.base + p, { headers, redirect: 'manual' });
// The three ways to ask for a twin: by address, by selector (repeated as well), and by Accept alone.
const spellings = (x) => [[`/index.md?${x}`, {}], [`/?${x}&format=markdown`, {}], [`/?${x}&format=markdown&format=markdown`, {}], [`/?${x}`, { accept: AGENT }]];
const titleOf = (html) => (/<title>([^<]*)<\/title>/.exec(html) || [])[1];
const paged = (text) => (text.match(/Paged result \d\d/g) || []).sort();
const varies = (r) => String(r.headers.get('vary') || '').split(/,\s*/).includes('Accept');
const alice = ids.newId('user');
// What the service logs, kept to check the one line each /index.md?q= gets.
const capture = () => {
    const kept = { lines: [], waiter: null };
    kept.log = { ...silent, log: (line) => { kept.lines.push(String(line)); if (kept.waiter) { const w = kept.waiter; kept.waiter = null; w(); } } };
    return kept;
};
// The Markdown alternate a response's Link header names.
const alternateOf = (r) => (/<([^>]+)>; rel="alternate"; type="text\/markdown"/.exec(String(r.headers.get('link') || '')) || [])[1];
const twinLines = (lines) => lines.filter((l) => l.startsWith('[twin] '));
const logged = capture();

t('boot', async () => {
    svc = await boot({ log: logged.log });
    await svc.store.apply(doc({ id: 'neg-pub', title: 'Negotiated kestrel', canonical_url: 'https://openvibe.wiki/p/kestrel' }));
    await svc.saved.save(alice, { name: 'Private zebra watch', q: 'zebra', filters: { owner: 'wiki', facets: [] } });
    // More than one page (20 a page) of one search, to page through.
    for (let i = 1; i <= 23; i++) {
        const n = String(i).padStart(2, '0');
        await svc.store.apply(doc({ id: `paged-${n}`, title: `Paged result ${n}`, summary: 'pagedharrier', body: 'pagedharrier', canonical_url: `https://openvibe.wiki/p/paged-${n}` }));
    }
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
    // Until the deployed vhost is confirmed (SEARCH_NAMED_RESULT_TWINS=1), a named search goes to /, which has it.
    const front = /location = \/ \{([^}]*\{[^}]*\}[^}]*)\}/.exec(conf);
    assert.ok(front, 'the search page location');
    assert.match(front[1], /limit_req zone=ovsearch_query burst=40 nodelay;/);
    assert.match(conf, /limit_req_zone \$binary_remote_addr zone=ovsearch_query:10m rate=10r\/s;/);
});

t('a result twin reads its query as the page does: scalar, repeated and bracketed keys, every spelling, GET and HEAD', async () => {
    const inputs = ['q=kestrel', 'q=kestrel&q=zzqq', 'q[]=kestrel', 'q%5B%5D=kestrel', 'q=kestrel&owner[]=wiki', 'q=kestrel&owner[]=blog',
        'q=kestrel&owner=wiki&owner=blog', 'q=kestrel&type%5B%5D=page', 'q=kestrel&type[]=post'];
    const found = {};
    for (const x of inputs) {
        // The oracle: what a browser gets for the same query string.
        const html = await get(`/?${x}`, { accept: 'text/html' });
        assert.strictEqual(html.status, 200, x);
        const title = titleOf(html.text);
        const hit = html.text.includes('Negotiated kestrel');
        found[x] = hit;
        for (const [p, headers] of spellings(x)) {
            const r = await get(p, headers);
            assert.strictEqual(r.status, 200, p);
            assert.match(r.headers.get('content-type'), /^text\/markdown/, `${p} is a twin`);
            assert.ok(r.text.includes(`title: ${JSON.stringify(title)}`), `${p} is the page the browser got (${title})`);
            assert.strictEqual(r.text.includes('Negotiated kestrel'), hit, `${p} has the browser's results`);
            const h = await head(p, headers);
            assert.strictEqual(h.status, 200, `HEAD ${p}`);
            assert.match(h.headers.get('content-type'), /^text\/markdown/, `HEAD ${p} is a twin`);
            assert.strictEqual(h.headers.get('etag'), r.headers.get('etag'), `HEAD ${p} describes the same twin`);
        }
    }
    // The oracle itself: the bracketed and repeated spellings search, and their filters apply.
    assert.deepStrictEqual(found, {
        'q=kestrel': true, 'q=kestrel&q=zzqq': true, 'q[]=kestrel': true, 'q%5B%5D=kestrel': true, 'q=kestrel&owner[]=wiki': true,
        'q=kestrel&owner[]=blog': false, 'q=kestrel&owner=wiki&owner=blog': true, 'q=kestrel&type%5B%5D=page': true, 'q=kestrel&type[]=post': false,
    });
});

t('a cursor pages a result twin exactly as it pages the page, scalar or bracketed', async () => {
    const first = await get('/?q=pagedharrier', { accept: 'text/html' });
    const more = /class="more" href="\/\?([^"]+)"/.exec(first.text);
    assert.ok(more, 'the page has more results');
    const cursor = new URLSearchParams(more[1].replace(/&amp;/g, '&')).get('cursor');
    const second = await get(`/?q=pagedharrier&cursor=${encodeURIComponent(cursor)}`, { accept: 'text/html' });
    const want = paged(second.text);
    assert.ok(want.length > 0, 'the second page has results');
    assert.ok(want.every((x) => !paged(first.text).includes(x)), 'the second page is not the first');
    for (const x of [`cursor=${encodeURIComponent(cursor)}`, `cursor[]=${encodeURIComponent(cursor)}`, `cursor=${encodeURIComponent(cursor)}&cursor=x`]) {
        for (const [p, headers] of spellings(`q=pagedharrier&${x}`)) {
            const r = await get(p, headers);
            assert.strictEqual(r.status, 200, p);
            assert.deepStrictEqual(paged(r.text), want, `${p} is the second page`);
        }
    }
});

t('a twin says why it has no page: 400 for a refused search, 503 to ask again, 404 for no page', async () => {
    for (const [p, headers] of spellings('q=kestrel&cursor=not-a-cursor')) {
        const r = await get(p, headers);
        assert.strictEqual(r.status, 400, `${p} is the reader's to fix`);
        assert.match(r.headers.get('content-type'), /^application\/problem\+json/);
        assert.strictEqual(r.body.code, 'search.bad_cursor', p);
        assert.strictEqual(r.headers.get('cache-control'), 'no-store', p);
    }
    for (const [p, headers] of spellings('q=kestrel&owner=Not%20An%20Owner')) {
        const r = await get(p, headers);
        assert.strictEqual(r.status, 400, p);
        assert.strictEqual(r.body.code, 'search.bad_query', p);
    }
    const run = svc.searcher.run;
    svc.searcher.run = async () => { throw new Error('the index store is down'); };
    try {
        for (const [p, headers] of spellings('q=kestrel')) {
            const r = await get(p, headers);
            assert.strictEqual(r.status, 503, `${p} is retryable`);
            assert.strictEqual(r.body.code, 'search.unavailable', p);
            assert.ok(Number(r.headers.get('retry-after')) > 0, `${p} says when`);
            assert.strictEqual(r.headers.get('cache-control'), 'no-store', p);
            assert.ok(!r.text.includes('the index store is down'), `${p} does not show the cause`);
        }
    } finally {
        svc.searcher.run = run;
    }
    for (const p of ['/nowhere.md', '/saved.md']) assert.strictEqual((await get(p)).status, 404, `${p} has no page`);
    assert.strictEqual((await get('/index.md?q=kestrel')).status, 200, 'the store is back');
});

// The states a results page can be asked in: by the page, by address, by selector (repeated too), by Accept; GET and HEAD.
const everyAsk = (x) => [[`/?${x}`, { accept: 'text/html' }], ...spellings(x)];

t('a cursor alone is a results request: a refused one is a 400 search.bad_cursor, in every spelling and state', async () => {
    for (const x of ['cursor=not-a-cursor', 'cursor[]=not-a-cursor', 'cursor%5B%5D=not-a-cursor', 'cursor=not-a-cursor&cursor=x', 'cursor[a]=b']) {
        for (const [p, headers] of everyAsk(x)) {
            const r = await get(p, headers);
            assert.strictEqual(r.status, 400, `${p} (${headers.accept || 'by address'}) is refused, not the front page`);
            if (headers.accept !== 'text/html') {
                assert.strictEqual(r.body && r.body.code, 'search.bad_cursor', p);
                assert.strictEqual(r.headers.get('x-robots-tag'), 'noindex, nofollow', `${p} refusal is kept out of search engines`);
            } else {
                assert.strictEqual(r.headers.get('x-robots-tag'), 'noindex, nofollow', p);
            }
            const h = await head(p, headers);
            assert.strictEqual(h.status, 400, `HEAD ${p}`);
        }
    }
});

t('a valid browse cursor alone pages the browse on the page and on every twin, never the front page', async () => {
    const api = await get('/api/v1/search?limit=5');
    assert.ok(api.body.next_cursor, 'a browse has a next page');
    const next = await get(`/api/v1/search?limit=5&cursor=${encodeURIComponent(api.body.next_cursor)}`);
    const firstTitle = api.body.results[0].title;
    const nextTitle = next.body.results[0].title;
    assert.notStrictEqual(firstTitle, nextTitle);
    const cursor = encodeURIComponent(api.body.next_cursor);
    for (const x of [`cursor=${cursor}`, `cursor[]=${cursor}`, `cursor=${cursor}&cursor=x`]) {
        for (const [p, headers] of everyAsk(x)) {
            const r = await get(p, headers);
            assert.strictEqual(r.status, 200, p);
            assert.ok(r.text.includes(nextTitle), `${p} has the next rows`);
            assert.ok(!r.text.includes(firstTitle), `${p} does not repeat the first page`);
            assert.ok(!/Search Fabric|Recently shipped on OpenVibe\.Search/.test(r.text), `${p} is not the front page`);
            assert.strictEqual(r.headers.get('x-robots-tag'), 'noindex, nofollow', `${p} is a results page`);
            const h = await head(p, headers);
            assert.strictEqual(h.status, 200, `HEAD ${p}`);
            assert.strictEqual(h.headers.get('x-robots-tag'), 'noindex, nofollow', `HEAD ${p}`);
        }
    }
});

t('every result twin keeps the results noindex, nofollow; the front page and /updates twins do not carry it', async () => {
    for (const x of ['q=kestrel', 'q[]=kestrel', 'q=kestrel&q=zzqq', 'owner=wiki', 'type[]=page', 'q=zzqqxxnothing']) {
        for (const [p, headers] of spellings(x)) {
            for (const method of [get, head]) {
                const r = await method(p, headers);
                assert.match(r.headers.get('content-type'), /^text\/markdown/, `${p} is a twin`);
                assert.strictEqual(r.headers.get('x-robots-tag'), 'noindex, nofollow', `${method === head ? 'HEAD ' : ''}${p}`);
            }
        }
    }
    for (const [p, headers] of [['/index.md', {}], ['/', { accept: AGENT }], ['/?format=markdown', {}], ['/updates.md', {}], ['/updates', { accept: AGENT }], ['/index.md?cursor=', {}], ['/?q=%20&format=markdown', {}]]) {
        const r = await get(p, headers);
        assert.match(r.headers.get('content-type'), /^text\/markdown/, p);
        assert.strictEqual(r.headers.get('x-robots-tag'), null, `${p} may be indexed`);
    }
    const refused = await get('/index.md?q=kestrel&cursor=not-a-cursor');
    assert.strictEqual(refused.status, 400);
    assert.strictEqual(refused.headers.get('x-robots-tag'), 'noindex, nofollow');
});

t('a result twin is never kept; the front page and /updates keep their cache policy and validators', async () => {
    await svc.store.apply(doc({ id: 'gone-pub', title: 'Withdrawn osprey', canonical_url: 'https://openvibe.wiki/p/osprey' }));
    for (const [p, headers] of spellings('q=osprey')) {
        const r = await get(p, headers);
        assert.ok(r.text.includes('Withdrawn osprey'), p);
        assert.strictEqual(r.headers.get('cache-control'), 'no-store', `${p} is not kept`);
    }
    await svc.store.remove('wiki', 'page', 'gone-pub');
    for (const [p, headers] of spellings('q=osprey')) {
        const r = await get(p, headers);
        assert.ok(!r.text.includes('Withdrawn osprey'), `${p} no longer shows the withdrawn document`);
        assert.strictEqual(r.headers.get('cache-control'), 'no-store', p);
    }
    for (const [p, headers, policy] of [['/index.md', {}, 'public, max-age=300'], ['/', { accept: AGENT }, 'private, max-age=300'],
        ['/updates.md', {}, 'public, max-age=300'], ['/updates', { accept: AGENT }, 'private, max-age=300']]) {
        const r = await get(p, headers);
        assert.strictEqual(r.headers.get('cache-control'), policy, `${p} keeps its policy`);
        const tag = r.headers.get('etag');
        assert.match(String(tag), /^W\/"md-/, `${p} keeps its validator`);
        assert.strictEqual((await get(p, { ...headers, 'if-none-match': tag })).status, 304, `${p} revalidates`);
    }
    const page = await get('/updates', { accept: 'text/html' });
    assert.strictEqual(page.headers.get('cache-control'), 'public, max-age=60, stale-while-revalidate=3600');
});

t('/index.md?q= searches there only with SEARCH_NAMED_RESULT_TWINS=1; until then it goes to the limited address', async () => {
    for (const [p, to] of [['/index.md?q=kestrel', '/?q=kestrel&format=markdown'], ['/index.md?q[]=kestrel&format=html', '/?q%5B%5D=kestrel&format=markdown'],
        ['/index.md?cursor=abc', '/?cursor=abc&format=markdown']]) {
        const r = await manual(p);
        assert.strictEqual(r.status, 302, p);
        assert.strictEqual(r.headers.get('location'), to, p);
        assert.strictEqual(r.headers.get('cache-control'), 'no-store', p);
        assert.strictEqual(r.headers.get('x-robots-tag'), 'noindex, nofollow', p);
    }
    // The operator's check (ov-debug logs search --grep index.md) says the switch is off, and never what was searched.
    const lines = twinLines(logged.lines).filter((l) => l.includes('302'));
    assert.ok(lines.length >= 3, 'each redirected named twin is logged');
    for (const l of lines) assert.match(l, /^\[twin\] (GET|HEAD) \/index\.md\?q= 302: to \/\?… \(SEARCH_NAMED_RESULT_TWINS is off\)$/);
    assert.ok(!logged.lines.some((l) => l.includes('kestrel')), 'the words searched are not logged');
    assert.strictEqual((await manual('/index.md')).status, 200, 'the front page twin is where it was');
    assert.strictEqual((await manual('/updates.md?q=kestrel')).status, 200, '/updates has no search');
});

t('with SEARCH_NAMED_RESULT_TWINS off a results page and its twin name the Markdown alternate that answers, not a redirect', async () => {
    const asked = [['/?q=kestrel', { accept: 'text/html' }], ['/?q=kestrel&owner=wiki', { accept: 'text/html' }], ...spellings('q=kestrel').slice(1)];
    for (const [p, headers] of asked) {
        const r = await manual(p, headers);
        assert.strictEqual(r.status, 200, p);
        const alternate = alternateOf(r);
        assert.ok(alternate, `${p} names its Markdown alternate`);
        const to = new URL(alternate, svc.base);
        assert.ok(!to.pathname.endsWith('.md'), `${p} does not name /index.md?q=, a 302 while the switch is off: ${alternate}`);
        // Followed without redirects, as a reader counts it: the twin itself, the same document every spelling answers.
        const twin = await manual(to.pathname + to.search);
        assert.strictEqual(twin.status, 200, `${p}: its alternate ${alternate} answers`);
        assert.match(twin.headers.get('content-type'), /^text\/markdown/, alternate);
        assert.ok((await twin.text()).includes('Negotiated kestrel'), `${alternate} carries the results`);
        assert.strictEqual(new URLSearchParams(to.search).get('q'), 'kestrel', `${alternate} keeps the search`);
        // And the twin names itself again, so following it once more is no redirect either.
        assert.strictEqual(alternateOf(twin), to.pathname + to.search, `${alternate} names itself`);
    }
    // The front page and /updates twins have no query and answer at their .md address: those names stay.
    assert.strictEqual(new URL(alternateOf(await manual('/', { accept: 'text/html' })), svc.base).pathname, '/index.md');
    assert.strictEqual(alternateOf(await manual('/', { accept: AGENT })), '/index.md');
    assert.strictEqual(new URL(alternateOf(await manual('/updates', { accept: 'text/html' })), svc.base).pathname, '/updates.md');
});

t('shutdown', async () => { await svc.stop(); });

t('with SEARCH_NAMED_RESULT_TWINS=1 the named twin searches at its own address', async () => {
    const onLog = capture();
    const on = await boot({ env: { SEARCH_NAMED_RESULT_TWINS: '1' }, log: onLog.log });
    try {
        await on.store.apply(doc({ id: 'named-pub', title: 'Named kestrel', canonical_url: 'https://openvibe.wiki/p/named' }));
        for (const p of ['/index.md?q=kestrel', '/index.md?q[]=kestrel&format=markdown&format=markdown']) {
            const r = await fetch(on.base + p, { redirect: 'manual' });
            assert.strictEqual(r.status, 200, p);
            assert.match(r.headers.get('content-type'), /^text\/markdown/);
            assert.strictEqual(r.headers.get('cache-control'), 'no-store', p);
            assert.strictEqual(r.headers.get('x-robots-tag'), 'noindex, nofollow', `${p} is kept out of search engines`);
            assert.ok((await r.text()).includes('Named kestrel'), `${p} carries the results`);
        }
        // With the switch on, /index.md?q= answers itself (above), so the page and every twin name it.
        for (const [p, headers] of [['/?q=kestrel', { accept: 'text/html' }], ['/?q=kestrel&format=markdown', {}], ['/?q=kestrel', { accept: AGENT }]]) {
            const r = await fetch(on.base + p, { headers, redirect: 'manual' });
            assert.strictEqual(new URL(alternateOf(r), on.base).pathname + new URL(alternateOf(r), on.base).search, '/index.md?q=kestrel', p);
        }
        const bad = await fetch(on.base + '/index.md?cursor[]=not-a-cursor', { redirect: 'manual' });
        assert.strictEqual(bad.status, 400, 'a cursor alone is a refused search at the named twin too');
        assert.strictEqual(bad.headers.get('x-robots-tag'), 'noindex, nofollow');
        // One line for each, with how many results it found: what an operator checks once the switch is on.
        for (let i = 1; i <= 21; i++) {
            await on.store.apply(doc({ id: `many-${i}`, title: `Many osprey ${i}`, summary: 'manyosprey', body: 'manyosprey', canonical_url: `https://openvibe.wiki/p/many-${i}` }));
        }
        assert.strictEqual((await fetch(on.base + '/index.md?q=zzqqxxnothing')).status, 200);
        assert.strictEqual((await fetch(on.base + '/index.md?q=manyosprey')).status, 200);
        await fetch(on.base + '/?q=kestrel&format=markdown');
        await fetch(on.base + '/index.md');
        assert.deepStrictEqual(twinLines(onLog.lines), [
            '[twin] GET /index.md?q= 200: 1 result',
            '[twin] GET /index.md?q= 200: 1 result',
            '[twin] GET /index.md?q= 400: refused',
            '[twin] GET /index.md?q= 200: 0 results',
            '[twin] GET /index.md?q= 200: 20 results, more follow',
        ]);
        assert.ok(!onLog.lines.some((l) => /kestrel|osprey|zzqq|not-a-cursor/.test(l)), 'the words searched are not logged');

        // A reader that gives up while the search is slow still leaves its one line (it left none: no 'finish').
        onLog.lines.length = 0;
        const run = on.searcher.run;
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        let reached;
        const searching = new Promise((resolve) => { reached = resolve; });
        on.searcher.run = async (args) => { reached(); await gate; return run.call(on.searcher, args); };
        let guard;
        try {
            const leaving = new AbortController();
            const asked = fetch(on.base + '/index.md?q=manyosprey', { signal: leaving.signal }).catch((err) => err.name);
            await searching;
            const seen = new Promise((resolve) => { onLog.waiter = resolve; });
            leaving.abort();
            assert.strictEqual(await asked, 'AbortError');
            await Promise.race([seen, new Promise((_, reject) => { guard = setTimeout(() => reject(new Error('no line for a twin whose reader left')), 5000); })]);
        } finally {
            clearTimeout(guard);
            release();
            on.searcher.run = run;
        }
        assert.strictEqual((await fetch(on.base + '/index.md?q=zzqqxxnothing')).status, 200);
        assert.deepStrictEqual(twinLines(onLog.lines), [
            '[twin] GET /index.md?q= closed: the reader left before the answer',
            '[twin] GET /index.md?q= 200: 0 results',
        ], 'one line for the reader that left, none more when its search ends, and the next twin as before');
    } finally {
        await on.stop();
    }
});

t.run();
