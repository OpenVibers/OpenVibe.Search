'use strict';
/**
 * Which indexes a query can use, asked so the answer does not move. A test that compares plan text, a cost or a
 * node type breaks when PostgreSQL picks another plan for a few rows or fresh statistics: on 2026-12-28
 * purge-counts expected "Index Only Scan using idx_cdn_purges_due" and got a Bitmap Index Scan on the same index
 * (test-pg, pull request #605). The question that matters is "can this index serve the query", so:
 *
 *   - the tables named in `analyze` get fresh statistics first;
 *   - sequential scans are priced out for this one statement only: SET LOCAL inside one transaction, so nothing
 *     leaks to another pooled connection (a session SET through PgBouncer in transaction mode does);
 *   - the plan is read as JSON and only the index names and the tables read sequentially come back.
 *
 *   const p = await planIndexes(db, "SELECT COUNT(*) FROM cdn_purges WHERE state = 'pending'", [], { analyze: ['cdn_purges'] });
 *   assert.ok(p.indexes.includes('idx_cdn_purges_pending'), p.text);
 */

/** The index names and the sequentially read tables of an EXPLAIN (FORMAT JSON) answer, plus a one-line summary. */
function readPlan(json) {
    const root = typeof json === 'string' ? JSON.parse(json) : json;
    const indexes = [];
    const seqScans = [];
    const steps = [];
    const walk = (node) => {
        if (!node) return;
        const name = node['Index Name'];
        if (name && !indexes.includes(name)) indexes.push(name);
        if (node['Node Type'] === 'Seq Scan') seqScans.push(node['Relation Name']);
        steps.push(node['Node Type'] + (name ? ` on ${name}` : node['Relation Name'] ? ` on ${node['Relation Name']}` : ''));
        for (const child of node.Plans || []) walk(child);
    };
    for (const top of Array.isArray(root) ? root : [root]) walk(top.Plan);
    return { indexes, seqScans, text: steps.join(' > ') };
}

const IDENT = /^[a-z_][a-z0-9_]*$/;

/**
 * Plan `sql` with sequential scans off for that statement only and return { indexes, seqScans, text }. `settings`
 * adds more SET LOCAL planner switches (enable_* only), so a test can try the plan shapes PostgreSQL may choose.
 */
async function planIndexes(db, sql, params = [], { analyze = [], settings = {} } = {}) {
    for (const table of analyze) {
        if (!IDENT.test(table)) throw new TypeError(`planIndexes: not a table name: ${table}`);
        await db.query(`ANALYZE ${table}`);
    }
    const switches = { enable_seqscan: 'off', ...settings };
    return db.tx(async (t) => {
        for (const [name, value] of Object.entries(switches)) {
            if (!/^enable_[a-z]+$/.test(name) || !/^(on|off)$/.test(value)) throw new TypeError(`planIndexes: ${name} = ${value}`);
            await t.query(`SET LOCAL ${name} = ${value}`);
        }
        const { rows } = await t.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
        return readPlan(rows[0]['QUERY PLAN']);
    });
}

module.exports = { planIndexes, readPlan };
