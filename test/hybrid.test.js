'use strict';
/**
 * Semantic ranking (SF-2): the pgvector migration's no-op on PGlite, reciprocal rank fusion (k = 60), the
 * embedding job's batching/skip/backoff rules, and the query's hybrid/fallback answers. PGlite has no
 * `vector` type, so the vector store is a fake with the same interface as createPgVectorStore.
 */
const assert = require('assert');
const { boot, request, doc, suite } = require('./helpers');
const { testDb } = require('./db');
const { fuseRrf } = require('../server/fabric/rrf');
const { embeddingText } = require('../server/fabric/embedder');
const { createQueryEmbeddingCache } = require('../server/fabric/embed');
const { identity } = require('../server/fabric/vector-store');

const t = suite('hybrid');

class FakeVectors {
    constructor({ available = true, has = true, model = 'bge-small-en-v1.5', dim = 384 } = {}) {
        this._available = available;
        this._has = has;
        this.model = model;
        this.dim = dim;
        this.embedded = new Map();
        this.puts = [];
        this.hits = [];
    }
    async available() { return this._available; }
    async hasEmbeddings() { return this._has; }
    async existing() { return new Map(this.embedded); }
    async put(row) {
        this.puts.push(row);
        this.embedded.set(identity(row.owner, row.type, row.key), { model: this.model, dim: this.dim, content_hash: row.contentHash });
    }
    async nearest({ limit = 100 }) { return this.hits.slice(0, limit); }
}

function fakeEmbeddings({ fail = false, dim = 384 } = {}) {
    const client = {
        calls: [],
        fail,
        model: 'bge-small-en-v1.5',
        available: () => ({ configured: true, reason: null }),
        async embed(texts) {
            client.calls.push(texts);
            if (client.fail) return { ok: false, error: 'AI down', ms: 1 };
            return {
                ok: true,
                vectors: texts.map((_text, i) => Array.from({ length: dim }, (_, j) => ((i + j) % 17) / 17 + 0.01)),
                dimensions: dim,
                model: client.model,
                ms: 1,
            };
        },
    };
    return client;
}

async function ridMap(db) {
    const rows = await db.prepare('SELECT rid, id FROM documents').all();
    return Object.fromEntries(rows.map((r) => [r.id, Number(r.rid)]));
}

t('the embeddings migration succeeds on PGlite and creates nothing', async () => {
    const tdb = await testDb();
    try {
        const ext = await tdb.db.prepare("SELECT 1 AS ok FROM pg_extension WHERE extname = 'vector'").get();
        assert.ok(!ext, 'PGlite has no vector extension');
        const table = await tdb.db.prepare("SELECT to_regclass('search_embeddings') AS name").get();
        assert.strictEqual(table && table.name, null, 'no table without the extension');
    } finally {
        await tdb.close();
    }
});

t('RRF k=60: a document near the top of both lists wins, ties break by keyword rank', () => {
    const fused = fuseRrf(
        [{ rid: 1 }, { rid: 2 }, { rid: 3 }, { rid: 4 }],
        [{ rid: 3 }, { rid: 4 }, { rid: 1 }, { rid: 5 }],
    );
    assert.deepStrictEqual(fused.map((h) => h.rid), [1, 3, 4, 2, 5]);
    assert.deepStrictEqual(fused.find((h) => h.rid === 1).ranks, { keyword: 1, vector: 3 });
    assert.deepStrictEqual(fused.find((h) => h.rid === 2).ranks, { keyword: 2, vector: null });
    assert.deepStrictEqual(fused.find((h) => h.rid === 5).ranks, { keyword: null, vector: 4 });
    assert.ok(fused[0].score > fused[2].score, 'the shared head beats a document in only one list');
});

t('the query embedding cache normalizes text, keeps 10 minutes and evicts the LRU past 500', async () => {
    const clock = { t: 1000 };
    let calls = 0;
    const client = {
        async embed(texts) {
            calls++;
            return { ok: true, vectors: texts.map(() => Array.from({ length: 384 }, () => calls)), dimensions: 384, model: 'bge-small-en-v1.5' };
        },
    };
    const cache = createQueryEmbeddingCache({ client, now: () => clock.t, ttlMs: 100, max: 2 });
    const first = await cache.get('Hello   World');
    const second = await cache.get('hello world');
    assert.strictEqual(calls, 1, 'the normalized text is one cache entry');
    assert.strictEqual(second.cached, true);
    assert.deepStrictEqual(first.vector, second.vector);
    clock.t += 101;
    await cache.get('hello world');
    assert.strictEqual(calls, 2, 'an expired entry is embedded again');
    await cache.get('third text');
    assert.strictEqual(cache.size(), 2, 'the LRU bound holds');
});

