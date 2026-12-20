'use strict';
// Search for agents (plan-agent-web item 04): the Search host's cross-site GET|QUERY /.well-known/search answers
// Markdown passages with twin URLs and scores from the fabric (network,web by default), narrows with site=, keeps
// anonymous callers to public documents while signed-in callers keep their own fabric rules, handles empty/huge
// queries locally, and caches anonymous GET with ETag.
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

const queryHttp = (base, path, body) => new Promise((resolve, reject) => {
    const u = new URL(path, base);
    const req = http.request({ host: '127.0.0.1', port: u.port, path: u.pathname + u.search, method: 'QUERY', headers: { 'content-type': 'text/plain' } }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
});

t('boot and index public, other-host and private documents', async () => {
    svc = await boot();
    await svc.store.apply(doc({ id: 'solstice-wiki', title: 'Solstice migration guide', body: 'solstice public body about migration', canonical_url: 'https://openvibe.wiki/p/solstice' }));
    await svc.store.apply(doc({ id: 'solstice-blog', owner: 'blog', type: 'post', title: 'Solstice notes', body: 'solstice notes from the blog', canonical_url: 'https://openvibe.blog/p/solstice-notes' }));
    await svc.store.apply(doc({ id: 'solstice-private', visibility: 'private', acl: { subjects: [alice] }, title: 'Solstice private notes', body: 'solstice secret body', canonical_url: 'https://openvibe.wiki/p/solstice-private' }));
});

t('anonymous GET returns Markdown passages with twin and score, public only, cached with ETag', async () => {
    const r = await fetch(`${svc.base}/.well-known/search?q=solstice`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'text/markdown; charset=utf-8');
    assert.equal(r.headers.get('cache-control'), 'public, max-age=60');
    assert.match(r.headers.get('vary'), /Accept/);
    assert.match(r.headers.get('vary'), /Authorization/);
    const text = await r.text();
    assert.match(text, /^# Search results for: "solstice"/);
    assert.match(text, /## https:\/\/openvibe\.wiki\/p\/solstice\.md \(score: \d+\.\d{2}\)/);
    assert.match(text, /## https:\/\/openvibe\.blog\/p\/solstice-notes\.md \(score: \d+\.\d{2}\)/);
    assert.match(text, /solstice public body about migration|Solstice migration guide/);
    assert.ok(!text.includes('solstice secret body') && !text.includes('solstice-private'), 'anonymous sees no private document');
    const etag = r.headers.get('etag');
    assert.match(etag, /^W\/"search-/);
    const again = await fetch(`${svc.base}/.well-known/search?q=solstice`, { headers: { 'if-none-match': etag } });
    assert.equal(again.status, 304);
    assert.equal(await again.text(), '');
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
    assert.match(await mine.text(), /solstice-private\.md/);
    const other = await fetch(`${svc.base}/.well-known/search?q=solstice&scopes=mine`, { headers: { authorization: `Bearer ${asBob.token}` } });
    assert.equal(other.status, 200);
    assert.ok(!(await other.text()).includes('solstice-private'), 'a restricted document is never returned to another caller');
});

t('QUERY plain text works; empty q is 200 guidance; huge q is 400; bad scope is refused', async () => {
    const q = await queryHttp(svc.base, '/.well-known/search', 'solstice');
    assert.equal(q.status, 200);
    assert.match(q.headers.vary, /Accept/);
    assert.match(q.headers.vary, /Authorization/);
    assert.match(q.text, /Solstice migration guide/);
    const empty = await fetch(`${svc.base}/.well-known/search?q=`);
    assert.equal(empty.status, 200);
    assert.match(await empty.text(), /No query was given/);
    const huge = await fetch(`${svc.base}/.well-known/search?q=${'x'.repeat(201)}`);
    assert.equal(huge.status, 400);
    assert.match(await huge.text(), /too long/);
    const badScope = await fetch(`${svc.base}/.well-known/search?q=solstice&scopes=bogus`);
    assert.equal(badScope.status, 400);
    assert.match(badScope.headers.get('content-type'), /text\/markdown/);
});

t('cleanup', async () => { await svc.stop(); });

t.run();
