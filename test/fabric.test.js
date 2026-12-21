'use strict';
/**
 * Search Fabric (server/fabric, POST/GET /api/v1/query and /api/v1/query/providers):
 * network visibility, mine only for a person, the web ladder (open index, Exchange search v2, paid DeepSeek,
 * free Wikipedia), cache hits, quick depth, provider failures that do not sink the network scope, the
 * daily cap, a bad request, GET/POST parity and CORS, provider offers, and freshness/site filters.
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { ids } = require('openvibe-contracts');
const { boot, request, userToken, doc, suite } = require('./helpers');

const t = suite('fabric');
const alice = ids.newId('user');
const asAlice = { token: userToken({ subjectId: alice, aud: ['openvibe.search'] }) };
const AI_ENV = { OV_AI_INTERNAL_URL: 'http://ai.test', OV_OAUTH_CLIENT_SECRET: 'test-ai-secret', SEARCH_WEB_DAILY: '500' };
const RETRIEVED = '2026-10-28T12:00:00.000Z';

let svc;
const call = (method, p, opts = {}) => request(svc.base, method, p, opts);

let aiCalls = [];
let research = null;
// Exchange search v2 (POST /v1/search): unanswered (503) unless a test sets it, so the older steps stay covered.
let v2Calls = [];
let v2 = null;

function response(status, json) {
    return { ok: status >= 200 && status < 300, status, json: async () => json, text: async () => JSON.stringify(json) };
}

function runWith(sources, providers = {}, retrievedAt = RETRIEVED) {
    return { run: { status: 'succeeded', output: { sources, providers, usage: {}, retrieved_at: retrievedAt } } };
}

function wikiSource(overrides = {}) {
    return {
        source_type: 'wikipedia', url: 'https://en.wikipedia.org/wiki/Test', title: 'Test — Wikipedia',
        snippet: '<p>An <b>article</b> &amp; its summary.</p>', retrieved_at: RETRIEVED,
        provenance: { provider: 'wikipedia' }, ...overrides,
    };
}

function webSource(overrides = {}) {
    return {
        source_type: 'web', url: 'https://deep.example/quasar', title: 'Quasar result',
        snippet: 'A web snippet', retrieved_at: RETRIEVED, published_at: '2026-10-27T00:00:00Z',
        provenance: { provider: 'deepseek' }, ...overrides,
    };
}

function defaultResearch(body) {
    if (body.providers.includes('deepseek')) {
        return runWith([webSource()], { deepseek: { ok: true, count: 1, ms: 10 } });
    }
    return runWith([wikiSource()], { wikipedia: { ok: true, count: 1, ms: 10 } });
}

async function fetchImpl(url, opts = {}) {
    const u = String(url);
    if (u.includes('/oauth/token')) return response(200, { access_token: 'test-ai-token', token_type: 'Bearer', expires_in: 300 });
    if (u.includes('/api/v1/research')) {
        const body = opts.body ? JSON.parse(opts.body) : {};
        aiCalls.push(body);
        if (research) return research(body, opts);
        return response(200, defaultResearch(body));
    }
    if (u.endsWith('/v1/search')) {
        const body = opts.body ? JSON.parse(opts.body) : {};
        v2Calls.push({ body, auth: opts.headers && opts.headers.Authorization });
        if (v2) return v2(body, opts);
        return response(503, { code: 'search.unavailable' });
    }
    throw new Error(`unexpected fetch ${u}`);
}

function v2Answer(body, rows) {
    return response(200, {
        results: rows,
        queries: { asked: [body.q], variants: [], follow_ups: [], sites: [] },
        receipt: { engine: 'multi', depth: body.depth, cost_usd: 0.0011, time_ms: 900, engines: ['brave', 'exa'], found: 9, duplicates_removed: 3, calls: [] },
    });
}

t('boot with the web ladder configured and the fixtures indexed', async () => {
    svc = await boot({ env: AI_ENV, fetchImpl });
    await svc.store.apply(doc({ id: 'solstice-public', title: 'Solstice migration public', body: 'solstice public body', canonical_url: 'https://openvibe.wiki/p/solstice' }));
    await svc.store.apply(doc({
        id: 'solstice-private', visibility: 'private', acl: { subjects: [alice] },
        title: 'Solstice migration private', body: 'solstice private body', canonical_url: 'https://openvibe.wiki/p/solstice-private',
    }));
    await svc.store.apply(doc({ owner: 'sources', type: 'item', id: 'src_pulsar', title: 'Pulsar source page', body: 'pulsar', canonical_url: 'https://sources.example/pulsar' }));
    await svc.store.apply(doc({ id: 'failure-public', title: 'Failure report public', body: 'failure', canonical_url: 'https://openvibe.wiki/p/failure' }));
    // 12-15: a picture the owner sends as facets.image (Media's only), and one from elsewhere that is never passed on.
    await svc.store.apply(doc({ id: 'quasar-pic', title: 'Quasar stream recording', body: 'quasar', canonical_url: 'https://openvibe.wiki/p/quasar', facets: { image: 'https://openvibe.media/t/vod-1-2.jpg?w=320&fmt=webp', author: 'Alex', views: 12 } }));
    await svc.store.apply(doc({ id: 'quasar-other', title: 'Quasar elsewhere', body: 'quasar', canonical_url: 'https://openvibe.wiki/p/quasar-other', facets: { image: 'https://evil.example/x.jpg' } }));
});

t('a result carries its document\'s picture from facets.image, only from OpenVibe.Media (12-15)', async () => {
    const r = await call('POST', '/api/v1/query', { body: { q: 'quasar', scopes: ['network'] } });
    assert.strictEqual(r.status, 200, r.text);
    const by = Object.fromEntries(r.body.results.map((x) => [x.id, x.image]));
    assert.strictEqual(by['quasar-pic'], 'https://openvibe.media/t/vod-1-2.jpg?w=320&fmt=webp');
    assert.strictEqual(by['quasar-other'], null, 'another host\'s picture is never passed on');
    // Who made it and how many saw it (Contracts 0.465.0), only when sent.
    const pic = r.body.results.find((x) => x.id === 'quasar-pic'), other = r.body.results.find((x) => x.id === 'quasar-other');
    assert.deepStrictEqual([pic.author, pic.views], [{ name: 'Alex' }, 12]);
    assert.ok(!('author' in other) && !('views' in other), 'nothing claimed when nothing was sent');
    const v = contracts.validate('search.fabric-result@1', r.body);
    assert.ok(v.valid, JSON.stringify(v.errors));
});

t('anonymous network: public published documents only, as document results, and the answer validates', async () => {
    const r = await call('POST', '/api/v1/query', { body: { q: 'solstice', scopes: ['network'] } });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.body.results.map((x) => x.id), ['solstice-public']);
    assert.ok(r.body.results.every((x) => x.scope === 'network' && x.kind === 'document' && x.owner === 'wiki' && x.type === 'page'));
    assert.strictEqual(r.body.groups.network, 1);
    assert.ok(!('q' in r.body), 'the answer never echoes the query');
    const v = contracts.validate('search.fabric-result@1', r.body);
    assert.ok(v.valid, JSON.stringify(v.errors));
});

t('mine: anonymous is skipped, a signed-in person gets their private document', async () => {
    const anon = await call('POST', '/api/v1/query', { body: { q: 'solstice', scopes: ['mine'] } });
    assert.strictEqual(anon.status, 200);
    assert.deepStrictEqual(anon.body.results, []);
    assert.strictEqual(anon.body.route.explain.find((e) => e.scope === 'mine').skipped, 'needs a signed-in person');

    const mine = await call('POST', '/api/v1/query', { ...asAlice, body: { q: 'solstice', scopes: ['mine'] } });
    assert.strictEqual(mine.status, 200, mine.text);
    assert.deepStrictEqual(mine.body.results.map((x) => x.id), ['solstice-private']);
    assert.ok(mine.body.results.every((x) => x.scope === 'mine' && x.kind === 'document'));
});

t('web anonymous: the open index runs, DeepSeek is skipped, Wikipedia answers and citations are numbered', async () => {
    aiCalls = [];
    const r = await call('POST', '/api/v1/query', { body: { q: 'pulsar', scopes: ['web'] } });
    assert.strictEqual(r.status, 200, r.text);
    const explain = r.body.route.explain;
    assert.strictEqual(explain.find((e) => e.step === 'open_index').ok, true);
    assert.strictEqual(explain.find((e) => e.step === 'deepseek').skipped, 'paid providers need a signed-in person');
    assert.strictEqual(explain.find((e) => e.step === 'exchange').skipped, 'paid providers need a signed-in person');
    assert.strictEqual(explain.find((e) => e.step === 'wikipedia').ok, true);
    assert.deepStrictEqual(aiCalls.map((b) => b.providers), [['wikipedia']], 'only the free provider is called');
    assert.ok(r.body.results.some((x) => x.provider === 'wikipedia'), r.text);
    assert.strictEqual(r.body.citations[0].n, 1);
    assert.deepStrictEqual(r.body.citations.map((c) => c.n), r.body.citations.map((_c, i) => i + 1));
    assert.strictEqual(r.body.citations[0].url, r.body.results.find((x) => x.scope === 'web').url);
});

t('web signed in: DeepSeek answers and costs $0.00075; the same query again is a free cache hit', async () => {
    aiCalls = [];
    const first = await call('POST', '/api/v1/query', { ...asAlice, body: { q: 'quasar', scopes: ['web'] } });
    assert.strictEqual(first.status, 200, first.text);
    assert.deepStrictEqual(aiCalls[0].providers, ['deepseek']);
    assert.strictEqual(first.body.route.cost_usd, 0.00075);
    assert.strictEqual(first.body.route.explain.find((e) => e.step === 'deepseek').cost_usd, 0.00075);
    assert.ok(aiCalls.length >= 1);

    aiCalls = [];
    const again = await call('POST', '/api/v1/query', { ...asAlice, body: { q: 'quasar', scopes: ['web'] } });
    assert.strictEqual(again.status, 200, again.text);
    const deep = again.body.route.explain.find((e) => e.step === 'deepseek');
    assert.deepStrictEqual([deep.cached, deep.cost_usd, deep.ok], [true, 0, true]);
    assert.strictEqual(again.body.route.cost_usd, 0);
    assert.strictEqual(aiCalls.length, 0, 'a cache hit never reaches AI');
});

t('depth quick reads indexes and caches only: AI is never called', async () => {
    aiCalls = [];
    const r = await call('POST', '/api/v1/query', { ...asAlice, body: { q: 'quick only', scopes: ['web'], depth: 'quick' } });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(aiCalls.length, 0);
    assert.strictEqual(r.body.route.explain.find((e) => e.step === 'deepseek').skipped, 'quick search reads indexes only');
    assert.strictEqual(r.body.route.explain.find((e) => e.step === 'wikipedia').skipped, 'quick search reads indexes only');
});

t('AI answers 500: that step is not ok, while the network scope in the same request still answers', async () => {
    research = () => response(500, { error: 'boom' });
    try {
        const r = await call('POST', '/api/v1/query', { ...asAlice, body: { q: 'failure', scopes: ['network', 'web'] } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.route.explain.find((e) => e.step === 'deepseek').ok, false);
        assert.deepStrictEqual(r.body.results.filter((x) => x.scope === 'network').map((x) => x.id), ['failure-public']);
    } finally {
        research = null;
    }
});

t('daily cap: a second distinct signed-in query skips DeepSeek with daily cap reached', async () => {
    const calls = [];
    const capFetch = async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('/oauth/token')) return response(200, { access_token: 'cap-token', token_type: 'Bearer', expires_in: 300 });
        if (u.includes('/api/v1/research')) {
            const body = opts.body ? JSON.parse(opts.body) : {};
            calls.push(body);
            return response(200, defaultResearch(body));
        }
        throw new Error(`unexpected fetch ${u}`);
    };
    const capSvc = await boot({ env: { ...AI_ENV, SEARCH_WEB_DAILY: '1' }, fetchImpl: capFetch });
    try {
        const one = await request(capSvc.base, 'POST', '/api/v1/query', { ...asAlice, body: { q: 'cap one', scopes: ['web'] } });
        assert.strictEqual(one.status, 200, one.text);
        assert.strictEqual(one.body.route.explain.find((e) => e.step === 'deepseek').ok, true);
        const two = await request(capSvc.base, 'POST', '/api/v1/query', { ...asAlice, body: { q: 'cap two', scopes: ['web'] } });
        assert.strictEqual(two.status, 200, two.text);
        assert.strictEqual(two.body.route.explain.find((e) => e.step === 'deepseek').skipped, 'daily cap reached');
    } finally {
        await capSvc.stop();
    }
});

t('a bad request is 400 search.bad_query', async () => {
    const r = await call('POST', '/api/v1/query', { body: { q: 'x', scopes: ['everything'] } });
    assert.strictEqual(r.status, 400, r.text);
    assert.strictEqual(r.body.code, 'search.bad_query');
});

t('GET /api/v1/query equals the POST answer in shape and results; CORS is on GET only', async () => {
    const posted = await call('POST', '/api/v1/query', { body: { q: 'both', scopes: ['network', 'web'] } });
    assert.strictEqual(posted.status, 200, posted.text);
    assert.strictEqual(posted.headers.get('access-control-allow-origin'), null, 'POST is not cross-site readable');

    const got = await call('GET', '/api/v1/query?q=both&scopes=network,web');
    assert.strictEqual(got.status, 200, got.text);
    assert.strictEqual(got.headers.get('access-control-allow-origin'), '*');
    assert.deepStrictEqual(Object.keys(got.body).sort(), Object.keys(posted.body).sort());
    assert.deepStrictEqual(got.body.groups, posted.body.groups);
    assert.deepStrictEqual(got.body.results, posted.body.results, 'the second answer is the same cached page');
});

t('provider offers validate against search.provider-offer@1', async () => {
    const r = await call('GET', '/api/v1/query/providers');
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.body.providers.map((p) => p.provider), ['open_index', 'exchange', 'deepseek', 'wikipedia']);
    for (const offer of r.body.providers) {
        const v = contracts.validate('search.provider-offer@1', offer);
        assert.ok(v.valid, `${offer.provider}: ${JSON.stringify(v.errors)}`);
    }
    const deep = r.body.providers.find((p) => p.provider === 'deepseek');
    assert.strictEqual(deep.daily_cap, 500);
    assert.ok(Number.isInteger(deep.used_today) && deep.used_today >= 1);
    assert.strictEqual(deep.terms_url, 'https://api-docs.deepseek.com/guides/search');
});

t('freshness day drops an old dated result; filters.site keeps only that host', async () => {
    research = (body) => {
        if (body.query === 'fresh check') {
            return response(200, runWith([
                wikiSource({ url: 'https://example.com/old', title: 'Old', published_at: '2020-01-01T00:00:00Z' }),
                wikiSource({ url: 'https://example.com/new', title: 'New', published_at: new Date().toISOString() }),
            ], { wikipedia: { ok: true, count: 2, ms: 5 } }));
        }
        return response(200, runWith([
            wikiSource({ url: 'https://example.com/kept', title: 'Kept' }),
            wikiSource({ url: 'https://other.test/dropped', title: 'Dropped' }),
        ], { wikipedia: { ok: true, count: 2, ms: 5 } }));
    };
    try {
        const fresh = await call('POST', '/api/v1/query', { body: { q: 'fresh check', scopes: ['web'], freshness: 'day' } });
        assert.strictEqual(fresh.status, 200, fresh.text);
        assert.deepStrictEqual(fresh.body.results.map((x) => x.url), ['https://example.com/new']);

        const site = await call('POST', '/api/v1/query', { ...asAlice, body: { q: 'site check', scopes: ['web'], limit: 1, filters: { site: 'example.com' } } });
        assert.strictEqual(site.status, 200, site.text);
        assert.deepStrictEqual(site.body.results.map((x) => x.url), ['https://example.com/kept'], 'site filter runs before the limit and fallback decisions');
    } finally {
        research = null;
    }
});

t('legacy web fallback sends the canonical site hint and the actual cap once per provider', async () => {
    const eight = Array.from({ length: 8 }, (_, i) => webSource({ url: `https://other${i}.example/page`, title: `Other ${i}`, snippet: `other ${i}` }));
    const target = webSource({ url: 'https://target.example/later', title: 'Target later', snippet: 'the target passage' });
    const seen = [];
    research = (body) => {
        seen.push(body);
        if (Number(body.max_sources) > 20) {
            return response(422, { code: 'input.invalid', detail: 'max_sources must be <= 20' });
        }
        // The AI workflow schema allows 20, but the actual DeepSeek dispatch clips at 128 and only asks for eight.
        if (/site:target\.example/.test(String(body.query).slice(0, 128))) {
            return response(200, runWith([target], { deepseek: { ok: true, count: 1, ms: 10 } }));
        }
        return response(200, runWith(eight, { deepseek: { ok: true, count: 8, ms: 10 } }));
    };
    try {
        const r = await call('POST', '/api/v1/query', { ...asAlice, body: { q: 'legacy site cap ' + 'see the detailed fixture '.repeat(7), scopes: ['web'], limit: 3, filters: { site: 'target.example' } } });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.body.results.map((x) => x.url), ['https://target.example/later'], 'the site operator reaches the actual 128-unit adapter, not only the 200-unit workflow');
        assert.ok(seen.length >= 1 && seen.every(body => body.max_sources === 20), 'never asks a legacy provider to exceed the contract');
        assert.equal(new Set(seen.map(body => body.providers.join(','))).size, seen.length, 'no retry for an invalid wider limit');
        assert.ok(seen.every((body) => /site:target\.example/.test(String(body.query))), 'every legacy ask names the site in its query');
    } finally {
        research = null;
    }
});

t('scoped legacy provider windows stay honest when capped, filtered, cached, or too narrow to dispatch', async () => {
    const asks = [];
    const foreign = (i) => webSource({ url: `https://aside-${i}.example/result` });
    const result = (host) => webSource({ url: `https://${host}/fixture`, title: 'Scoped legacy fixture' });
    research = (body) => {
        asks.push(body);
        if (body.providers.includes('wikipedia')) {
            assert.equal(body.lang, 'fr', 'ask the intrinsically scoped locale, not a literal site: token as a Wikipedia word');
            assert.doesNotMatch(body.query, /site:/);
            return response(200, runWith([wikiSource({ url: 'https://fr.wikipedia.org/wiki/Test' })], { wikipedia: { ok: true, count: 5 } }));
        }
        if (body.query.endsWith('strict zero')) return response(200, runWith([], { deepseek: { ok: true, count: 0 } }));
        if (body.query.endsWith('raw window')) return response(200, runWith(Array.from({ length: 8 }, (_, i) => foreign(i)), { deepseek: { ok: true, count: 8 } }));
        if (body.query.endsWith('broad hits')) return response(200, runWith([foreign(0), result('target.example')], { deepseek: { ok: true, count: 2 } }));
        return response(200, runWith([result('target.example')], { deepseek: { ok: true, count: 8 } }));
    };
    const body = (q, site) => ({ q, scopes: ['web'], limit: 3, filters: { site } });
    const scopedUser = { token: userToken({ aud: ['openvibe.search'] }) };
    const auth = { authorization: 'Bearer ' + scopedUser.token };
    const legacyRow = r => r.body.route.explain.find(e => e.step === 'deepseek');
    const incomplete = r => assert.match(r.skipped, /site-filtered results are incomplete/);
    try {
        for (const [q, expected] of [['raw window', 0], ['broad hits', 1], ['receipt window', 1]]) {
            const r = await call('POST', '/api/v1/query', { ...scopedUser, body: body(q, 'target.example') });
            assert.equal(r.status, 200, r.text);
            assert.equal(r.body.groups.web, expected);
            assert.equal(legacyRow(r).ok, false);
            incomplete(legacyRow(r));
            assert.ok(r.body.results.every(x => new URL(x.url).hostname === 'target.example'));
            assert.ok(contracts.validate('search.fabric-result@1', r.body).valid);
            const askCount = asks.length;
            const path = '/.well-known/search?' + new URLSearchParams({ q, site: 'www.target.example', scopes: 'web' });
            const get = await fetch(svc.base + path, { headers: auth });
            assert.equal(get.status, 200);
            const md = await get.text();
            assert.match(md, /web search is incomplete/);
            assert.doesNotMatch(md, /No public passages matched|temporarily unavailable/);
            assert.equal(asks.length, askCount, 'site aliases share the partial cache without another provider call');
            const cache = await call('POST', '/api/v1/query', { ...scopedUser, body: body(q, 'www.target.example') });
            assert.equal(legacyRow(cache).cached, true);
            incomplete(legacyRow(cache));
            assert.equal(legacyRow(cache).cost_usd, 0);
            const head = await fetch(svc.base + path, { headers: auth, method: 'HEAD' });
            assert.equal(head.status, 200);
            assert.equal(head.headers.get('etag'), null);
            assert.equal(await head.text(), '');
            assert.equal(asks.length, askCount, 'warm HEAD also preserves zero dispatch');
        }
        const zero = await call('POST', '/api/v1/query', { ...scopedUser, body: body('strict zero', 'target.example') });
        assert.equal(legacyRow(zero).ok, true);
        assert.equal(legacyRow(zero).skipped, undefined);

        const wiki = await call('POST', '/api/v1/query', { body: body('recherche', 'fr.wikipedia.org') });
        assert.equal(wiki.body.groups.web, 1);
        incomplete(wiki.body.route.explain.find(e => e.step === 'wikipedia'));

        const unicode = 'fixture 🐙 ' + '🐙'.repeat(75);
        const u = await call('POST', '/api/v1/query', { ...scopedUser, body: body(unicode, 'www.target.example') });
        assert.equal(u.status, 200);
        const request = asks.at(-1);
        assert.ok(request.query.length <= 128);
        assert.match(request.query, /^site:target\.example /);
        assert.ok(!/[\uD800-\uDBFF]$/.test(request.query));
        incomplete(legacyRow(u));

        const overBudget = 'a'.repeat(63) + '.' + 'b'.repeat(63) + '.example';
        const before = asks.length;
        const wide = await call('POST', '/api/v1/query', { ...scopedUser, body: body('scope too wide', overBudget) });
        assert.equal(wide.status, 200, wide.text);
        incomplete(legacyRow(wide));
        assert.equal(asks.length, before, 'do not dispatch a truncated or unscoped legacy request');
        assert.equal(wide.body.route.cost_usd, 0);
    } finally { research = null; }
});

t('invalid normalized sites are rejected on both fabric callers before ranking or dispatch', async () => {
    const scopedUser = { token: userToken({ aud: ['openvibe.search'] }) };
    const aiBefore = aiCalls.length, v2Before = v2Calls.length;
    for (const site of ['www.', 'www..target.example', '-invalid.example', 'a'.repeat(64) + '.example']) {
        const post = await call('POST', '/api/v1/query', { ...scopedUser, body: { q: 'solstice', scopes: ['network', 'web'], filters: { site } } });
        const get = await call('GET', '/api/v1/query?' + new URLSearchParams({ q: 'solstice', site }).toString(), scopedUser);
        for (const r of [post, get]) {
            assert.equal(r.status, 400, site);
            assert.equal(r.body.code, 'search.bad_query');
            assert.ok(!r.body.results);
        }
    }
    assert.equal(aiCalls.length, aiBefore);
    assert.equal(v2Calls.length, v2Before);
});

t('bare and www apply before ranking in the default scope and across continuations', async () => {
    await svc.store.apply(doc({ id: 'sitecursor-one', title: 'Orbitcursor alpha', body: 'orbitcursor result words', canonical_url: 'https://target.example/a' }));
    await svc.store.apply(doc({ id: 'sitecursor-two', title: 'Orbitcursor beta', body: 'orbitcursor result words', canonical_url: 'https://www.target.example/b' }));
    await svc.store.apply(doc({ id: 'sitecursor-other', title: 'Orbitcursor alpha beta', body: 'orbitcursor result words', canonical_url: 'https://unrelated.example/c' }));
    const next = (site, cursor) => call('POST', '/api/v1/query', {
        body: { q: 'orbitcursor', limit: 1, filters: { site }, ...(cursor ? { cursor } : {}) },
    });
    const bare = await next('target.example');
    const www = await next('www.target.example');
    assert.equal(bare.status, 200);
    assert.ok(bare.body.next_cursor);
    assert.deepEqual(www.body.results, bare.body.results);
    const continued = await next('www.target.example', bare.body.next_cursor);
    assert.equal(continued.status, 200, continued.text);
    assert.deepEqual(new Set([bare.body.results[0]?.id, continued.body.results[0]?.id]), new Set(['sitecursor-one', 'sitecursor-two']));
});

t('filters.site narrows the network scope before ranking and limit', async () => {
    await svc.store.apply(doc({ id: 'sitefilter-wiki', title: 'Sitefilter wiki', body: 'sitefilter network words', canonical_url: 'https://openvibe.wiki/p/sitefilter' }));
    await svc.store.apply(doc({ id: 'sitefilter-blog', title: 'Sitefilter blog', body: 'sitefilter network words', canonical_url: 'https://openvibe.blog/p/sitefilter' }));
    const r = await call('POST', '/api/v1/query', { body: { q: 'sitefilter', scopes: ['network'], limit: 1, filters: { site: 'openvibe.blog' } } });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.body.results.map((x) => x.url), ['https://openvibe.blog/p/sitefilter'], 'a valid site hit is not behind an unrelated top result');
});

t('web signed in: Exchange search v2 answers first, merged engines, the passage as the snippet; DeepSeek is not called', async () => {
    aiCalls = []; v2Calls = [];
    v2 = (body) => v2Answer(body, [
        { title: 'Nebula &amp; hours', url: 'https://nebula.example/hours', snippet: 'short', excerpt: 'The nebula museum opens at 10:00 [passage].', engines: ['brave', 'exa'], engine: 'brave', published: new Date().toISOString() },
        { title: 'Nebula visit', url: 'https://nebula.example/visit', snippet: 'Plan a visit', engines: ['exa'], engine: 'exa' },
        { title: 'Nebula news', url: 'https://nebula.example/news', snippet: 'News', engines: ['brave'], engine: 'brave' },
    ]);
    try {
        const r = await call('POST', '/api/v1/query', { ...asAlice, body: { q: 'nebula museum hours', scopes: ['web'], freshness: 'week', filters: { site: 'nebula.example' } } });
        assert.strictEqual(r.status, 200, r.text);
        const step = r.body.route.explain.find((e) => e.step === 'exchange');
        assert.deepStrictEqual([step.ok, step.count, step.cost_usd], [true, 3, 0.0011], 'count reflects the site-filtered results');
        assert.strictEqual(r.body.route.explain.find((e) => e.step === 'deepseek').skipped, 'earlier steps answered');
        assert.strictEqual(aiCalls.length, 0, 'the research workflow is not asked');
        const sent = v2Calls[v2Calls.length - 1];
        assert.strictEqual(sent.auth, 'Bearer test-ai-token', 'Search asks as its own service');
        assert.strictEqual(sent.body.depth, 'fast', "the fabric's standard depth is v2's fast");
        assert.deepStrictEqual(sent.body.include_domains, ['nebula.example']);
        assert.match(sent.body.from, /^\d{4}-\d{2}-\d{2}$/, 'a week is a from date');
        assert.strictEqual(sent.body.max_cost_usd, 0.003);
        const first = r.body.results.find((x) => x.url === 'https://nebula.example/hours');
        assert.ok(first, r.text);
        assert.strictEqual(first.title, 'Nebula & hours');
        assert.strictEqual(first.snippet, 'The nebula museum opens at 10:00 [passage].');
        assert.strictEqual(first.provider, 'brave');
        const v = contracts.validate('search.fabric-result@1', r.body);
        assert.ok(v.valid, JSON.stringify(v.errors));
    } finally {
        v2 = null;
    }
});

t('depth deep asks v2 standard, skips the DeepSeek step v2 already covered, and climbs the free steps', async () => {
    aiCalls = []; v2Calls = [];
    v2 = (body) => v2Answer(body, [{ title: 'Deep one', url: 'https://deep.example/one', snippet: 'one', engines: ['brave'] }]);
    try {
        const r = await call('POST', '/api/v1/query', { ...asAlice, body: { q: 'deep ladder check', scopes: ['web'], depth: 'deep' } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(v2Calls[0].body.depth, 'standard');
        assert.strictEqual(v2Calls[0].body.max_cost_usd, 0.012);
        assert.strictEqual(r.body.route.explain.find((e) => e.step === 'exchange').ok, true);
        assert.strictEqual(r.body.route.explain.find((e) => e.step === 'deepseek').skipped, 'search v2 asked DeepSeek already', 'not paid twice for one engine');
        assert.ok(!aiCalls.some((c) => (c.providers || []).includes('deepseek')), 'the research workflow is not asked for DeepSeek');
        assert.ok(r.body.route.explain.find((e) => e.step === 'wikipedia'), 'the free steps still run');
    } finally {
        v2 = null;
    }
});

t('stop', async () => { await svc.stop(); });

t.run();