t('the embedder batches 32, skips unchanged and non-public documents, and re-embeds changed ones', async () => {
    const vectors = new FakeVectors();
    const embeddings = fakeEmbeddings();
    const svc = await boot({ env: { SEARCH_EMBED: '1', SEARCH_EMBED_PER_MIN: '120' }, vectorStore: vectors, embeddingClient: embeddings });
    try {
        for (let i = 0; i < 40; i++) await svc.store.apply(doc({ id: `pub-${i}`, title: `Public ${i}`, summary: `Summary ${i}`, body: `Body ${i}` }));
        await svc.store.apply(doc({ id: 'private', visibility: 'private', acl: { subjects: ['usr_test'] }, title: 'Private', body: 'secret' }));
        await svc.store.apply(doc({ id: 'draft', visibility: 'draft', title: 'Draft', body: 'draft' }));
        await svc.store.apply(doc({ id: 'unpublished', publication_state: 'draft', title: 'Unpublished', body: 'unpublished' }));

        const first = await svc.embedder.tick();
        assert.strictEqual(first.embedded, 40);
        assert.deepStrictEqual(embeddings.calls.map((b) => b.length), [32, 8], 'batches of at most 32');
        assert.strictEqual(vectors.puts.length, 40);
        assert.ok(vectors.puts.every((p) => !['private', 'draft', 'unpublished'].includes(p.key)), 'never a non-public document');
        assert.strictEqual(embeddingText(doc({ title: 't', summary: 's', body: 'x'.repeat(3000) })).length, 2000);

        embeddings.calls = [];
        const second = await svc.embedder.tick();
        assert.strictEqual(second.embedded, 0, 'unchanged documents are skipped');
        assert.strictEqual(embeddings.calls.length, 0, 'and cost no AI call');

        await svc.store.apply(doc({ id: 'pub-0', revision: 2, title: 'Changed 0', summary: 'Summary 0', body: 'Body 0' }));
        const third = await svc.embedder.tick();
        assert.strictEqual(third.embedded, 1, 'the changed content hash is re-embedded');
        assert.strictEqual(embeddings.calls.length, 1);
        assert.strictEqual(embeddings.calls[0].length, 1);
    } finally {
        await svc.stop();
    }
});

t('the embedder respects SEARCH_EMBED_PER_MIN per rolling minute', async () => {
    const clock = { t: 1800000000000 };
    const vectors = new FakeVectors();
    const embeddings = fakeEmbeddings();
    const svc = await boot({ env: { SEARCH_EMBED_PER_MIN: '33' }, now: () => clock.t, vectorStore: vectors, embeddingClient: embeddings });
    try {
        for (let i = 0; i < 40; i++) await svc.store.apply(doc({ id: `rate-${i}`, title: `Rate ${i}` }));
        const first = await svc.embedder.tick();
        assert.strictEqual(first.embedded, 33, 'at most 33 documents in the first minute');
        assert.strictEqual(first.pending, 7);
        assert.deepStrictEqual(embeddings.calls.map((b) => b.length), [32, 1]);

        const second = await svc.embedder.tick();
        assert.strictEqual(second.embedded, 0, 'the minute budget is spent');
        assert.strictEqual(second.pending, 7);
        assert.strictEqual(embeddings.calls.length, 2);

        clock.t += 60000;
        const third = await svc.embedder.tick();
        assert.strictEqual(third.embedded, 7, 'the next rolling minute continues');
        assert.strictEqual(third.pending, 0);
    } finally {
        await svc.stop();
    }
});

t('the embedder backs off after a failed AI call and retries after the delay', async () => {
    const clock = { t: 1790000000000 };
    const vectors = new FakeVectors();
    const embeddings = fakeEmbeddings({ fail: true });
    const svc = await boot({ env: { SEARCH_EMBED_PER_MIN: '10' }, now: () => clock.t, vectorStore: vectors, embeddingClient: embeddings });
    try {
        await svc.store.apply(doc({ id: 'retry-me', title: 'Retry me' }));
        const first = await svc.embedder.tick();
        assert.strictEqual(first.failed, 1);
        assert.strictEqual(vectors.puts.length, 0, 'a failed call stores nothing');
        assert.strictEqual(embeddings.calls.length, 1);

        const during = await svc.embedder.tick();
        assert.strictEqual(during.backoff, true, 'the second tick is inside the backoff window');
        assert.strictEqual(embeddings.calls.length, 1, 'no AI call during backoff');

        clock.t += 2500;
        embeddings.fail = false;
        const after = await svc.embedder.tick();
        assert.strictEqual(after.embedded, 1, 'the document is embedded after the backoff');
        assert.strictEqual(vectors.puts.length, 1);
    } finally {
        await svc.stop();
    }
});

