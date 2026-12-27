'use strict';
// The document queue is a compact rid list, written by the canonical documents transaction.
// The body is selected only for a still-public document with absent or stale vector metadata.
const REPAIR_MS = 6 * 60 * 60 * 1000;
const PUBLIC = "d.deleted = 0 AND d.visibility = 'public' AND d.publication_state = 'published'";
const STALE = '(e.model IS DISTINCT FROM @model OR e.dim IS DISTINCT FROM @dim OR e.content_hash IS DISTINCT FROM d.hash)';
const JOIN = 'LEFT JOIN search_embeddings e ON e.owner = d.owner AND e.type = d.type AND e.key = d.id';

// A plain anti-join needs to find the absence of a stale row even when there is no work; on a
// filled corpus that means touching all the public documents and vectors. Restrict the regular
// lookup to the first indexed queue entries before touching either large table. The limited
// lateral probes use the two existing primary keys. A candidate that became current or nonpublic
// carries no doc (and is rechecked under a lock before it leaves the queue).
const NEXT_SQL = `SELECT q.rid, d.owner, d.type, d.id, d.hash,
    CASE WHEN ${PUBLIC} AND ${STALE} THEN d.doc END AS doc
    FROM (SELECT rid FROM search_embed_queue
        WHERE EXISTS (SELECT 1 FROM search_embed_state WHERE singleton AND model = @model AND dim = @dim)
        ORDER BY rid LIMIT @limit) q
    JOIN LATERAL (SELECT owner,type,id,hash,doc,deleted,visibility,publication_state FROM documents
        WHERE rid = q.rid LIMIT 1) d ON true
    LEFT JOIN LATERAL (SELECT model,dim,content_hash FROM search_embeddings
        WHERE owner = d.owner AND type = d.type AND key = d.id LIMIT 1) e ON true
    ORDER BY q.rid`;
const PLAN_SQL = `SELECT COUNT(*) AS public, COUNT(*) FILTER (WHERE ${STALE}) AS pending
    FROM documents d ${JOIN} WHERE ${PUBLIC}`;

function createEmbeddingQueue({ db, vectors, now = () => Date.now() }) {
    const config = () => ({ model: vectors.model, dim: vectors.dim });
    const sameConfig = (s, p) => s && s.model === p.model && Number(s.dim) === p.dim;
    const currentScan = (s, p, at) => sameConfig(s, p) && s.scanned_at != null
        && at >= Number(s.scanned_at) && at - Number(s.scanned_at) < REPAIR_MS;

    // The repair compares metadata only and persists its last successful run, including across
    // restarts. A new model or dimension forces a fresh comparison; the queue and state update
    // commit together. A concurrent document change's trigger cannot be overwritten by this repair.
    async function refresh({ force = false } = {}) {
        const p = config(), at = now();
        const state = await db.prepare('SELECT model,dim,scanned_at FROM search_embed_state WHERE singleton').get();
        if (!force && currentScan(state, p, at)) return;
        await db.tx(async () => {
            const s = await db.prepare('SELECT model,dim,scanned_at FROM search_embed_state WHERE singleton FOR UPDATE').get();
            if (!force && currentScan(s, p, at)) return;
            await db.prepare(`INSERT INTO search_embed_queue(rid)
                SELECT d.rid FROM documents d ${JOIN} WHERE ${PUBLIC} AND ${STALE}
                ON CONFLICT DO NOTHING`).run(p);
            await db.prepare('UPDATE search_embed_state SET model=@model, dim=@dim, scanned_at=@at WHERE singleton').run({ ...p, at });
        });
    }

    async function next(limit, sample) {
        return db.prepare(NEXT_SQL).all({ ...sample, limit });
    }

    async function queued() {
        return Number((await db.prepare('SELECT COUNT(*) AS n FROM search_embed_queue').get()).n);
    }

    async function plan() {
        const r = await db.prepare(PLAN_SQL).get(config());
        const total = Number(r.public), pending = Number(r.pending);
        return { available: true, public: total, embedded: total - pending, pending };
    }

    // Never hold database locks across an AI call. At completion, lock the scan generation, then
    // the document rows in rid order (the writer takes the document before its trigger touches
    // the queue). If a revision/visibility changed, don't write a stale vector or remove its work.
    // A previously-current candidate is cleared only if still current. Queue removal and vector
    // write are one transaction; a failed write leaves the document waiting.
    async function finish(rows, output, sample, updatedAt) {
        if (!rows.length) return 0;
        return db.tx(async () => {
            const s = await db.prepare('SELECT model,dim FROM search_embed_state WHERE singleton FOR SHARE').get();
            if (!sameConfig(s, sample) || !sameConfig(config(), sample)) return 0;
            const docs = await db.prepare(`SELECT d.rid,d.owner,d.type,d.id,d.hash,
                (${PUBLIC}) AS eligible, (${STALE}) AS stale
                FROM documents d ${JOIN} WHERE d.rid = ANY(@rids::bigint[]) ORDER BY d.rid FOR UPDATE OF d`)
                .all({ ...sample, rids: rows.map(r => r.rid) });
            const byRid = new Map(docs.map(d => [String(d.rid), d]));
            const done = [];
            let written = 0;
            for (const row of rows) {
                const d = byRid.get(String(row.rid));
                if (!d || !d.eligible || !d.stale) {
                    done.push(row.rid);
                    continue;
                }
                const embedding = output.get(String(row.rid));
                if (!embedding || d.hash !== row.hash || d.owner !== row.owner || d.type !== row.type || d.id !== row.id) continue;
                await vectors.put({ owner: d.owner, type: d.type, key: d.id, embedding, contentHash: d.hash, updatedAt });
                done.push(row.rid);
                written++;
            }
            if (done.length) await db.prepare('DELETE FROM search_embed_queue WHERE rid = ANY(?::bigint[])').run(done);
            return written;
        });
    }

    return { refresh, next, queued, plan, finish, config };
}

module.exports = { createEmbeddingQueue, NEXT_SQL, PLAN_SQL, REPAIR_MS };
