'use strict';
// Search for agents (plan-agent-web item 04): the Search host's cross-site GET|QUERY /.well-known/search answers
// Markdown passages with twin URLs and scores from the fabric (network,web by default), narrows with site=, keeps
// anonymous callers to public documents while signed-in callers keep their own fabric rules, handles empty/huge
// queries locally, serves anonymous GET with an ETag and HEAD metadata without a misleading validator, keeps credentialed/QUERY answers private, and refuses malformed/oversized bodies.
const assert = require('node:assert/strict');
const http = require('node:http');
const { ids } = require('openvibe-contracts');
const { boot, userToken, doc, suite } = require('./helpers');

const t = suite('agent-search');
const alice = ids.newId('user');
const bob = ids.newId('user');
const asAlice = { token: userToken({ subjectId: alice, aud: ['openvibe.search'] }) };
const asBob = { token: userToken({ subjectId: bob, aud: ['openvibe.search'] }) };
let svc;

const queryHttp = (base, path, body, { headers = {}, chunks = null } = {}) => new Promise((resolve, reject) => {
    const u = new URL(path, base);
    const req = http.request({ host: '127.0.0.1', port: u.port, path: u.pathname + u.search, method: 'QUERY', headers: { 'content-type': 'text/plain', ...headers } }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    if (chunks) { for (const c of chunks) req.write(c); req.end(); }
    else req.end(body);
});

t('boot and index public, other-host and private documents', async () => {
    svc = await boot();
    await svc.store.apply(doc({ id: 'solstice-wiki', title: 'Solstice migration guide', body: 'solstice public body about migration', canonical_url: 'https://openvibe.wiki/w/fixtures/solstice' }));
    await svc.store.apply(doc({ id: 'solstice-blog', owner: 'blog', type: 'post', title: 'Solstice notes', body: 'solstice notes from the blog', canonical_url: 'https://openvibe.blog/@fixtures/solstice-notes' }));
    await svc.store.apply(doc({ id: 'solstice-private', visibility: 'private', acl: { subjects: [alice] }, title: 'Solstice private notes', body: 'solstice secret body', canonical_url: 'https://openvibe.wiki/w/fixtures/solstice-private' }));
    await svc.store.apply(doc({ id: 'external-web', owner: 'sources', type: 'item', title: 'External page', body: 'externalunique passage', canonical_url: 'https://example.com/page' }));
    await svc.store.apply(doc({ id: 'root-query', owner: 'sources', type: 'item', title: 'Root query page', body: 'rootquery passage', canonical_url: 'https://example.com?campaign=1' }));
    await svc.store.apply(doc({ id: 'sitefilter-wiki', title: 'Sitefilter wiki top', body: 'sitefilter query words', canonical_url: 'https://openvibe.wiki/w/fixtures/sitefilter' }));
    await svc.store.apply(doc({ id: 'sitefilter-blog', title: 'Blog result', body: 'sitefilter query words', canonical_url: 'https://openvibe.blog/@fixtures/sitefilter' }));
    await svc.store.apply(doc({ id: 'twin-pics-picture', title: 'Pics picture', body: 'twinpath words', canonical_url: 'https://openvibe.pics/i/AbCdEfGh' }));
    await svc.store.apply(doc({ id: 'twin-pics-terms', title: 'Pics terms', body: 'twinpath words', canonical_url: 'https://openvibe.pics/terms' }));
    await svc.store.apply(doc({ id: 'twin-video-watch', title: 'Video watch', body: 'twinpath words', canonical_url: 'https://openvibe.video/watch?v=123' }));
    await svc.store.apply(doc({ id: 'twin-video-clip', title: 'Video clip', body: 'twinpath words', canonical_url: 'https://openvibe.video/c/456' }));
    await svc.store.apply(doc({ id: 'twin-video-channel', title: 'Video channel', body: 'twinpath words', canonical_url: 'https://openvibe.video/@alice' }));
    await svc.store.apply(doc({ id: 'twin-download-safety', title: 'Download safety', body: 'twinpath words', canonical_url: 'https://openvibe.download/safety' }));
    await svc.store.apply(doc({ id: 'twin-download-share', title: 'Download share', body: 'twinpath words', canonical_url: 'https://openvibe.download/s/abc123' }));
    await svc.store.apply(doc({ id: 'twin-wiki-api', title: 'Wiki API', body: 'twinpath words', canonical_url: 'https://openvibe.wiki/api/private' }));
    await svc.store.apply(doc({ id: 'twin-wiki-search', title: 'Wiki search', body: 'wikiexcludedtwin route words', canonical_url: 'https://openvibe.wiki/search' }));
    await svc.store.apply(doc({ id: 'twin-blog-alias', title: 'Blog short route', body: 'wikiexcludedtwin route words', canonical_url: 'https://openvibe.blog/p/short-alias' }));
    await svc.store.apply(doc({ id: 'twin-wiki-login', title: 'Wiki login', body: 'twinpath words', canonical_url: 'https://openvibe.wiki/login' }));
});

t('anonymous GET returns Markdown passages with known twins and no fabricated scores, public only, never publicly cached', async () => {
    const r = await fetch(`${svc.base}/.well-known/search?q=solstice`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'text/markdown; charset=utf-8');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.match(r.headers.get('vary'), /Accept/);
    assert.match(r.headers.get('vary'), /Authorization/);
    assert.match(r.headers.get('vary'), /Cookie/);
    const text = await r.text();
    assert.match(text, /^# Search results for: "solstice"/);
    assert.match(text, /## https:\/\/openvibe\.wiki\/w\/fixtures\/solstice\.md\n/);
    assert.match(text, /## https:\/\/openvibe\.blog\/@fixtures\/solstice-notes\.md\n/);
    assert.ok(!text.includes('score: 0.00'), 'missing scores are omitted, never fabricated as 0.00');
    assert.match(text, /solstice public body about migration|Solstice migration guide/);
    assert.ok(!text.includes('solstice secret body') && !text.includes('solstice-private'), 'anonymous sees no private document');
    const etag = r.headers.get('etag');
    assert.match(etag, /^W\/"search-/);
    const again = await fetch(`${svc.base}/.well-known/search?q=solstice`, { headers: { 'if-none-match': etag } });
    assert.equal(again.status, 304);
    assert.equal(await again.text(), '');
});

t('external canonical URLs stay canonical and site filters apply before per-scope limits', async () => {
    const ext = await fetch(`${svc.base}/.well-known/search?q=externalunique&scopes=network`);
    assert.equal(ext.status, 200);
    const extText = await ext.text();
    assert.ok(extText.includes('## https://example.com/page\n'), 'no invented .md twin for an external URL');
    assert.ok(!extText.includes('example.com/page.md'));
    const filtered = await fetch(`${svc.base}/.well-known/search?q=sitefilter&site=openvibe.blog&limit=1&scopes=network`);
    assert.equal(filtered.status, 200);
    const filteredText = await filtered.text();
    assert.match(filteredText, /openvibe\.blog\/@fixtures\/sitefilter\.md/);
    assert.ok(!filteredText.includes('openvibe.wiki/w/fixtures/sitefilter'), 'a valid site hit is not lost behind an unrelated top result');
    const rootQuery = await fetch(`${svc.base}/.well-known/search?q=rootquery&site=example.com&scopes=network`);
    assert.equal(rootQuery.status, 200);
    assert.match(await rootQuery.text(), /https:\/\/example\.com\?campaign=1/, 'site filter matches a root URL carrying a query');
});

t('site= narrows the network fabric results to that host', async () => {
    const onlyBlog = await fetch(`${svc.base}/.well-known/search?q=solstice&site=openvibe.blog`);
    assert.equal(onlyBlog.status, 200);
    const text = await onlyBlog.text();
    assert.match(text, /openvibe\.blog\/@fixtures\/solstice-notes\.md/);
    assert.ok(!text.includes('openvibe.wiki/w/fixtures/solstice.md'), 'other host excluded');
});

t('canonical URLs keep restricted documents and unsupported paths canonical', async () => {
    const signedIn = await fetch(`${svc.base}/.well-known/search?q=solstice&scopes=network&limit=10`, { headers: { authorization: `Bearer ${asAlice.token}` } });
    assert.equal(signedIn.status, 200);
    const signedText = await signedIn.text();
    assert.match(signedText, /## https:\/\/openvibe\.wiki\/w\/fixtures\/solstice-private\n/, 'a private network hit keeps its canonical URL');
    assert.ok(!signedText.includes('solstice-private.md'), 'no twin is invented for a restricted document in the network scope');
    assert.match(signedText, /https:\/\/openvibe\.wiki\/w\/fixtures\/solstice\.md/, 'a public known twin still renders its .md twin');

    const paths = await fetch(`${svc.base}/.well-known/search?q=twinpath&scopes=network&limit=10`);
    assert.equal(paths.status, 200);
    const text = await paths.text();
    assert.match(text, /## https:\/\/openvibe\.pics\/terms\.md\n/, 'Pics static pages have twins');
    assert.match(text, /## https:\/\/openvibe\.pics\/i\/AbCdEfGh\n/, 'Pics picture pages have no twins');
    assert.match(text, /## https:\/\/openvibe\.video\/watch\.md\?v=123\n/, 'Video /watch pages have twins');
    assert.match(text, /## https:\/\/openvibe\.video\/c\/456\.md\n/, 'Video clip pages have twins');
    assert.match(text, /## https:\/\/openvibe\.video\/@alice\n/, 'unsupported Video paths stay canonical');
    assert.match(text, /## https:\/\/openvibe\.download\/safety\.md\n/, 'Download static pages have twins');
    assert.match(text, /## https:\/\/openvibe\.download\/s\/abc123\n/, 'Download share links stay canonical');
    assert.match(text, /## https:\/\/openvibe\.wiki\/api\/private\n/, 'machine paths stay canonical');
    assert.match(text, /## https:\/\/openvibe\.wiki\/login\n/, 'sign-in paths stay canonical');
    assert.ok(!text.includes('openvibe.pics/i/AbCdEfGh.md') && !text.includes('openvibe.video/@alice.md') && !text.includes('openvibe.download/s/abc123.md') && !text.includes('openvibe.wiki/api/private.md') && !text.includes('openvibe.wiki/login.md'));
});

t('unknown public routes stay canonical and www agrees with bare before limits', async () => {
    const headers = { authorization: 'Bearer ' + userToken({ aud: ['openvibe.search'] }) };
    const paths = await fetch(svc.base + '/.well-known/search?q=wikiexcludedtwin&scopes=network', { headers });
    const text = await paths.text();
    assert.ok(text.includes('## https://openvibe.wiki/search\n'));
    assert.ok(text.includes('## https://openvibe.blog/p/short-alias\n'));
    assert.ok(!text.includes('search.md') && !text.includes('short-alias.md'));
    const bare = await fetch(svc.base + '/.well-known/search?q=sitefilter&site=openvibe.blog&scopes=network&limit=1', { headers });
    const www = await fetch(svc.base + '/.well-known/search?q=sitefilter&site=www.openvibe.blog&scopes=network&limit=1', { headers });
    const bareText = await bare.text();
    assert.ok(bareText.includes('Blog result'));
    assert.equal(await www.text(), bareText);
});

t('auth refusals never lose no-store or credential variance on GET, HEAD and QUERY', async () => {
    const expired = userToken({ subjectId: alice, aud: ['openvibe.search'], exp: 1 });
    const headers = { authorization: 'Bearer ' + expired };
    for (const method of ['GET', 'HEAD']) {
        const r = await fetch(svc.base + '/.well-known/search?q=solstice', { method, headers });
        assert.equal(r.status, 401);
        assert.equal(r.headers.get('cache-control'), 'no-store');
        for (const name of ['Accept', 'Authorization', 'Cookie', 'X-OV-Subject', 'X-OV-Groups', 'X-OV-Entitlements']) {
            assert.ok(r.headers.get('vary').split(/,\s*/).includes(name), method + ' varies on ' + name);
        }
        if (method === 'HEAD') assert.equal(await r.text(), '');
    }
    const q = await queryHttp(svc.base, '/.well-known/search', 'solstice', { headers });
    assert.equal(q.status, 401);
    assert.equal(q.headers['cache-control'], 'no-store');
    assert.match(q.headers.vary, /Authorization/);
});

t('an open-index exception preserves Network passages, but web-only is temporarily unavailable', async () => {
    const headers = { authorization: 'Bearer ' + userToken({ aud: ['openvibe.search'] }) };
    const old = svc.engine.search;
    svc.engine.search = async params => {
        if (params.filters.owner === 'sources') throw new Error('fixture index failure');
        return old(params);
    };
    try {
        const partial = await fetch(svc.base + '/.well-known/search?q=solstice', { headers });
        assert.equal(partial.status, 200);
        const text = await partial.text();
        assert.match(text, /Solstice migration guide/);
        assert.match(text, /web search is temporarily unavailable/);
        const web = await fetch(svc.base + '/.well-known/search?q=solstice&scopes=web', { headers });
        assert.equal(web.status, 503);
        assert.equal(web.headers.get('retry-after'), '30');
        const empty = await web.text();
        assert.match(empty, /temporarily unavailable/);
        assert.ok(!empty.includes('not indexed') && !empty.includes('matched nothing'));
    } finally { svc.engine.search = old; }
});

t('signed-in callers keep fabric rules and are never publicly cached', async () => {
    const mine = await fetch(`${svc.base}/.well-known/search?q=solstice&scopes=mine`, { headers: { authorization: `Bearer ${asAlice.token}` } });
    assert.equal(mine.status, 200);
    assert.equal(mine.headers.get('cache-control'), 'no-store');
    const mineText = await mine.text();
    assert.match(mineText, /## https:\/\/openvibe\.wiki\/w\/fixtures\/solstice-private\n/);
    assert.ok(!mineText.includes('solstice-private.md'), 'private Wiki hits keep canonical URLs, not nonexistent twins');
    const limitedMine = await fetch(`${svc.base}/.well-known/search?q=solstice&scopes=mine&limit=1`, { headers: { authorization: `Bearer ${asAlice.token}` } });
    assert.match(await limitedMine.text(), /solstice-private/, 'private mine hit is not hidden behind a public row under limit 1');
    const other = await fetch(`${svc.base}/.well-known/search?q=solstice&scopes=mine`, { headers: { authorization: `Bearer ${asBob.token}` } });
    assert.equal(other.status, 200);
    assert.ok(!(await other.text()).includes('solstice-private'), 'a restricted document is never returned to another caller');
});

t('QUERY plain text/JSON, empty/huge, bad scope, malformed JSON, bytes cap and split UTF-8', async () => {
    const q = await queryHttp(svc.base, '/.well-known/search', 'solstice');
    assert.equal(q.status, 200);
    assert.equal(q.headers['cache-control'], 'no-store');
    assert.match(q.headers.vary, /Accept/);
    assert.match(q.headers.vary, /Authorization/);
    assert.match(q.headers.vary, /Cookie/);
    assert.match(q.text, /Solstice migration guide/);
    const json = await queryHttp(svc.base, '/.well-known/search', JSON.stringify({ q: 'solstice', limit: 2, site: 'openvibe.blog' }), { headers: { 'content-type': 'application/json' } });
    assert.equal(json.status, 200);
    assert.match(json.text, /openvibe\.blog\/@fixtures\/solstice-notes\.md/);
    const utf = Buffer.from('caf\u00e9 \u65e5\u672c', 'utf8');
    const split = await queryHttp(svc.base, '/.well-known/search', null, { chunks: [utf.subarray(0, 3), utf.subarray(3, 5), utf.subarray(5)] });
    assert.equal(split.status, 200);
    assert.match(split.text, /"caf\u00e9 \u65e5\u672c"/, 'split UTF-8 decodes as one query');
    assert.equal((await queryHttp(svc.base, '/.well-known/search', '{"q":', { headers: { 'content-type': 'application/json' } })).status, 400, 'malformed JSON is refused, not searched as text');
    const bracketText = await queryHttp(svc.base, '/.well-known/search', '{solstice}');
    assert.equal(bracketText.status, 200, 'declared text/plain starting with a bracket stays plain text');
    assert.match(bracketText.text, /"\{solstice\}"/);
    assert.equal((await queryHttp(svc.base, '/.well-known/search', JSON.stringify({ q: 42 }), { headers: { 'content-type': 'application/json' } })).status, 400, 'a non-string JSON q is rejected');
    assert.equal((await queryHttp(svc.base, '/.well-known/search', JSON.stringify({ q: ['solstice'] }), { headers: { 'content-type': 'application/json' } })).status, 400);
    assert.equal((await queryHttp(svc.base, '/.well-known/search', 'x'.repeat(65537))).status, 413, 'a QUERY body over 64 KiB is refused');
    const empty = await fetch(`${svc.base}/.well-known/search?q=`);
    assert.equal(empty.status, 200);
    assert.match(await empty.text(), /No query was given/);
    const huge = await fetch(`${svc.base}/.well-known/search?q=${'x'.repeat(201)}`);
    assert.equal(huge.status, 400);
    assert.match(await huge.text(), /too long/);
    const emojiOk = await fetch(`${svc.base}/.well-known/search?q=${'\u{1F600}'.repeat(200)}`);
    assert.equal(emojiOk.status, 200, 'character count follows the contract code points, not UTF-16 units');
    const emojiHuge = await fetch(`${svc.base}/.well-known/search?q=${'\u{1F600}'.repeat(201)}`);
    assert.equal(emojiHuge.status, 400);
    const badScope = await fetch(`${svc.base}/.well-known/search?q=solstice&scopes=bogus`);
    assert.equal(badScope.status, 400);
    assert.match(badScope.headers.get('content-type'), /text\/markdown/);
});

t('declared JSON never searches URL q for an empty or invalid JSON body, and bad sites never widen scope', async () => {
    const fixtureAuth = () => ({ authorization: 'Bearer ' + userToken({ aud: ['openvibe.search'] }) });
    const path = '/.well-known/search?q=solstice&scopes=network';
    for (const contentType of ['application/json; charset=utf-8', 'application/vnd.search+json']) {
        const headers = { 'content-type': contentType, ...fixtureAuth() };
        for (const body of [' \r\n\t ', '', '{"q":', 'null', '[]', '{"q":42}']) {
            const call = await queryHttp(svc.base, path, body, { headers });
            assert.equal(call.status, 400, `${contentType} ${JSON.stringify(body)}`);
            assert.doesNotMatch(call.text, /Solstice migration guide/);
            assert.equal(call.headers['cache-control'], 'no-store');
        }
        const json = await queryHttp(svc.base, path, '{"q":"solstice","scopes":["network"],"site":"WWW.OpenVibe.Blog"}', { headers });
        assert.equal(json.status, 200);
        assert.match(json.text, /openvibe\.blog\/@fixtures\/solstice/);
        assert.doesNotMatch(json.text, /openvibe\.wiki\/w\/fixtures\/solstice/);
    }
    const bodyless = await queryHttp(svc.base, path, '', { headers: fixtureAuth() });
    assert.equal(bodyless.status, 200);
    assert.match(bodyless.text, /Solstice migration guide/);
    for (const site of ['www.', 'WWW.', 'www..openvibe.blog', '   ']) {
        const auth = fixtureAuth();
        const dest = svc.base + path + '&site=' + encodeURIComponent(site);
        for (const method of ['GET', 'HEAD']) {
            const got = await fetch(dest, { method, headers: auth });
            assert.equal(got.status, 400, `${method} ${JSON.stringify(site)}`);
            assert.equal(got.headers.get('etag'), null);
            if (method === 'HEAD') assert.equal(await got.text(), '');
        }
        const badJSON = await queryHttp(svc.base, path, JSON.stringify({ q: 'solstice', site }), { headers: { ...auth, 'content-type': 'application/json' } });
        assert.equal(badJSON.status, 400);
        assert.doesNotMatch(badJSON.text, /Solstice migration guide/);
        const badPlain = await queryHttp(svc.base, path + '&site=' + encodeURIComponent(site), 'solstice', { headers: auth });
        assert.equal(badPlain.status, 400);
    }
});

t('vertical failures keep healthy Places/Video hits and distinguish partial-empty from unavailable', async () => {
    const { request } = require('./helpers');
    const cases = {
        video: [['live', 'vod'], ['media-hub', 'video']],
        places: [['rent', 'city'], ['rent', 'listing'], ['reviews', 'entity']],
    };
    for (const [scope, matchers] of Object.entries(cases)) {
        for (const [owner, type] of matchers) {
            await svc.store.apply(doc({ owner, type, id: scope + '-' + type, canonical_url: `https://${owner}.local.example/${type}`,
                title: 'Scopefixture ' + type, body: 'scopefixture result words' }));
        }
    }
    const original = svc.engine.search;
    let broken = new Set();
    svc.engine.search = (params) => {
        if (broken.has(`${params.filters.owner}/${params.filters.type}`)) throw new Error('fixture index is unavailable');
        return original(params);
    };
    const route = (q, scopes) => svc.base + '/.well-known/search?' + new URLSearchParams({ q, scopes }).toString();
    try {
        for (const [scope, matchers] of Object.entries(cases)) {
            const token = userToken({ aud: ['openvibe.search'] });
            const get = (q, scopes) => fetch(route(q, scopes), { headers: { authorization: 'Bearer ' + token } });
            for (const matcher of matchers) {
                broken = new Set([matcher.join('/')]);
                const r = await get('scopefixture', scope);
                assert.equal(r.status, 200);
                const view = await r.text();
                assert.match(view, new RegExp(scope + ' search is incomplete'));
                for (const [owner, type] of matchers) {
                    assert.equal(view.includes(`https://${owner}.local.example/${type}`), broken.has(owner + '/' + type) === false);
                }
                const json = await request(svc.base, 'POST', '/api/v1/query', { token, body: { q: 'scopefixture', scopes: [scope] } });
                assert.equal(json.status, 200);
                assert.equal(json.body.groups[scope], matchers.length - 1);
                assert.deepEqual(json.body.route.explain.map(e => e.ok), [true, false]);
                const none = await get('unmatchedfixtures', scope);
                assert.equal(none.status, 200);
                assert.match(await none.text(), new RegExp(scope + ' search is incomplete'));
            }
            broken = new Set(matchers.map(pair => pair.join('/')));
            const unavailable = await get('scopefixture', scope);
            assert.equal(unavailable.status, 503);
            assert.equal(unavailable.headers.get('retry-after'), '30');
            assert.match(await unavailable.text(), new RegExp(scope + ' search is temporarily unavailable'));
            const mixed = await get('solstice', 'network,' + scope);
            assert.equal(mixed.status, 200);
            const view = await mixed.text();
            assert.match(view, /Solstice migration guide/);
            assert.match(view, new RegExp(scope + ' search is temporarily unavailable'));
            broken.clear();
            const healthyEmpty = await get('unmatchedfixtures', scope);
            assert.equal(healthyEmpty.status, 200);
            assert.match(await healthyEmpty.text(), /No public passages matched/);
        }
    } finally { svc.engine.search = original; }
});

t('cookie/signed/QUERY empty answers stay private; HEAD metadata carries no misleading validator and spends no paid work', async () => {
    const cookie = await fetch(`${svc.base}/.well-known/search?q=solstice&scopes=mine`, { headers: { cookie: `ov_token=${asAlice.token}` } });
    assert.equal(cookie.status, 200);
    assert.equal(cookie.headers.get('cache-control'), 'no-store', 'cookie-authenticated GET is never public');
    assert.match(cookie.headers.get('vary'), /Cookie/);
    assert.match(await cookie.text(), /solstice-private/);
    const signedEmpty = await fetch(`${svc.base}/.well-known/search?q=`, { headers: { authorization: `Bearer ${asAlice.token}` } });
    assert.equal(signedEmpty.status, 200);
    assert.equal(signedEmpty.headers.get('cache-control'), 'no-store', 'signed empty guidance is not public');
    const queryEmpty = await queryHttp(svc.base, '/.well-known/search?q=', '');
    assert.equal(queryEmpty.status, 200);
    assert.equal(queryEmpty.headers['cache-control'], 'no-store', 'QUERY guidance is not public');
    assert.equal(queryEmpty.headers.etag, undefined);
    const get = await fetch(`${svc.base}/.well-known/search?q=solstice`);
    const head = await fetch(`${svc.base}/.well-known/search?q=solstice`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    assert.equal(head.headers.get('cache-control'), get.headers.get('cache-control'));
    assert.equal(head.headers.get('etag'), null, 'HEAD omits a validator when it did not compute GET\'s representation');
    assert.ok(get.headers.get('etag'), 'GET still carries its validator');
    const conditional = await fetch(`${svc.base}/.well-known/search?q=solstice`, { headers: { 'if-none-match': get.headers.get('etag') } });
    assert.equal(conditional.status, 304, 'GET conditional requests still revalidate');
    const signedHead = await fetch(`${svc.base}/.well-known/search?q=solstice&scopes=web`, { method: 'HEAD', headers: { authorization: `Bearer ${asAlice.token}` } });
    assert.equal(signedHead.status, 200);
    assert.equal(signedHead.headers.get('cache-control'), 'no-store');
    assert.equal(signedHead.headers.get('etag'), null);
});

t('scope explanations distinguish partial mixed scopes, empty, unindexed and signed-out mine', async () => {
    const mineOut = await fetch(`${svc.base}/.well-known/search?q=solstice&scopes=mine`);
    assert.equal(mineOut.status, 200);
    const mineText = await mineOut.text();
    assert.match(mineText, /mine needs a signed-in person/);
    assert.ok(!mineText.includes('No public passages matched this query.'), 'signed-out mine is not reported as an indexed empty search');
    const mixed = await fetch(`${svc.base}/.well-known/search?q=solstice&scopes=network,images`);
    assert.equal(mixed.status, 200);
    const mixedText = await mixed.text();
    assert.match(mixedText, /Solstice migration guide/);
    assert.match(mixedText, /Scope notes: images is not indexed yet\./);
    const both = await fetch(`${svc.base}/.well-known/search?q=solstice&scopes=network,images,mine`);
    const bothText = await both.text();
    assert.match(bothText, /images is not indexed yet/);
    assert.match(bothText, /mine needs a signed-in person/);
    const empty = await fetch(`${svc.base}/.well-known/search?q=nomatchzzz&scopes=network`);
    assert.match(await empty.text(), /No public passages matched this query\./);
    const bothEmpty = await fetch(`${svc.base}/.well-known/search?q=nomatchzzz&scopes=network,web`);
    const bothEmptyText = await bothEmpty.text();
    assert.match(bothEmptyText, /No public passages matched this query\./);
    assert.ok(!/not indexed yet|needs a signed-in person/.test(bothEmptyText), 'all-scopes-searched-empty is not reported as skipped');

    const mineSignedIn = await fetch(`${svc.base}/.well-known/search?q=nomatchzzz&scopes=mine`, { headers: { authorization: `Bearer ${asAlice.token}` } });
    const mineSignedText = await mineSignedIn.text();
    assert.match(mineSignedText, /mine was searched and matched nothing/);
    assert.ok(!mineSignedText.includes('No public passages matched this query.'), 'signed-in mine empty is not public-only wording');
    assert.ok(!mineSignedText.includes('only public, published pages are searchable'));

    const mixedSignin = await fetch(`${svc.base}/.well-known/search?q=nomatchzzz&scopes=network,mine`);
    const mixedSigninText = await mixedSignin.text();
    assert.match(mixedSigninText, /network matched nothing/);
    assert.match(mixedSigninText, /mine needs a signed-in person/);
    assert.ok(!mixedSigninText.includes('No public passages matched this query.'), 'searched-empty network is distinguished from skipped mine');

    const mixedUnindexed = await fetch(`${svc.base}/.well-known/search?q=nomatchzzz&scopes=network,images`, { headers: { authorization: `Bearer ${asAlice.token}` } });
    const mixedUnindexedText = await mixedUnindexed.text();
    assert.match(mixedUnindexedText, /network matched nothing/);
    assert.match(mixedUnindexedText, /images is not indexed yet/);

    const onlyUnindexed = await fetch(`${svc.base}/.well-known/search?q=nomatchzzz&scopes=images`, { headers: { authorization: `Bearer ${asAlice.token}` } });
    assert.match(await onlyUnindexed.text(), /No results: images is not indexed yet\./);

    const mineEmptyWithResults = await fetch(`${svc.base}/.well-known/search?q=sitefilter&scopes=network,mine`, { headers: { authorization: `Bearer ${asAlice.token}` } });
    const mineResultsText = await mineEmptyWithResults.text();
    assert.match(mineResultsText, /Sitefilter/);
    assert.match(mineResultsText, /Scope notes: mine was searched and matched nothing\./);
});

t('HEAD never starts an embedding client on cold or warm paths (anonymous, bearer or cookie)', async () => {
    const vectors = {
        model: 'bge-small-en-v1.5', dim: 384,
        async available() { return true; }, async hasEmbeddings() { return true; },
        async existing() { return new Map(); }, async put() {}, async nearest() { return []; },
    };
    const embedCalls = [];
    const embeddingClient = {
        model: 'bge-small-en-v1.5',
        available: () => ({ configured: true, reason: null }),
        async embed(texts) { embedCalls.push(texts); return { ok: true, vectors: texts.map(() => Array.from({ length: 384 }, () => 0.01)), dimensions: 384, model: 'bge-small-en-v1.5', ms: 1 }; },
    };
    const hy = await boot({ vectorStore: vectors, embeddingClient });
    try {
        await hy.store.apply(doc({ id: 'hybrid-head', title: 'Hybrid head test', body: 'hybridhead words', canonical_url: 'https://openvibe.wiki/w/fixtures/hybrid-head' }));
        const cold = await fetch(`${hy.base}/.well-known/search?q=hybridhead&scopes=network`, { method: 'HEAD' });
        assert.equal(cold.status, 200);
        assert.equal(cold.headers.get('etag'), null, 'cold hybrid HEAD sends no validator for the GET representation');
        assert.equal(embedCalls.length, 0, 'cold anonymous HEAD starts no embedding');
        const bearer = await fetch(`${hy.base}/.well-known/search?q=hybridhead&scopes=network`, { method: 'HEAD', headers: { authorization: `Bearer ${asAlice.token}` } });
        assert.equal(bearer.status, 200);
        assert.equal(embedCalls.length, 0, 'cold bearer HEAD starts no embedding');
        const cookie = await fetch(`${hy.base}/.well-known/search?q=hybridhead&scopes=network`, { method: 'HEAD', headers: { cookie: `ov_token=${asAlice.token}` } });
        assert.equal(cookie.status, 200);
        assert.equal(embedCalls.length, 0, 'cold cookie HEAD starts no embedding');
        const get = await fetch(`${hy.base}/.well-known/search?q=hybridhead&scopes=network`);
        assert.equal(get.status, 200);
        assert.ok(get.headers.get('etag'), 'hybrid GET has a validator');
        const warmBefore = embedCalls.length;
        const warm = await fetch(`${hy.base}/.well-known/search?q=hybridhead&scopes=network`, { method: 'HEAD' });
        assert.equal(warm.status, 200);
        assert.equal(warm.headers.get('etag'), null, 'warm hybrid HEAD still omits the GET validator when quick differs');
        assert.equal(embedCalls.length, warmBefore, 'warm HEAD starts no additional embedding');
    } finally { await hy.stop(); }
});

t('HEAD omits its validator on a cold web fallback where GET spends and answers differently', async () => {
    const response = (status, json) => ({ ok: status >= 200 && status < 300, status, json: async () => json, text: async () => JSON.stringify(json) });
    let providerCalls = 0;
    const fetchImpl = async (url) => {
        const u = String(url);
        if (u.includes('/oauth/token')) return response(200, { access_token: 'web-head-token', token_type: 'Bearer', expires_in: 300 });
        if (u.endsWith('/v1/search')) return response(503, { code: 'search.unavailable' });
        if (u.includes('/api/v1/research')) {
            providerCalls += 1;
            return response(200, { run: { status: 'succeeded', output: {
                sources: [{ url: 'https://deep.example/webhead', title: 'Web head fallback', snippet: 'webhead fallback passage', retrieved_at: '2026-12-20T00:00:00.000Z', provenance: { provider: 'deepseek' } }],
                providers: { deepseek: { ok: true, count: 1 } }, retrieved_at: '2026-12-20T00:00:00.000Z',
            } } });
        }
        throw new Error(`unexpected fetch ${u}`);
    };
    const wh = await boot({ env: { OV_AI_INTERNAL_URL: 'http://ai.test', OV_OAUTH_CLIENT_SECRET: 'test-ai-secret' }, fetchImpl });
    try {
        const head = await fetch(`${wh.base}/.well-known/search?q=webhead&scopes=web`, { method: 'HEAD' });
        assert.equal(head.status, 200);
        assert.equal(head.headers.get('etag'), null, 'HEAD never sends a validator for a quick answer when GET may call providers');
        assert.equal(providerCalls, 0, 'HEAD dispatches no web provider work');
        const get = await fetch(`${wh.base}/.well-known/search?q=webhead&scopes=web`);
        assert.equal(get.status, 200);
        const text = await get.text();
        assert.match(text, /https:\/\/deep\.example\/webhead/);
        assert.ok(get.headers.get('etag'), 'the paid GET representation carries its validator');
        assert.equal(providerCalls, 1);
    } finally { await wh.stop(); }
});

t('a total index outage is never an empty success: JSON GET/POST 503, MCP tool error, Markdown 503; partial and empty stay 200', async () => {
    const { request } = require('./helpers');
    const token = userToken({ aud: ['openvibe.search'] });
    const mcpSearch = (args, id) => request(svc.base, 'POST', '/mcp', { token, body: { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'openvibe_search', arguments: args } } });
    const original = svc.engine.search;
    try {
        svc.engine.search = async () => { throw new Error('fixture index outage'); };
        for (const scopes of ['network', 'network,web']) {
            const get = await request(svc.base, 'GET', '/api/v1/query?' + new URLSearchParams({ q: 'solstice', scopes }), { token });
            assert.equal(get.status, 503, `GET ${scopes}: an outage is not an empty 200`);
            assert.equal(get.body.code, 'search.unavailable');
            assert.equal(get.headers.get('retry-after'), '30');
            const post = await request(svc.base, 'POST', '/api/v1/query', { token, body: { q: 'solstice', scopes: scopes.split(',') } });
            assert.equal(post.status, 503, `POST ${scopes}`);
            assert.equal(post.body.code, 'search.unavailable');
        }
        const tool = await mcpSearch({ q: 'solstice', scopes: ['network', 'web'] }, 41);
        assert.equal(tool.status, 200, tool.text);
        assert.equal(tool.body.result.isError, true, 'MCP says the tool failed, not that nothing matched');
        assert.match(tool.body.result.content[0].text, /temporarily unavailable/);
        assert.equal(tool.body.result.structuredContent, undefined);
        const md = await fetch(`${svc.base}/.well-known/search?q=solstice`, { headers: { authorization: 'Bearer ' + token } });
        assert.equal(md.status, 503);
        assert.equal(md.headers.get('retry-after'), '30');
        assert.match(await md.text(), /network search is temporarily unavailable/);

        // One failed index read with a healthy sibling: the sibling's hits, and the failed step named.
        svc.engine.search = async (params) => {
            if (params.filters.owner === 'sources') throw new Error('fixture open-index failure');
            return original(params);
        };
        const partial = await request(svc.base, 'GET', '/api/v1/query?' + new URLSearchParams({ q: 'solstice', scopes: 'network,web' }), { token });
        assert.equal(partial.status, 200);
        assert.ok(partial.body.results.some((r) => r.url === 'https://openvibe.wiki/w/fixtures/solstice'));
        assert.equal(partial.body.route.explain.find((e) => e.step === 'open_index').ok, false);
        const partialTool = await mcpSearch({ q: 'solstice', scopes: ['network', 'web'] }, 42);
        assert.equal(partialTool.body.result.isError, false);
        assert.ok(partialTool.body.result.structuredContent.results.length > 0);
    } finally { svc.engine.search = original; }

    // A healthy index that matches nothing is a genuine empty answer on every surface.
    const empty = await request(svc.base, 'GET', '/api/v1/query?q=unmatchedoutagefixture', { token });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.results, []);
    const emptyTool = await mcpSearch({ q: 'unmatchedoutagefixture' }, 43);
    assert.equal(emptyTool.body.result.isError, false);
    const emptyMd = await fetch(`${svc.base}/.well-known/search?q=unmatchedoutagefixture&scopes=network`, { headers: { authorization: 'Bearer ' + token } });
    assert.equal(emptyMd.status, 200);
    assert.match(await emptyMd.text(), /No public passages matched/);
});

t('discovery to search: agent.json and the RFC 9727 api-catalog advertise /.well-known/search, and it answers', async () => {
    const SEARCH = 'https://search.openvibe.network/.well-known/search';
    // openvibe-sdk/agent discover(): the manifest's `search` (string or { url }), else a catalog entry's `search` links.
    const endpointOf = (origin, manifest, catalog) => {
        const candidates = [];
        if (manifest && typeof manifest.search === 'string') candidates.push(manifest.search);
        if (manifest && manifest.search && typeof manifest.search === 'object') candidates.push(manifest.search.url || manifest.search.endpoint);
        for (const entry of (catalog && Array.isArray(catalog.linkset) ? catalog.linkset : [])) {
            if (entry && Array.isArray(entry.search)) for (const link of entry.search) candidates.push(link && link.href);
        }
        for (const c of candidates) { if (c) { try { return new URL(c, origin).href; } catch { /* next */ } } }
        return null;
    };
    const m = await fetch(`${svc.base}/.well-known/agent.json`, { headers: { accept: 'application/json' } });
    assert.equal(m.status, 200);
    const manifest = await m.json();
    assert.equal(manifest.search, SEARCH, 'the manifest names the search endpoint');
    assert.equal(manifest.id, 'search');
    assert.equal(manifest.mcp.url, 'https://search.openvibe.network/mcp', 'the shared manifest fields are kept');

    const c = await fetch(`${svc.base}/.well-known/api-catalog`, { headers: { accept: 'application/linkset+json, application/json;q=0.8' } });
    assert.equal(c.status, 200);
    assert.match(c.headers.get('content-type'), /^application\/linkset\+json/);
    assert.match(c.headers.get('link'), /<https:\/\/search\.openvibe\.network\/\.well-known\/api-catalog>; rel="api-catalog"/);
    const catalog = await c.json();
    assert.ok(catalog.linkset.some((e) => Array.isArray(e.item) && e.item.some((l) => l.href === SEARCH)), 'the catalog lists the endpoint');
    const head = await fetch(`${svc.base}/.well-known/api-catalog`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');

    const origin = 'https://search.openvibe.network';
    assert.equal(endpointOf(origin, manifest, null), SEARCH, 'discovery from the manifest alone');
    assert.equal(endpointOf(origin, null, catalog), SEARCH, 'discovery from the catalog alone');
    const found = new URL(endpointOf(origin, manifest, catalog));
    // Its own caller: the anonymous fabric budget is spent by the tests above.
    const r = await fetch(`${svc.base}${found.pathname}?q=solstice&scopes=network`, { headers: { authorization: 'Bearer ' + userToken({ aud: ['openvibe.search'] }) } });
    assert.equal(r.status, 200);
    assert.match(await r.text(), /Solstice migration guide/, 'the discovered endpoint answers the search');

    const llms = await (await fetch(`${svc.base}/llms.txt`)).text();
    assert.ok(llms.includes('/.well-known/search?q=') && llms.includes('/.well-known/api-catalog'), 'llms.txt names both');
});

t('cleanup', async () => { await svc.stop(); });

t.run();