t('query falls back to keyword with no_vectors, short_query and ai_unavailable', async () => {
    const noVectors = await boot({ embeddingClient: fakeEmbeddings() });
    try {
        await noVectors.store.apply(doc({ id: 'plain', title: 'Hello plain' }));
        const r = await request(noVectors.base, 'GET', '/api/v1/search?q=hello');
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.body.explain, { ranking: 'keyword', reason: 'no_vectors' });
        assert.deepStrictEqual(r.body.results.map((x) => x.id), ['plain']);
    } finally {
        await noVectors.stop();
    }

    const shortVectors = new FakeVectors();
    const shortEmbeddings = fakeEmbeddings();
    const short = await boot({ vectorStore: shortVectors, embeddingClient: shortEmbeddings });
    try {
        await short.store.apply(doc({ id: 'a-doc', title: 'A' }));
        const r = await request(short.base, 'GET', '/api/v1/search?q=a');
        assert.deepStrictEqual(r.body.explain, { ranking: 'keyword', reason: 'short_query' });
        assert.strictEqual(shortEmbeddings.calls.length, 0, 'a one-character query is never embedded');
    } finally {
        await short.stop();
    }

    const aiDownVectors = new FakeVectors();
    const aiDown = await boot({ vectorStore: aiDownVectors, embeddingClient: fakeEmbeddings({ fail: true }) });
    try {
        await aiDown.store.apply(doc({ id: 'hello-doc', title: 'Hello there' }));
        const r = await request(aiDown.base, 'GET', '/api/v1/search?q=hello');
        assert.deepStrictEqual(r.body.explain, { ranking: 'keyword', reason: 'ai_unavailable' });
        assert.deepStrictEqual(r.body.results.map((x) => x.id), ['hello-doc']);
        assert.deepStrictEqual(r.body.results[0].ranks, { keyword: 1, vector: null });
    } finally {
        await aiDown.stop();
    }
});

t('a stuck semantic call answers from the keyword index within one second', async () => {
    const vectors = new FakeVectors();
    const embeddings = { ...fakeEmbeddings(), embed: () => new Promise(() => {}) };
    const svc = await boot({ vectorStore: vectors, embeddingClient: embeddings });
    try {
        await svc.store.apply(doc({ id: 'quick', title: 'Search speed' }));
        const start = Date.now();
        const r = await request(svc.base, 'GET', '/api/v1/search?q=search%20speed');
        assert.strictEqual(r.status, 200, r.text);
        assert.ok(Date.now() - start < 1500, 'semantic work has a deadline');
        assert.deepStrictEqual(r.body.results.map((x) => x.id), ['quick']);
        assert.deepStrictEqual(r.body.explain, { ranking: 'keyword', reason: 'ai_unavailable' });
    } finally { await svc.stop(); }
});

t('hybrid: keyword and vector top-100 are fused, ranks are per hit, and a hidden vector hit is dropped', async () => {
    const vectors = new FakeVectors();
    const embeddings = fakeEmbeddings();
    const svc = await boot({ vectorStore: vectors, embeddingClient: embeddings });
    try {
        await svc.store.apply(doc({ id: 'both', title: 'Alpha both', body: 'alpha shared' }));
        await svc.store.apply(doc({ id: 'keyword-only', title: 'Alpha keyword', body: 'alpha only' }));
        await svc.store.apply(doc({ id: 'vector-only', title: 'Gamma vector', body: 'gamma only' }));
        await svc.store.apply(doc({ id: 'private-hit', visibility: 'private', acl: { subjects: ['usr_test'] }, title: 'Alpha secret', body: 'alpha secret' }));
        const rid = await ridMap(svc.db);
        vectors.hits = [
            { rid: rid.both, distance: 0.1 },
            { rid: rid['private-hit'], distance: 0.2 },   // even a stale/incorrect vector hit must not leak
            { rid: rid['vector-only'], distance: 0.3 },
        ];

        const r = await request(svc.base, 'GET', '/api/v1/search?q=alpha&limit=10');
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.body.explain, { ranking: 'hybrid' });
        assert.deepStrictEqual(r.body.results.map((x) => x.id), ['both', 'keyword-only', 'vector-only']);
        assert.deepStrictEqual(r.body.results.find((x) => x.id === 'both').ranks, { keyword: 1, vector: 1 });
        assert.deepStrictEqual(r.body.results.find((x) => x.id === 'keyword-only').ranks, { keyword: 2, vector: null });
        assert.deepStrictEqual(r.body.results.find((x) => x.id === 'vector-only').ranks, { keyword: null, vector: 3 });
        assert.ok(!JSON.stringify(r.body).includes('private-hit'), 'visibility still decides, not the vector list');

        // Paging walks the fused list without duplicates.
        const p1 = await request(svc.base, 'GET', '/api/v1/search?q=alpha&limit=2');
        const p2 = await request(svc.base, 'GET', `/api/v1/search?q=alpha&limit=2&cursor=${encodeURIComponent(p1.body.next_cursor)}`);
        assert.deepStrictEqual([...p1.body.results, ...p2.body.results].map((x) => x.id), ['both', 'keyword-only', 'vector-only']);
        assert.strictEqual(p2.body.next_cursor, null);
    } finally {
        await svc.stop();
    }
});

