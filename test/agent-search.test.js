'use strict';
// Search for agents (plan-agent-web item 04): the Search host's cross-site GET|QUERY /.well-known/search answers
// Markdown passages with twin URLs and scores from the fabric (network,web by default), narrows with site=, keeps
// anonymous callers to public documents while signed-in callers keep their own fabric rules, handles empty/huge
// queries locally, caches anonymous GET/HEAD with ETag, keeps credentialed/QUERY answers private, and refuses malformed/oversized bodies.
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
    await svc.store.apply(doc({ id: 'solstice-wiki', title: 'Solstice migration guide', body: 'solstice public body about migration', canonical_url: 'https://openvibe.wiki/p/solstice' }));
    await svc.store.apply(doc({ id: 'solstice-blog', owner: 'blog', type: 'post', title: 'Solstice notes', body: 'solstice notes from the blog', canonical_url: 'https://openvibe.blog/p/solstice-notes' }));
    await svc.store.apply(doc({ id: 'solstice-private', visibility: 'private', acl: { subjects: [alice] }, title: 'Solstice private notes', body: 'solstice secret body', canonical_url: 'https://openvibe.wiki/p/solstice-private' }));
    await svc.store.apply(doc({ id: 'external-web', owner: 'sources', type: 'item', title: 'External page', body: 'externalunique passage', canonical_url: 'https://example.com/page' }));
    await svc.store.apply(doc({ id: 'root-query', owner: 'sources', type: 'item', title: 'Root query page', body: 'rootquery passage', canonical_url: 'https://example.com?campaign=1' }));
    await svc.store.apply(doc({ id: 'sitefilter-wiki', title: 'Sitefilter wiki top', body: 'sitefilter query words', canonical_url: 'https://openvibe.wiki/p/sitefilter' }));
    await svc.store.apply(doc({ id: 'sitefilter-blog', title: 'Blog result', body: 'sitefilter query words', canonical_url: 'https://openvibe.blog/p/sitefilter' }));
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
    assert.match(text, /## https:\/\/openvibe\.wiki\/p\/solstice\.md\n/);
    assert.match(text, /## https:\/\/openvibe\.blog\/p\/solstice-notes\.md\n/);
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
    assert.match(filteredText, /openvibe\.blog\/p\/sitefilter\.md/);
    assert.ok(!filteredText.includes('openvibe.wiki/p/sitefilter'), 'a valid site hit is not lost behind an unrelated top result');
    const rootQuery = await fetch(`${svc.base}/.well-known/search?q=rootquery&site=example.com&scopes=network`);
    assert.equal(rootQuery.status, 200);
    assert.match(await rootQuery.text(), /https:\/\/example\.com\?campaign=1/, 'site filter matches a root URL carrying a query');
});

t('site= narrows the network fabric results to that host', async () => {
    const onlyBlog = await fetch(`${svc.base}/.well-known/search?q=solstice&site=openvibe.blog`);
    assert.equal(onlyBlog.status, 200);
    const text = await onlyBlog.text();
    assert.match(text, /openvibe\.blog\/p\/solstice-notes\.md/);
    assert.ok(!text.includes('openvibe.wiki/p/solstice.md'), 'other host excluded');
});

t('signed-in callers keep fabric rules and are never publicly cached', async () => {
    const mine = await fetch(`${svc.base}/.well-known/search?q=solstice&scopes=mine`, { headers: { authorization: `Bearer ${asAlice.token}` } });
    assert.equal(mine.status, 200);
    assert.equal(mine.headers.get('cache-control'), 'no-store');
    const mineText = await mine.text();
    assert.match(mineText, /## https:\/\/openvibe\.wiki\/p\/solstice-private\n/);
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
    assert.match(json.text, /openvibe\.blog\/p\/solstice-notes\.md/);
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

t('cookie/signed/QUERY empty answers stay private; HEAD mirrors GET cache metadata without paid work', async () => {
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
    assert.equal(head.headers.get('etag'), get.headers.get('etag'), 'HEAD returns GET validator metadata');
    const signedHead = await fetch(`${svc.base}/.well-known/search?q=solstice&scopes=web`, { method: 'HEAD', headers: { authorization: `Bearer ${asAlice.token}` } });
    assert.equal(signedHead.status, 200);
    assert.equal(signedHead.headers.get('cache-control'), 'no-store');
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
        await hy.store.apply(doc({ id: 'hybrid-head', title: 'Hybrid head test', body: 'hybridhead words', canonical_url: 'https://openvibe.wiki/p/hybrid-head' }));
        const cold = await fetch(`${hy.base}/.well-known/search?q=hybridhead&scopes=network`, { method: 'HEAD' });
        assert.equal(cold.status, 200);
        assert.equal(embedCalls.length, 0, 'cold anonymous HEAD starts no embedding');
        const bearer = await fetch(`${hy.base}/.well-known/search?q=hybridhead&scopes=network`, { method: 'HEAD', headers: { authorization: `Bearer ${asAlice.token}` } });
        assert.equal(bearer.status, 200);
        assert.equal(embedCalls.length, 0, 'cold bearer HEAD starts no embedding');
        const cookie = await fetch(`${hy.base}/.well-known/search?q=hybridhead&scopes=network`, { method: 'HEAD', headers: { cookie: `ov_token=${asAlice.token}` } });
        assert.equal(cookie.status, 200);
        assert.equal(embedCalls.length, 0, 'cold cookie HEAD starts no embedding');
        const get = await fetch(`${hy.base}/.well-known/search?q=hybridhead&scopes=network`);
        assert.equal(get.status, 200);
        const warmBefore = embedCalls.length;
        const warm = await fetch(`${hy.base}/.well-known/search?q=hybridhead&scopes=network`, { method: 'HEAD' });
        assert.equal(warm.status, 200);
        assert.equal(embedCalls.length, warmBefore, 'warm HEAD starts no additional embedding');
    } finally { await hy.stop(); }
});

t('cleanup', async () => { await svc.stop(); });

t.run();
