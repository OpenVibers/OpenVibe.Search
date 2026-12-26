'use strict';
/**
 * POST /api/v1/owners/:owner/reconcile: an owner retires the documents it no longer lists, one id range at a time,
 * and a source outage (an empty or half-read list) is never a blanket removal.
 */
const assert = require('assert');
const { boot, request, serviceToken, doc, suite } = require('./helpers');

const t = suite('reconcile');
let svc;
let clock = Date.parse('2026-12-01T10:00:00Z');
const WIKI = serviceToken('wiki', ['search.document.write']);
const BLOG = serviceToken('blog', ['search.document.write']);

const put = (d, token = WIKI) => request(svc.base, 'PUT', `/api/v1/documents/${d.owner}/${d.type}/${d.id}`, { token, body: d });
const reconcile = (body, token = WIKI, owner = 'wiki') => request(svc.base, 'POST', `/api/v1/owners/${owner}/reconcile`, { token, body });
const stored = async (owner, type, id, token = WIKI) => (await request(svc.base, 'GET', `/api/v1/owners/${owner}/documents/${type}/${id}`, { token })).body.document;
const hits = async (q) => (await request(svc.base, 'GET', `/api/v1/search?q=${encodeURIComponent(q)}`)).body.results.map((r) => r.id).sort();
const iso = (ms) => new Date(ms).toISOString();

async function seed(prefix, ids, extra = {}, token = WIKI) {
    for (const id of ids) {
        const r = await put(doc({ id: `${prefix}${id}`, title: `Reconcile ${prefix}word ${id}`, ...extra }), token);
        assert.strictEqual(r.body.outcome, 'applied', JSON.stringify(r.body));
    }
}

t('boot', async () => { svc = await boot({ now: () => clock }); });

t('a service reconciles only its own documents, with a valid body', async () => {
    const r = await reconcile({ type: 'page', as_of: iso(clock), ids: ['x'] }, BLOG);
    assert.strictEqual(r.status, 403);
    assert.strictEqual(r.body.code, 'search.not_owner');
    assert.strictEqual((await reconcile({ type: 'page', as_of: iso(clock), ids: ['x'] }, null)).status, 401);
    for (const body of [
        { as_of: iso(clock), ids: [] },
        { type: 'page', ids: ['x'] },
        { type: 'page', as_of: iso(clock + 60000), ids: ['x'] },
        { type: 'page', as_of: iso(clock), ids: ['bad id'] },
        { type: 'page', as_of: iso(clock), ids: 'x' },
        { type: 'page', as_of: iso(clock), after_id: 'm', ids: ['a'] },
        { type: 'page', as_of: iso(clock), after_id: 'm', through_id: 'c', ids: [] },
        { type: 'page', as_of: iso(clock), ids: ['x'], max_retire: 0 },
    ]) {
        const r2 = await reconcile(body);
        assert.strictEqual(r2.status, 422, JSON.stringify(body));
        assert.strictEqual(r2.body.code, 'search.bad_reconcile');
    }
});