t('hybrid: a vector hit farther than the floor is dropped, so an unrelated query answers nothing (10-30)', async () => {
    const vectors = new FakeVectors();
    const embeddings = fakeEmbeddings();
    const svc = await boot({ vectorStore: vectors, embeddingClient: embeddings });
    try {
        await svc.store.apply(doc({ id: 'pitch', title: 'Pitch Changer', body: 'shift the pitch of audio' }));
        await svc.store.apply(doc({ id: 'merge', title: 'Merge PDF', body: 'join pdf files' }));
        const rid = await ridMap(svc.db);
        // What production measured for "mechanical keyboard": the nearest document is an audio tool at 0.392.
        vectors.hits = [{ rid: rid.pitch, distance: 0.392 }, { rid: rid.merge, distance: 0.55 }];
        let r = await request(svc.base, 'GET', '/api/v1/search?q=mechanical%20keyboard&limit=10');
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.body.results, [], 'nothing near and no keyword hit: no results');
        // A near vector hit still counts.
        vectors.hits = [{ rid: rid.merge, distance: 0.153 }];
        r = await request(svc.base, 'GET', '/api/v1/search?q=combine%20documents&limit=10');
        assert.deepStrictEqual(r.body.results.map((x) => x.id), ['merge']);
    } finally {
        await svc.stop();
    }
});

t('deals: a title or category match outranks a description-only match (11-01)', async () => {
    const vectors = new FakeVectors();
    const embeddings = fakeEmbeddings();
    const svc = await boot({ vectorStore: vectors, embeddingClient: embeddings });
    try {
        // The two offers production ranked wrong for "mechanical keyboard": the real product (title and category)
        // and Bit Blaster XL, a game whose description says "Keyboard + Gamepad Support".
        await svc.store.apply(doc({
            owner: 'deals', type: 'offer', id: 'k2', title: 'Keychron K2 Mechanical Keyboard',
            summary: 'A compact mechanical keyboard.', body: 'Keychron K2 Mechanical Keyboard\nA compact mechanical keyboard.',
            facets: { category: 'Keyboards' }, canonical_url: 'https://openvibe.deals/d/k2',
        }));
        await svc.store.apply(doc({
            owner: 'deals', type: 'offer', id: 'bit-blaster', title: 'Bit Blaster XL',
            summary: 'Mechanical keyboard support and a gamepad. An arcade shoot \'em up.',
            body: 'Bit Blaster XL\nMechanical keyboard support and a gamepad.',
            facets: { category: 'Games' }, canonical_url: 'https://openvibe.deals/d/bit-blaster',
        }));
        const rid = await ridMap(svc.db);
        // The vector side admitted the game under the 0.30 floor (config.query.vectorMaxDistance) and ranked it
        // first; the keyword side also matched "mechanical keyboard" in its description. Without the deals
        // order, RRF puts the game above the one result whose title and category are the product asked for.
        vectors.hits = [{ rid: rid['bit-blaster'], distance: 0.12 }];

        const r = await request(svc.base, 'GET', '/api/v1/search?q=mechanical%20keyboard&owner=deals&limit=10');
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.body.explain, { ranking: 'hybrid' });
        assert.deepStrictEqual(r.body.results.map((x) => x.id), ['k2', 'bit-blaster'], 'the keyboard is the deal, the game is not');
        assert.deepStrictEqual(r.body.results.find((x) => x.id === 'k2').ranks, { keyword: 1, vector: null });
        assert.deepStrictEqual(r.body.results.find((x) => x.id === 'bit-blaster').ranks, { keyword: 2, vector: 1 });

        // The title tier is not deals-only: across owners, the keyboard's title match now outranks the
        // game's summary-only match too (the deals category rule still covers a category-only match).
        const all = await request(svc.base, 'GET', '/api/v1/search?q=mechanical%20keyboard&limit=10');
        assert.deepStrictEqual(all.body.results.map((x) => x.id), ['k2', 'bit-blaster'], 'title match first outside deals too');
    } finally {
        await svc.stop();
    }
});

