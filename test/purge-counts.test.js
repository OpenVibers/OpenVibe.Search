'use strict';
/**
 * The purge counts on /api/ready and the search_cdn_purges gauge (server/purge.js cdnCounts). The full
 * GROUP BY over cdn_purges took 52 ms and ran 242,948 times on production (11-18 to 12-28, 334,210 rows).
 * Now pending is counted from the pending-only index on every call, and the finished totals are kept for
 * finishedKeepMs. This proves the answer is the full count's, the pending count can use its index (pending-count-uses-index),
 * the finished rows are not read again inside the window, and a fresh answer is one snapshot: a purge that
 * goes pending → finished while it is counted is counted once (finished-refresh-conserves-total).
 *
 *   node test/purge-counts.test.js
 */
const assert = require('assert');
const { testDb } = require('./db');
const { planIndexes } = require('./plan');
const { createPurgeQueue } = require('../server/purge');

const ZONE = 'a'.repeat(32);
const KEEP = 600_000;

(async () => {
    const { db } = await testDb();
    try {
        // Many finished rows, a few unfinished, like production: the planner must still not walk the table.
        await db.prepare(`INSERT INTO cdn_purges (removal_seq, zone_id, url, state, created_at, done_at)
            SELECT g, ?, 'https://openvibe.wiki/p/' || g,
                   CASE WHEN g % 50 = 0 THEN 'failed' WHEN g % 7 = 0 THEN 'skipped' ELSE 'purged' END, 1, 2
            FROM generate_series(1, 20000) g`).run(ZONE);
        await db.prepare(`INSERT INTO cdn_purges (removal_seq, zone_id, url, state, created_at)
            SELECT g, ?, 'https://openvibe.wiki/q/' || g, 'pending', 1 FROM generate_series(1, 3) g`).run(ZONE);
        await db.query('ANALYZE cdn_purges');

        const full = async () => {
            const out = { pending: 0, purged: 0, failed: 0, skipped: 0 };
            for (const r of await db.prepare('SELECT state, COUNT(*) AS n FROM cdn_purges GROUP BY state').all()) out[r.state] = Number(r.n);
            return out;
        };

        // Count how often the finished rows are read (the full count over every state). With `between`
        // set, the first count statement of the next cdnCounts() runs, then between() changes the table,
        // and any further count statement of that call waits for it: a purge changing state mid-count.
        let finishedReads = 0;
        let between = null;
        let gate = null;
        const spy = Object.create(db);
        spy.prepare = (sql) => {
            const stmt = db.prepare(sql);
            if (!/COUNT\(\*\)[\s\S]*FROM cdn_purges/.test(sql)) return stmt;
            const full = /GROUP BY state/.test(sql);
            const watched = (fn) => async (...a) => {
                if (full) finishedReads += 1;
                if (!between) return fn(...a);
                if (gate) { await gate; return fn(...a); }
                let open;
                gate = new Promise((resolve) => { open = resolve; });
                const r = await fn(...a);
                await between();
                between = null;
                open();
                return r;
            };
            return { ...stmt, get: watched(stmt.get), all: watched(stmt.all) };
        };
        const midCount = (fn) => { between = fn; gate = null; };
        const total = (c) => c.pending + c.purged + c.failed + c.skipped;

        let t = 1_000_000;
        const q = createPurgeQueue(spy, { config: { cloudflareToken: '', zones: [], relatedPaths: [] }, now: () => t, finishedKeepMs: KEEP });

        const first = await q.cdnCounts();
        assert.deepStrictEqual(first, await full(), 'the same answer as the full count');
        assert.strictEqual(first.pending, 3);
        assert.strictEqual(first.purged + first.failed + first.skipped, 20000);

        const [a, b] = await Promise.all([q.cdnCounts(), q.cdnCounts()]);
        assert.deepStrictEqual(a, b);
        assert.strictEqual(finishedReads, 1, 'the finished totals are read once and kept');

        // A new pending purge shows at once; a newly finished one waits for the window.
        await db.prepare(`INSERT INTO cdn_purges (removal_seq, zone_id, url, state, created_at) VALUES (9, ?, 'https://openvibe.wiki/q/new', 'pending', 3)`).run(ZONE);
        await db.prepare(`INSERT INTO cdn_purges (removal_seq, zone_id, url, state, created_at, done_at) VALUES (9, ?, 'https://openvibe.wiki/p/new', 'purged', 3, 3)`).run(ZONE);
        t += KEEP - 1;
        const within = await q.cdnCounts();
        assert.strictEqual(within.pending, 4, 'pending is counted on every call');
        assert.strictEqual(within.purged, first.purged, 'within the window the finished totals are kept');
        assert.strictEqual(finishedReads, 1, 'no read of the finished rows within the window');

        t += 1;
        assert.deepStrictEqual(await q.cdnCounts(), await full(), 'past the window: the full count again');
        assert.strictEqual(finishedReads, 2);

        // pending-count-uses-index: the per-call count can be served by an index of the pending rows, never a walk
        // of the table. Which node PostgreSQL picks (index-only, bitmap) moves with row counts and statistics; the
        // index it reads is what matters, so that is all this compares (test/plan.js).
        const pendingSql = "SELECT COUNT(*) AS n FROM cdn_purges WHERE state = 'pending'";
        for (const settings of [{}, { enable_indexonlyscan: 'off' }, { enable_bitmapscan: 'off' }]) {
            const plan = await planIndexes(db, pendingSql, [], { analyze: ['cdn_purges'], settings });
            assert.deepStrictEqual(plan.seqScans, [], plan.text);
            assert.ok(plan.indexes.some((i) => /^idx_cdn_purges_(pending|due)$/.test(i)), `${JSON.stringify(settings)}: ${plan.text}`);
        }

        // finishedKeepMs 0 (every environment but production): every call reads, as before.
        const every = createPurgeQueue(db, { config: { cloudflareToken: '', zones: [], relatedPaths: [] }, finishedKeepMs: 0 });
        await db.prepare("UPDATE cdn_purges SET state = 'purged', done_at = 4 WHERE url = 'https://openvibe.wiki/q/new'").run();
        assert.deepStrictEqual(await every.cdnCounts(), await full());

        // finished-refresh-conserves-total: one purge finishes while a fresh count is being taken. Before and
        // after, the table holds the same rows (pending 3 + finished 20002 = 20005); the answer must be one of
        // those two moments, never the pending of one and the finished of the other (3 + 20003 = 20006).
        const fresh = createPurgeQueue(spy, { config: { cloudflareToken: '', zones: [], relatedPaths: [] }, finishedKeepMs: 0 });
        const rows = total(await full());
        assert.strictEqual(rows, 20005);
        const finishOne = (url, at) => async () => {
            await db.prepare("UPDATE cdn_purges SET state = 'purged', done_at = ? WHERE url = ?").run(at, url);
        };
        midCount(finishOne('https://openvibe.wiki/q/1', 5));
        const seen = await fresh.cdnCounts();
        assert.strictEqual(between, null, 'the purge finished while the count was taken');
        assert.strictEqual(total(seen), rows, `each purge counted once: ${JSON.stringify(seen)}`);
        assert.ok(seen.pending === 3 || seen.pending === 2, JSON.stringify(seen));
        assert.deepStrictEqual(await fresh.cdnCounts(), await full(), 'and the next fresh count is the table now');

        // The same at the refresh past the window (finishedKeepMs > 0): the full count is one snapshot too.
        let t2 = 5_000_000;
        const windowed = createPurgeQueue(spy, { config: { cloudflareToken: '', zones: [], relatedPaths: [] }, now: () => t2, finishedKeepMs: KEEP });
        assert.deepStrictEqual(await windowed.cdnCounts(), await full());
        t2 += KEEP;
        midCount(finishOne('https://openvibe.wiki/q/2', 6));
        const refreshed = await windowed.cdnCounts();
        assert.strictEqual(between, null, 'the purge finished while the refresh was taken');
        assert.strictEqual(total(refreshed), rows, `each purge counted once at the refresh: ${JSON.stringify(refreshed)}`);

        // A failed full count is not kept: the next call reads again and answers.
        let t3 = 9_000_000;
        let fail = true;
        const flaky = Object.create(db);
        flaky.prepare = (sql) => {
            const stmt = db.prepare(sql);
            if (!/GROUP BY state/.test(sql)) return stmt;
            return { ...stmt, all: async (...a) => { if (fail) { fail = false; throw new Error('db down'); } return stmt.all(...a); } };
        };
        const recovering = createPurgeQueue(flaky, { config: { cloudflareToken: '', zones: [], relatedPaths: [] }, now: () => t3, finishedKeepMs: KEEP });
        await assert.rejects(recovering.cdnCounts(), /db down/);
        t3 += 1;
        assert.deepStrictEqual(await recovering.cdnCounts(), await full(), 'after a failure, a fresh full count');

        // overlapping-expiry-reads: a read inside the window (1 ms before it ends) is still waiting for its
        // pending count when a second read, at expiry, starts the fresh full count. The first settles while
        // the fresh one is outstanding: it answers from the kept count it chose, the second from the table now.
        const gated = () => {
            const g = {};
            g.reached = new Promise((resolve) => { g.reach = resolve; });
            g.open = new Promise((resolve) => { g.release = resolve; });
            return g;
        };
        let pendingGate = null;
        let fullGate = null;
        const slow = Object.create(db);
        slow.prepare = (sql) => {
            const stmt = db.prepare(sql);
            const wait = (gate, fn) => async (...a) => {
                const g = gate();
                const r = await fn(...a);
                if (g) { g.reach(); await g.open; }
                return r;
            };
            if (/GROUP BY state/.test(sql)) return { ...stmt, all: wait(() => fullGate, stmt.all) };
            if (/COUNT\(\*\)[\s\S]*WHERE state = 'pending'/.test(sql)) return { ...stmt, get: wait(() => pendingGate, stmt.get) };
            return stmt;
        };
        await db.prepare(`INSERT INTO cdn_purges (removal_seq, zone_id, url, state, created_at) VALUES (10, ?, 'https://openvibe.wiki/q/overlap', 'pending', 7)`).run(ZONE);
        let t4 = 13_000_000;
        const overlapping = createPurgeQueue(slow, { config: { cloudflareToken: '', zones: [], relatedPaths: [] }, now: () => t4, finishedKeepMs: KEEP });
        const before = await full();
        assert.deepStrictEqual(await overlapping.cdnCounts(), before);
        t4 += KEEP - 1;
        pendingGate = gated();
        const early = overlapping.cdnCounts();
        await pendingGate.reached;
        await finishOne('https://openvibe.wiki/q/overlap', 8)();
        const after = await full();
        assert.strictEqual(after.pending, before.pending - 1);
        assert.strictEqual(after.purged, before.purged + 1);
        t4 += 1;
        fullGate = gated();
        const atExpiry = overlapping.cdnCounts();
        await fullGate.reached;
        pendingGate.release();
        assert.deepStrictEqual(await early, before, 'the read inside the window answers from the count it chose');
        fullGate.release();
        assert.deepStrictEqual(await atExpiry, after, 'the read at expiry answers from the fresh count');
        assert.deepStrictEqual(await overlapping.cdnCounts(), { ...after }, 'and the fresh count is kept');
    } finally {
        await db.close();
    }
    console.log('ok - purge counts: the full count\'s answer, pending from its index, finished totals kept');
})().catch((err) => { console.error(err); process.exit(1); });
