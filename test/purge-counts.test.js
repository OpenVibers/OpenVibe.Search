'use strict';
/**
 * The purge counts on /api/ready and the search_cdn_purges gauge (server/purge.js cdnCounts). The full
 * GROUP BY over cdn_purges took 52 ms and ran 242,948 times on production (11-18 to 12-28, 334,210 rows).
 * Now pending is counted from the pending-only index on every call, and the finished totals are kept for
 * finishedKeepMs. This proves the answer is the full count's, the pending plan does not read the table,
 * and the finished rows are not read again inside the window.
 *
 *   node test/purge-counts.test.js
 */
const assert = require('assert');
const { testDb } = require('./db');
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

        // Count how often the finished rows are read.
        let finishedReads = 0;
        const spy = Object.create(db);
        spy.prepare = (sql) => {
            const stmt = db.prepare(sql);
            if (!/<> 'pending'/.test(sql)) return stmt;
            return { ...stmt, all: async (...a) => { finishedReads += 1; return stmt.all(...a); } };
        };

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

        // The per-call count reads only an index of the pending rows, never the table.
        const plan = (await db.prepare("EXPLAIN SELECT COUNT(*) AS n FROM cdn_purges WHERE state = 'pending'").all())
            .map((r) => r['QUERY PLAN']).join('\n');
        assert.doesNotMatch(plan, /Seq Scan/, plan);
        assert.match(plan, /Index Only Scan using idx_cdn_purges_(pending|due)/, plan);

        // finishedKeepMs 0 (every environment but production): every call reads, as before.
        const every = createPurgeQueue(db, { config: { cloudflareToken: '', zones: [], relatedPaths: [] }, finishedKeepMs: 0 });
        await db.prepare("UPDATE cdn_purges SET state = 'purged', done_at = 4 WHERE url = 'https://openvibe.wiki/q/new'").run();
        assert.deepStrictEqual(await every.cdnCounts(), await full());
    } finally {
        await db.close();
    }
    console.log('ok - purge counts: the full count\'s answer, pending from its index, finished totals kept');
})().catch((err) => { console.error(err); process.exit(1); });