t('ranking: a site query and title tier survive RRF, and a page keeps one title per owner', async () => {
    const vectors = new FakeVectors();
    const embeddings = fakeEmbeddings();
    const svc = await boot({ vectorStore: vectors, embeddingClient: embeddings });
    try {
        await svc.store.apply(doc({ owner: 'help', type: 'article', id: 'live-help', title: 'Is OpenVibe Live on by default?', summary: 'Yes. Every channel streams with OpenVibe.Live on by default.', canonical_url: 'https://openvibe.help/a/openre.stream/is-openvibe-live-on-by-default' }));
        await svc.store.apply(doc({ owner: 'community', type: 'thread', id: 'live-thread', title: 'OpenVibe live thread', summary: 'A discussion about going live.', canonical_url: 'https://openvibe.community/s/roadmap/t/live-thread' }));
        await svc.store.apply(doc({ owner: 'live', type: 'vod', id: 'vod-a', title: 'Omar', summary: 'Recorded live stream by omar on OpenVibe.Live.', canonical_url: 'https://openvibe.video/v/1' }));
        await svc.store.apply(doc({ owner: 'live', type: 'vod', id: 'vod-b', title: 'Omar', summary: 'Recorded live stream by omar on OpenVibe.Live.', canonical_url: 'https://openvibe.video/v/2' }));
        const rid = await ridMap(svc.db);
        // The vector side likes the thin VODs and the thread; the site record has no vector hit at all.
        vectors.hits = [
            { rid: rid['vod-a'], distance: 0.1 },
            { rid: rid['vod-b'], distance: 0.11 },
            { rid: rid['live-thread'], distance: 0.12 },
        ];

        const r = await request(svc.base, 'GET', '/api/v1/search?q=openvibe%20live&limit=10');
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.body.explain, { ranking: 'hybrid' });
        assert.deepStrictEqual(r.body.results.map((x) => x.id), ['live-help', 'live-thread', 'vod-a'], 'site first, title before summary, one Omar');
        assert.strictEqual(r.body.results.filter((x) => x.title === 'Omar').length, 1);
    } finally {
        await svc.stop();
    }
});

// One fused list can have 200 candidates; neither ordering pass should fetch them one at a time.
t('hybrid Deals loads one batch per pass, handles missing rows and rechecks visibility on the next request', async () => {
    const vectors = new FakeVectors();
    const svc = await boot({ vectorStore: vectors, embeddingClient: fakeEmbeddings() });
    const query = svc.db.query;
    try {
        const item = (id, title) => doc({ owner: 'deals', type: 'offer', id, title, canonical_url: 'https://openvibe.deals/d/' + id });
        const game = item('game', 'Game');
        const board = { ...item('board', 'Foldable'), facets: { category: 'Keyboards' } };
        await svc.store.apply({ ...game, body: 'Keyboard controls' });
        await svc.store.apply(board);
        const rid = await ridMap(svc.db);
        vectors.hits = [{ rid: rid.game, distance: 0.1 }, { rid: rid.board + 100, distance: 0.12 }, { rid: rid.board, distance: 0.15 }];

        let reads = 0;
        svc.db.query = (sql, params) => {
            if (typeof sql === 'string' && /FROM documents WHERE rid\b/i.test(sql)) reads++;
            return query(sql, params);
        };
        const url = '/api/v1/search?q=keyboard&owner=deals&limit=10';
        const first = await request(svc.base, 'GET', url);
        assert.strictEqual(first.status, 200, first.text);
        assert.deepStrictEqual(first.body.results.map((x) => x.id), ['board', 'game']);
        assert.deepStrictEqual(first.body.results[0].ranks, { keyword: null, vector: 3 });
        assert.strictEqual(reads, 1, 'one candidate read for both ordering passes');

        await svc.store.apply({ ...board, revision: 2, visibility: 'private', acl: { subjects: ['usr_test'] } });
        reads = 0;
        const second = await request(svc.base, 'GET', url);
        assert.strictEqual(second.status, 200, second.text);
        assert.deepStrictEqual(second.body.results.map((x) => x.id), ['game'], 'a stale vector is not a visibility grant');
        assert.strictEqual(reads, 1, 'no cross-request row cache');

        vectors.hits = [];
        reads = 0;
        const empty = await request(svc.base, 'GET', '/api/v1/search?q=nothingmatches');
        assert.strictEqual(empty.status, 200, empty.text);
        assert.deepStrictEqual(empty.body.results, []);
        assert.strictEqual(reads, 0, 'an empty candidate list needs no document read');
    } finally {
        svc.db.query = query;
        await svc.stop();
    }
});

