'use strict';
/**
 * The rejected-events count on /api/ready and the metrics gauges (openvibe-sdk outbox.status()) walks the
 * whole outbox without an index: 183 ms mean on the 2026-11-08 production read. The new migration adds a
 * partial index over the rejected rows only; this proves the count can use it and still answers the same.
 */
const assert = require('assert');
const { testDb } = require('./db');
const { planIndexes } = require('./plan');

(async () => {
    const { db } = await testDb();
    try {
        const indexes = await db.prepare(`SELECT indexname FROM pg_indexes
            WHERE schemaname = current_schema() AND tablename = 'service_outbox'`).all();
        assert.ok(indexes.some((r) => r.indexname === 'service_outbox_rejected'), 'the migration created the partial index');

        const now = Date.now();
        await db.prepare(`INSERT INTO service_outbox (event_id, envelope, created_at, next_attempt_at) VALUES
            ('evt_sent', '{}', ?, ?), ('evt_rejected', '{}', ?, ?)`).run(now, now, now, now);
        await db.prepare('UPDATE service_outbox SET sent_at = ? WHERE event_id = ?').run(now, 'evt_sent');
        await db.prepare('UPDATE service_outbox SET rejected_at = ? WHERE event_id = ?').run(now, 'evt_rejected');

        const count = await db.prepare('SELECT count(*) AS n FROM service_outbox WHERE rejected_at IS NOT NULL').get();
        assert.strictEqual(Number(count.n), 1, 'the count still sees the one rejected event');

        // The index can serve the count: sequential scans off for that one statement (SET LOCAL, test/plan.js), not
        // a session SET that a pooled connection keeps or another connection never sees.
        const plan = await planIndexes(db, 'SELECT count(*) FROM service_outbox WHERE rejected_at IS NOT NULL', [], { analyze: ['service_outbox'] });
        assert.ok(plan.indexes.includes('service_outbox_rejected'), plan.text);
        assert.deepStrictEqual(plan.seqScans, [], plan.text);
    } finally {
        await db.close();
    }
    console.log('ok - the rejected outbox count can use service_outbox_rejected');
})().catch((err) => { console.error(err); process.exit(1); });
