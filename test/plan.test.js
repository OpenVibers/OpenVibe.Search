'use strict';
/**
 * test/plan.js, the steady plan question for the index tests (purge-counts, outbox-rejected-index).
 *
 *   plan-shape-moves: the plan test-pg got on 2026-12-28 (#605), a Bitmap Index Scan where an Index Only Scan was
 *     expected, still names the index: a test asks for the index, not for one plan's text.
 *   plan-seq-scan-seen: a sequential scan is reported with its table, however deep in the plan.
 *   plan-setting-scoped: the planner switches are SET LOCAL: after the question the pool's connections plan as before.
 *
 *   node test/plan.test.js
 */
const assert = require('assert');
const { testDb } = require('./db');
const { planIndexes, readPlan } = require('./plan');

(async () => {
    // plan-shape-moves: the shape test-pg chose for the pending count, as EXPLAIN (FORMAT JSON) gives it.
    const bitmap = [{ Plan: { 'Node Type': 'Aggregate', Plans: [{
        'Node Type': 'Bitmap Heap Scan', 'Relation Name': 'cdn_purges', 'Recheck Cond': "(state = 'pending'::text)",
        Plans: [{ 'Node Type': 'Bitmap Index Scan', 'Index Name': 'idx_cdn_purges_due', 'Index Cond': "(state = 'pending'::text)" }],
    }] } }];
    const read = readPlan(JSON.stringify(bitmap));
    assert.deepStrictEqual(read.indexes, ['idx_cdn_purges_due']);
    assert.deepStrictEqual(read.seqScans, []);
    assert.strictEqual(read.text, 'Aggregate > Bitmap Heap Scan on cdn_purges > Bitmap Index Scan on idx_cdn_purges_due');

    // plan-seq-scan-seen
    const seq = readPlan([{ Plan: { 'Node Type': 'Aggregate', Plans: [{ 'Node Type': 'Hash Join', Plans: [
        { 'Node Type': 'Index Only Scan', 'Index Name': 'idx_cdn_purges_pending', 'Relation Name': 'cdn_purges' },
        { 'Node Type': 'Hash', Plans: [{ 'Node Type': 'Seq Scan', 'Relation Name': 'removals' }] },
    ] }] } }]);
    assert.deepStrictEqual(seq.indexes, ['idx_cdn_purges_pending']);
    assert.deepStrictEqual(seq.seqScans, ['removals']);

    const { db } = await testDb();
    try {
        await db.prepare(`INSERT INTO cdn_purges (removal_seq, zone_id, url, state, created_at, done_at)
            SELECT g, 'z', 'https://openvibe.wiki/p/' || g, CASE WHEN g % 100 = 0 THEN 'pending' ELSE 'purged' END, 1,
                   CASE WHEN g % 100 = 0 THEN NULL ELSE 2 END
            FROM generate_series(1, 5000) g`).run();
        const sql = "SELECT COUNT(*) AS n FROM cdn_purges WHERE state = 'pending'";
        // Whatever node the planner picks for the index, the answer names an index and no sequential scan.
        for (const settings of [{}, { enable_indexonlyscan: 'off' }, { enable_indexonlyscan: 'off', enable_indexscan: 'off' }]) {
            const p = await planIndexes(db, sql, [], { analyze: ['cdn_purges'], settings });
            assert.deepStrictEqual(p.seqScans, [], p.text);
            assert.ok(p.indexes.some((i) => /^idx_cdn_purges_(pending|due)$/.test(i)), `${JSON.stringify(settings)}: ${p.text}`);
        }

        // plan-setting-scoped: outside the question, sequential scans are on again on every pooled connection.
        const seen = await Promise.all([1, 2, 3, 4].map(() => db.tx((t) => t.query('SHOW enable_seqscan'))));
        for (const { rows } of seen) assert.strictEqual(rows[0].enable_seqscan, 'on');

        await assert.rejects(planIndexes(db, sql, [], { analyze: ['cdn_purges; DROP TABLE cdn_purges'] }), /not a table name/);
        await assert.rejects(planIndexes(db, sql, [], { settings: { work_mem: '1GB' } }), /work_mem/);
    } finally {
        await db.close();
    }
    console.log('ok - plan: the index a query can use, whatever plan shape PostgreSQL picks');
})().catch((err) => { console.error(err); process.exit(1); });