// A hybrid answer must not end at the keyword side's top 100: the 101st match is still a match.
t('hybrid: paging continues past the 100 keyword candidates, without repeating a vector hit', async () => {
    const vectors = new FakeVectors();
    const svc = await boot({ vectorStore: vectors, embeddingClient: fakeEmbeddings() });
    try {
        for (let i = 0; i < 103; i++) await svc.store.apply(doc({ id: `kite-${String(i).padStart(3, '0')}`, title: `Kite ${i}`, body: 'kite' }));
        const rid = await ridMap(svc.db);
        // The vector side likes a match that is past the keyword top 100: it is shown once, in the fused head.
        const ids = Object.keys(rid).sort((a, b) => rid[a] - rid[b]);
        vectors.hits = [{ rid: rid[ids[102]], distance: 0.1 }];

        const seen = [];
        let cursor = null;
        let pages = 0;
        do {
            const r = await request(svc.base, 'GET', `/api/v1/search?q=kite&limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.body.explain, { ranking: 'hybrid' });
            seen.push(...r.body.results);
            cursor = r.body.next_cursor;
            assert.ok(++pages < 10, 'paging ends');
        } while (cursor);
        const found = seen.map((x) => x.id);
        assert.strictEqual(new Set(found).size, found.length, 'no match is shown twice');
        assert.strictEqual(found.length, 103, 'every match is reachable, not only the fused top 100');
        const tail = seen.filter((x) => x.ranks.keyword > 100);
        assert.ok(tail.length >= 1 && tail.every((x) => x.ranks.vector === null), 'the tail carries its keyword positions');
        assert.strictEqual(seen.find((x) => x.id === ids[102]).ranks.vector, 1);
    } finally {
        await svc.stop();
    }
});

/** Every page of a query, following next_cursor; `before(n)` runs before page n (1-based). */
async function walk(base, query, { before = async () => {}, max = 20 } = {}) {
    const pages = [];
    let cursor = null;
    do {
        await before(pages.length + 1);
        const r = await request(base, 'GET', `/api/v1/search?${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        assert.strictEqual(r.status, 200, `page ${pages.length + 1}: ${r.text}`);
        pages.push(r.body);
        cursor = r.body.next_cursor;
        assert.ok(pages.length < max, 'paging ends');
    } while (cursor);
    return pages;
}

/** The keyword order of a query (the vector side off), as document ids. */
async function keywordOrder(svc, vectors, query) {
    const was = vectors._available;
    vectors._available = false;
    try {
        return (await walk(svc.base, `${query}&limit=50`)).flatMap((p) => p.results.map((x) => x.id));
    } finally {
        vectors._available = was;
    }
}

const kites = async (svc, n) => {
    for (let i = 0; i < n; i++) await svc.store.apply(doc({ id: `kite-${String(i).padStart(3, '0')}`, title: `Kite ${i}`, body: 'kite' }));
};

// The review of #511: a hybrid answer's later pages read the vector side again, so a vector list that changed between
// two pages replayed or lost results, and the fused list's cursor was refused once the vectors failed.
t('hybrid: later pages keep the first page\'s vector list when the vector side changes', async () => {
    const vectors = new FakeVectors();
    const svc = await boot({ vectorStore: vectors, embeddingClient: fakeEmbeddings() });
    try {
        await kites(svc, 125);
        const order = await keywordOrder(svc, vectors, 'q=kite');
        assert.strictEqual(order.length, 125);
        const rid = await ridMap(svc.db);
        // The vector side lifts the 101st to 120th keyword matches into the fused list.
        const lifted = order.slice(100, 120).map((id, i) => ({ rid: rid[id], distance: 0.1 + i / 1000 }));
        const other = order.slice(110, 125).reverse().map((id, i) => ({ rid: rid[id], distance: 0.1 + i / 1000 }));
        vectors.hits = lifted;
        // From the third page on, the vector side answers another list (new embeddings were written meanwhile).
        const pages = await walk(svc.base, 'q=kite&limit=20', { before: async (n) => { if (n === 3) vectors.hits = other; } });
        const found = pages.flatMap((p) => p.results.map((x) => x.id));
        assert.strictEqual(new Set(found).size, found.length, 'no result is shown twice');
        assert.deepStrictEqual([...found].sort(), [...order].sort(), 'every match is reachable');
        assert.ok(pages.every((p) => p.explain.ranking === 'hybrid'));
        // The lifted matches are shown once, in the fused list, with their vector ranks from the first page.
        for (const [i, id] of order.slice(100, 120).entries()) {
            assert.strictEqual(pages.flatMap((p) => p.results).find((x) => x.id === id).ranks.vector, i + 1, id);
        }
        // The tail carries keyword positions past the 100th.
        const tail = pages.flatMap((p) => p.results).filter((x) => x.ranks.keyword > 100);
        assert.deepStrictEqual(tail.map((x) => x.id), order.slice(120), 'the tail is the rest, in keyword order');
        assert.deepStrictEqual(tail.map((x) => x.ranks.keyword), [121, 122, 123, 124, 125]);
        assert.ok(pages.every((p) => !p.next_cursor || p.next_cursor.length <= 512), 'a cursor fits search.query@1');
    } finally {
        await svc.stop();
    }
});

t('hybrid: a cursor stays valid while the vector side fails and comes back, and a keyword answer stays keyword', async () => {
    const vectors = new FakeVectors();
    const svc = await boot({ vectorStore: vectors, embeddingClient: fakeEmbeddings() });
    try {
        await kites(svc, 125);
        const order = await keywordOrder(svc, vectors, 'q=kite');
        const rid = await ridMap(svc.db);
        vectors.hits = order.slice(100, 120).map((id, i) => ({ rid: rid[id], distance: 0.1 + i / 1000 }));
        // Every even page finds the vector store down; the odd ones find it back: fused pages and tail pages both.
        const pages = await walk(svc.base, 'q=kite&limit=20', { before: async (n) => { vectors._available = n % 2 === 1; } });
        const found = pages.flatMap((p) => p.results.map((x) => x.id));
        assert.ok(pages.length >= 7, 'the answer reaches its tail');
        assert.strictEqual(new Set(found).size, found.length, 'no result is shown twice');
        assert.deepStrictEqual([...found].sort(), [...order].sort(), 'every match is reachable');
        assert.ok(pages.every((p) => p.explain.ranking === 'hybrid'), 'the answer stays the one it started as');

        // A keyword answer (the vectors were down for its first page) keeps going as keyword when they are back.
        const keyword = await walk(svc.base, 'q=kite&limit=50', { before: async (n) => { vectors._available = n > 1; } });
        assert.deepStrictEqual(keyword.map((p) => p.explain), Array(3).fill({ ranking: 'keyword', reason: 'no_vectors' }));
        assert.deepStrictEqual(keyword.flatMap((p) => p.results.map((x) => x.id)), order);
    } finally {
        await svc.stop();
    }
});

t('hybrid: a bound vector list never shows a document that has left the public listed set, nor one a cursor names', async () => {
    const vectors = new FakeVectors();
    const svc = await boot({ vectorStore: vectors, embeddingClient: fakeEmbeddings() });
    try {
        await kites(svc, 3);
        await svc.store.apply(doc({ id: 'near', title: 'Near thing', body: 'unrelated words' }));
        const rid = await ridMap(svc.db);
        vectors.hits = [{ rid: rid.near, distance: 0.1 }];
        const p1 = await request(svc.base, 'GET', '/api/v1/search?q=kite&limit=2');
        assert.deepStrictEqual(p1.body.explain, { ranking: 'hybrid' });
        // Unpublished between the pages: the bound list keeps its place, the page does not show it.
        await svc.store.apply(doc({ id: 'near', revision: 2, title: 'Near thing', body: 'unrelated words', indexability: { decision: 'noindex', reasons: ['owner_decision'] } }));
        const p2 = await request(svc.base, 'GET', `/api/v1/search?q=kite&limit=10&cursor=${encodeURIComponent(p1.body.next_cursor)}`);
        assert.strictEqual(p2.status, 200, p2.text);
        assert.ok(!p2.body.results.some((x) => x.id === 'near'), 'not public listed any more');
        assert.strictEqual(p2.body.results.length + p1.body.results.length, 3);

        // The stored list is kept a day (server/fabric/bindings.js); after that a cursor goes on only while the vector
        // side still answers the very same list.
        const stored = await svc.db.prepare('SELECT token FROM hybrid_bindings').all();
        assert.strictEqual(stored.length, 1, 'the first page bound its vector list');
        await svc.db.prepare('DELETE FROM hybrid_bindings').run();
        const again = await request(svc.base, 'GET', `/api/v1/search?q=kite&limit=10&cursor=${encodeURIComponent(p1.body.next_cursor)}`);
        assert.strictEqual(again.status, 200, again.text);
        vectors.hits = [];
        const changed = await request(svc.base, 'GET', `/api/v1/search?q=kite&limit=10&cursor=${encodeURIComponent(p1.body.next_cursor)}`);
        assert.strictEqual(changed.status, 400, 'a list that is gone and changed cannot be replayed');
        vectors.hits = [{ rid: rid.near, distance: 0.1 }];

        // A cursor whose token names no stored list for this query is refused, never read as a list of its own.
        const c = JSON.parse(Buffer.from(p1.body.next_cursor, 'base64url').toString('utf8'));
        const forged = Buffer.from(JSON.stringify({ ...c, b: 'A'.repeat(22) })).toString('base64url');
        const r = await request(svc.base, 'GET', `/api/v1/search?q=kite&limit=10&cursor=${forged}`);
        assert.strictEqual(r.status, 400, r.text);
        assert.strictEqual(r.body.code, 'search.bad_cursor');
    } finally {
        await svc.stop();
    }
});

t('hybrid: one result identity is shown once across the fused pages and the keyword tail', async () => {
    const vectors = new FakeVectors();
    const svc = await boot({ vectorStore: vectors, embeddingClient: fakeEmbeddings() });
    try {
        for (let i = 0; i < 105; i++) await svc.store.apply(doc({ id: `note-${String(i).padStart(3, '0')}`, title: `Note ${i}`, body: 'kite' }));
        const order = await keywordOrder(svc, vectors, 'q=kite');
        const titleOf = Object.fromEntries((await svc.db.prepare('SELECT id, title FROM documents').all()).map((r) => [r.id, r.title]));
        // Two documents the vector side likes that do not hold the word, each titled like a keyword match by the same
        // owner (ranking.js dedupeKey): one like an early keyword match, one like a match past the 100th.
        await svc.store.apply(doc({ id: 'twin-early', title: titleOf[order[3]], body: 'nothing here' }));
        await svc.store.apply(doc({ id: 'twin-tail', title: titleOf[order[102]], body: 'nothing here' }));
        const rid = await ridMap(svc.db);
        vectors.hits = [{ rid: rid['twin-early'], distance: 0.1 }, { rid: rid['twin-tail'], distance: 0.11 }];

        const pages = await walk(svc.base, 'q=kite&limit=20');
        const shown = pages.flatMap((p) => p.results);
        const titles = shown.map((x) => x.title);
        assert.strictEqual(new Set(titles).size, titles.length, `one result per identity: ${titles.join(', ')}`);
        assert.strictEqual(shown.length, 105, 'every identity once');
    } finally {
        await svc.stop();
    }
});

// The review of 99d35ccd: two keyword matches by one owner whose titles differ only in spacing (the engine's SQL keeps
// both, ranking.js dedupeKey calls them one result) at keyword ranks 101 and 123 were both shown, one tail page apart.
t('hybrid: one result identity is shown once fused to fused, fused to tail and tail to tail, at any page size', async () => {
    const vectors = new FakeVectors();
    // Paged one result at a time: well over the default 120 queries a minute.
    const svc = await boot({ env: { SEARCH_LIMITS_MINUTE: '1000', SEARCH_LIMITS_HOUR: '10000' }, vectorStore: vectors, embeddingClient: fakeEmbeddings() });
    try {
        // Every title three words with "kite" first, so the keyword order is the order of writing (rid).
        const twins = { 1: 'Kite head twin', 29: 'Kite  head twin', 4: 'Kite cross twin', 109: 'Kite cross  twin', 100: 'Kite tail twin', 122: 'Kite  tail twin' };
        for (let i = 0; i < 130; i++) await svc.store.apply(doc({ id: `kite-${String(i).padStart(3, '0')}`, title: twins[i] || `Kite card ${i}`, body: 'kite' }));
        // Keyword ranks: a pair at 2 and 30 (both fused), one at 5 and 110 (fused and tail), one at 101 and 123 (tail).
        const rid = await ridMap(svc.db);
        vectors.hits = [{ rid: rid['kite-050'], distance: 0.1 }];
        for (const limit of [1, 20]) {
            const pages = await walk(svc.base, `q=kite&limit=${limit}`, { max: 200 });
            assert.ok(pages.every((p) => p.explain.ranking === 'hybrid'));
            const shown = pages.flatMap((p) => p.results);
            const keys = shown.map((x) => `${x.owner}/${x.title.replace(/\s+/g, ' ').toLowerCase()}`);
            assert.strictEqual(new Set(keys).size, keys.length, `limit ${limit}: one result per identity: ${keys.filter((k, i) => keys.indexOf(k) !== i).join(', ')}`);
            assert.strictEqual(shown.length, 127, `limit ${limit}: every identity once`);
            const ids = shown.map((x) => x.id);
            for (const first of ['kite-001', 'kite-004', 'kite-100']) assert.ok(ids.includes(first), `limit ${limit}: the first of a pair is the one shown (${first})`);
        }
    } finally {
        await svc.stop();
    }
});

t('hybrid page: never "No more results" while matches remain behind the next link', async () => {
    const vectors = new FakeVectors();
    const svc = await boot({ vectorStore: vectors, embeddingClient: fakeEmbeddings() });
    try {
        await kites(svc, 125);
        const order = await keywordOrder(svc, vectors, 'q=kite');
        const rid = await ridMap(svc.db);
        // The fused list is exactly six pages of 20; the tail's first 20 keyword matches are all in it already.
        vectors.hits = order.slice(100, 120).map((id, i) => ({ rid: rid[id], distance: 0.1 + i / 1000 }));
        const seen = new Set();
        let href = '/?q=kite';
        let pages = 0;
        while (href) {
            const r = await request(svc.base, 'GET', href, { headers: { Accept: 'text/html' } });
            assert.strictEqual(r.status, 200, r.text);
            const titles = [...r.text.matchAll(/class="t"[^>]*>Kite (\d+)</g)].map((m) => m[1]);
            const more = /<a class="more" href="(\/\?[^"]+)">/.exec(r.text);
            if (/No more results\./.test(r.text)) assert.ok(!more, `page ${pages + 1} says the end and links more`);
            for (const x of titles) seen.add(x);
            href = more ? more[1].replace(/&amp;/g, '&') : null;
            assert.ok(++pages < 20, 'paging ends');
        }
        assert.strictEqual(seen.size, 125, 'every match is shown on the page');
    } finally {
        await svc.stop();
    }
});

t.run();