t('the unlisted documents are retired, with the removal feed, and a repeat changes nothing', async () => {
    await seed('a', ['1', '2', '3', '4', '5']);
    await seed('a', ['3'], { type: 'note' });
    const asOf = clock;
    clock += 1000;
    const r = await reconcile({ type: 'page', as_of: iso(asOf), ids: ['a1', 'a2', 'a4', 'a9'] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.retired.map((x) => x.id), ['a3', 'a5']);
    assert.deepStrictEqual(r.body.missing, ['a9'], 'a listed id Search does not have is reported, not invented');
    assert.strictEqual(r.body.kept, 3);
    assert.strictEqual((await stored('wiki', 'page', 'a3')).deleted, true);
    assert.strictEqual((await stored('wiki', 'note', 'a3')).deleted, false, 'another type is not in the range');
    assert.deepStrictEqual(await hits('aword'), ['a1', 'a2', 'a3', 'a4'], 'note a3 stays, page a3 and a5 are gone');
    const feed = (await request(svc.base, 'GET', '/api/v1/owners/wiki/removals', { token: WIKI })).body.removals;
    assert.deepStrictEqual(feed.filter((x) => x.type === 'page').map((x) => [x.id, x.reason]), [['a3', 'deleted'], ['a5', 'deleted']]);

    const again = await reconcile({ type: 'page', as_of: iso(asOf), ids: ['a1', 'a2', 'a4', 'a9'] });
    assert.strictEqual(again.status, 200);
    assert.deepStrictEqual(again.body.retired, []);
});

t('an empty list for a whole type is refused as a likely outage, and nothing goes', async () => {
    await seed('b', ['1', '2'], { owner: 'blog', canonical_url: 'https://openvibe.blog/p/b' }, BLOG);
    clock += 1000;
    const r = await reconcile({ type: 'page', as_of: iso(clock), ids: [] }, BLOG, 'blog');
    assert.strictEqual(r.status, 409);
    assert.strictEqual(r.body.code, 'search.reconcile_empty');
    assert.strictEqual((await stored('blog', 'page', 'b1', BLOG)).deleted, false);
    assert.deepStrictEqual(await hits('bword'), ['b1', 'b2']);
});

t('more than max_retire refuses the whole chunk; a dry run only reports', async () => {
    await seed('c', ['1', '2', '3', '4']);
    clock += 1000;
    const body = { type: 'page', as_of: iso(clock), after_id: 'c', through_id: 'c9', ids: ['c1'], max_retire: 2 };
    const r = await reconcile(body);
    assert.strictEqual(r.status, 409);
    assert.strictEqual(r.body.code, 'search.reconcile_too_many');
    assert.strictEqual(r.body.would_retire, 3);
    const dry = await reconcile({ ...body, dry_run: true });
    assert.strictEqual(dry.status, 200);
    assert.strictEqual(dry.body.would_retire, 3);
    assert.deepStrictEqual(dry.body.retired.map((x) => x.id), ['c2', 'c3', 'c4']);
    assert.deepStrictEqual(await hits('cword'), ['c1', 'c2', 'c3', 'c4'], 'neither call retired anything');
    assert.deepStrictEqual(await hits('aword'), ['a1', 'a2', 'a3', 'a4'], 'outside the bounds nothing was counted or touched');
});

t('a document indexed after as_of stays, even when the list misses it', async () => {
    const asOf = clock;
    clock += 1000;
    await seed('d', ['1', '2']);
    const r = await reconcile({ type: 'page', as_of: iso(asOf), after_id: 'd', through_id: 'd9', ids: [] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.retired, []);
    assert.strictEqual(r.body.newer, 2);
    assert.deepStrictEqual(await hits('dword'), ['d1', 'd2']);
    const later = await reconcile({ type: 'page', as_of: iso(clock), after_id: 'd', through_id: 'd9', ids: ['d1'] });
    assert.deepStrictEqual(later.body.retired, [{ id: 'd2', revision: 1 }]);
    const back = await put(doc({ id: 'd2', revision: 2, title: 'Reconcile dword d2' }));
    assert.strictEqual(back.body.outcome, 'applied', 'a higher revision restores a retired document');
});

t('two calls at once: a duplicate reconcile retires once, a revision sent meanwhile survives', async () => {
    await seed('e', ['1', '2', '3']);
    const asOf = clock;
    clock += 1000;
    const body = { type: 'page', as_of: iso(asOf), after_id: 'e', through_id: 'e9', ids: ['e1'] };
    const [one, two, revised] = await Promise.all([
        reconcile(body), reconcile(body),
        put(doc({ id: 'e3', revision: 2, title: 'Reconcile eword e3 again' })),
    ]);
    assert.strictEqual(one.status, 200);
    assert.strictEqual(two.status, 200);
    const ids = [...one.body.retired, ...two.body.retired].map((x) => x.id).sort();
    assert.strictEqual(ids.filter((id) => id === 'e2').length, 1, 'e2 is retired by exactly one of the two');
    assert.strictEqual(revised.body.outcome, 'applied');
    const e3 = await stored('wiki', 'page', 'e3');
    assert.strictEqual(e3.deleted, false, 'the newer revision is live, whichever ran first');
    assert.strictEqual(e3.revision, 2);
    const feed = (await request(svc.base, 'GET', '/api/v1/owners/wiki/removals', { token: WIKI })).body.removals;
    assert.strictEqual(feed.filter((x) => x.id === 'e2').length, 1);
});

t('a dry_run that is not a boolean is refused, never run for real', async () => {
    await seed('g', ['1', '2', '3']);
    clock += 1000;
    for (const dry of ['true', 'yes', 1, 0, null, {}]) {
        const r = await reconcile({ type: 'page', as_of: iso(clock), after_id: 'g', through_id: 'g9', ids: ['g1'], dry_run: dry });
        assert.strictEqual(r.status, 422, `dry_run ${JSON.stringify(dry)}: ${JSON.stringify(r.body)}`);
        assert.strictEqual(r.body.code, 'search.bad_reconcile');
    }
    assert.deepStrictEqual(await hits('gword'), ['g1', 'g2', 'g3'], 'no call retired anything');
    const real = await reconcile({ type: 'page', as_of: iso(clock), after_id: 'g', through_id: 'g9', ids: ['g1'], dry_run: false });
    assert.deepStrictEqual(real.body.retired.map((x) => x.id), ['g2', 'g3'], 'dry_run false is a real run');
});

t('a store failure is a 500, never an empty success', async () => {
    const real = svc.store.reconcileRange;
    svc.store.reconcileRange = async () => { throw new Error('database down'); };
    try {
        const r = await reconcile({ type: 'page', as_of: iso(clock), after_id: 'e', through_id: 'e9', ids: ['e1'] });
        assert.strictEqual(r.status, 500);
    } finally { svc.store.reconcileRange = real; }
});

t('stop', async () => { await svc.stop(); });

t.run();
