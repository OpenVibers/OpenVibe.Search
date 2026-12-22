'use strict';
/**
 * A hybrid answer's vector list, bound to its later pages (migrations/0012_hybrid_bindings.sql).
 *
 * The first page of a hybrid answer fuses the keyword top 100 with the vector top 100. Its cursor names this list by
 * a token, and every later page (the rest of the fused list and the keyword tail past the 100th match) rebuilds from
 * the same list instead of asking the vector side again: what the vector side returns can change (new embeddings),
 * fail (no store, no AI) or come back between two pages, and the answer must not replay or lose a result when it does.
 *
 * The token is a hash of the query (its cursor hash) and the list, so the same answer writes one row, and a token
 * can name only a list this query produced. Only public listed rids are kept, never a person; rows go after a day.
 */
const crypto = require('crypto');

const KEEP_MS = 24 * 3600 * 1000;
const REFRESH_MS = 3600 * 1000;

/** The token for a query hash and its vector list (rids in vector order). */
function bindingToken(hash, rids) {
    return crypto.createHash('sha256').update(`${hash}\u0000${rids.join(',')}`).digest('base64url').slice(0, 22);
}

function encodeRids(rids) {
    return rids.map((rid) => Number(rid).toString(36)).join('.');
}

function decodeRids(text) {
    if (typeof text !== 'string' || !text) return null;
    const rids = text.split('.').map((s) => parseInt(s, 36));
    return rids.every((rid) => Number.isSafeInteger(rid) && rid > 0) ? rids : null;
}

/** The PostgreSQL store: put(token, rids) and get(token) → rids | null. */
function createBindings({ db, now = () => Date.now() }) {
    const st = {
        put: db.prepare(`INSERT INTO hybrid_bindings (token, rids, created_at) VALUES (?, ?, ?)
            ON CONFLICT (token) DO UPDATE SET created_at = EXCLUDED.created_at
            WHERE hybrid_bindings.created_at < EXCLUDED.created_at - ${REFRESH_MS}`),
        get: db.prepare('SELECT rids FROM hybrid_bindings WHERE token = ? AND created_at >= ?'),
        prune: db.prepare('DELETE FROM hybrid_bindings WHERE created_at < ?'),
    };
    let prunedAt = 0;
    async function put(token, rids) {
        const t = now();
        await st.put.run(token, encodeRids(rids), t);
        // At most once an hour per process, no timer: the day-old rows go.
        if (t - prunedAt >= REFRESH_MS) {
            prunedAt = t;
            await st.prune.run(t - KEEP_MS);
        }
    }
    async function get(token) {
        const row = await st.get.get(token, now() - KEEP_MS);
        return row ? decodeRids(row.rids) : null;
    }
    return { put, get };
}

/** The same in memory, for a searcher made without a database (bounded; the oldest goes first). */
function createMemoryBindings({ max = 1000 } = {}) {
    const rows = new Map();
    return {
        async put(token, rids) {
            rows.delete(token);
            rows.set(token, rids.map(Number));
            while (rows.size > max) rows.delete(rows.keys().next().value);
        },
        async get(token) { return rows.get(token) || null; },
    };
}

module.exports = { createBindings, createMemoryBindings, bindingToken, encodeRids, decodeRids, KEEP_MS };
