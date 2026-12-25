'use strict';
/**
 * The document store: revision ordering, tombstones, ACL and facet rows, and the removal /
 * indexed events, all in one transaction with the engine update.
 *
 * Ordering rule (both ingestion paths):
 *   - an incoming revision lower than the stored one is stale and changes nothing;
 *   - at the same revision a deletion wins: a tombstone replaces a document, an upsert never
 *     replaces a tombstone; the same content again is `unchanged`; different content with the
 *     same revision is a `conflict` (first write wins);
 *   - a higher revision replaces whatever is stored, including a tombstone (restore).
 * A tombstone keeps only the identity and revision, so a late, older upsert is still refused.
 */
const { normalize, effectiveIndexability, exposureOf, facetPairs, EXPOSURE } = require('./document');

/** A dry run lists at most this many of the documents it would retire (it counts them all). */
const DRY_RUN_LIST = 500;

const EXPOSURE_NAME = Object.fromEntries(Object.entries(EXPOSURE).map(([k, v]) => [v, k]));

function createStore({ db, engine, outbox, purges = null, now = () => Date.now() }) {
    const st = {
        get: db.prepare('SELECT * FROM documents WHERE owner = ? AND type = ? AND id = ?'),
        byRid: db.prepare('SELECT * FROM documents WHERE rid = ?'),
        byRids: db.prepare('SELECT * FROM documents WHERE rid = ANY(?::bigint[])'),
        insert: db.prepare(`INSERT INTO documents (owner, type, id, revision, deleted, visibility, publication_state, exposure,
            index_decision, noindex_reasons, canonical_url, title, language, published_at, updated_at, sort_at, doc, hash, via, event_id, indexed_at)
            VALUES (@owner, @type, @id, @revision, @deleted, @visibility, @publication_state, @exposure,
            @index_decision, @noindex_reasons, @canonical_url, @title, @language, @published_at, @updated_at, @sort_at, @doc, @hash, @via, @event_id, @indexed_at) RETURNING rid`),
        update: db.prepare(`UPDATE documents SET revision = @revision, deleted = @deleted, visibility = @visibility,
            publication_state = @publication_state, exposure = @exposure, index_decision = @index_decision,
            noindex_reasons = @noindex_reasons, canonical_url = @canonical_url, title = @title, language = @language,
            published_at = @published_at, updated_at = @updated_at, sort_at = @sort_at, doc = @doc, hash = @hash,
            via = @via, event_id = @event_id, indexed_at = @indexed_at WHERE rid = @rid`),
        delAcl: db.prepare('DELETE FROM doc_acl WHERE rid = ?'),
        insAcl: db.prepare('INSERT INTO doc_acl (rid, kind, value) VALUES (?, ?, ?) ON CONFLICT DO NOTHING'),
        delFacets: db.prepare('DELETE FROM doc_facets WHERE rid = ?'),
        insFacet: db.prepare('INSERT INTO doc_facets (rid, key, value) VALUES (?, ?, ?) ON CONFLICT DO NOTHING'),
        ownerPage: db.prepare(`SELECT rid, type, id, revision, deleted, hash, exposure, indexed_at FROM documents
            WHERE owner = @owner AND (@type::text IS NULL OR type = @type) AND rid > @after ORDER BY rid LIMIT @limit`),
        counts: db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(deleted), 0)::bigint AS tombstones,
            SUM(CASE WHEN exposure = 3 THEN 1 ELSE 0 END) AS public_listed,
            SUM(CASE WHEN exposure = 2 THEN 1 ELSE 0 END) AS public_unlisted,
            SUM(CASE WHEN exposure = 1 THEN 1 ELSE 0 END) AS restricted FROM documents`),
        newestPublic: db.prepare(`SELECT MAX(NULLIF(sort_at, '')) AS lastmod FROM documents WHERE deleted = 0 AND exposure = 3`),
        coverage: db.prepare(`SELECT owner, type, COUNT(*) AS n FROM documents WHERE deleted = 0 AND exposure = 3 GROUP BY owner, type ORDER BY n DESC, owner, type`),
        indexedSince: db.prepare('SELECT COUNT(*) AS n FROM documents WHERE deleted = 0 AND exposure = 3 AND indexed_at > ?'),
        // Reconciliation of one owner's id range (reconcileRange below): the live documents the owner did not list.
        rangeUnlisted: db.prepare(`SELECT COUNT(*) FILTER (WHERE indexed_at <= @as_of)::int AS due,
                COUNT(*) FILTER (WHERE indexed_at > @as_of)::int AS newer FROM documents
            WHERE owner = @owner AND type = @type AND deleted = 0
              AND (@after::text IS NULL OR id > @after) AND (@through::text IS NULL OR id <= @through)
              AND NOT (id = ANY(@keep::text[]))`),
        rangeDue: db.prepare(`SELECT id, revision FROM documents
            WHERE owner = @owner AND type = @type AND deleted = 0 AND indexed_at <= @as_of
              AND (@after::text IS NULL OR id > @after) AND (@through::text IS NULL OR id <= @through)
              AND NOT (id = ANY(@keep::text[])) ORDER BY id LIMIT @limit`),
        rangeListedLive: db.prepare(`SELECT id FROM documents WHERE owner = @owner AND type = @type AND deleted = 0
            AND id = ANY(@keep::text[])`),
        // The row a reconcile is about to retire, locked until the transaction ends: a concurrent reconcile or revision
        // of it waits, and this re-read returns the version committed meanwhile (READ COMMITTED), never a stale one.
        lockRow: db.prepare('SELECT * FROM documents WHERE owner = ? AND type = ? AND id = ? FOR UPDATE'),
    };

    function rowValues(doc, hash, { via, eventId }) {
        const idx = effectiveIndexability(doc);
        return {
            owner: doc.owner, type: doc.type, id: doc.id, revision: doc.revision,
            deleted: doc.deleted ? 1 : 0,
            visibility: doc.deleted ? null : doc.visibility,
            publication_state: doc.deleted ? null : doc.publication_state,
            exposure: exposureOf(doc),
            index_decision: idx.decision,
            noindex_reasons: JSON.stringify(idx.reasons),
            canonical_url: doc.deleted ? null : doc.canonical_url,
            title: doc.deleted ? null : doc.title,
            language: doc.deleted ? null : doc.language,
            published_at: doc.deleted ? null : doc.published_at,
            updated_at: doc.deleted ? null : doc.updated_at,
            sort_at: doc.deleted ? '' : (doc.updated_at || doc.published_at || ''),
            doc: JSON.stringify(doc),
            hash,
            via,
            event_id: eventId || null,
            indexed_at: now(),
        };
    }

    async function writeSideRows(rid, doc, exposure) {
        await st.delAcl.run(rid);
        await st.delFacets.run(rid);
        if (exposure === EXPOSURE.none) return;
        if (exposure === EXPOSURE.restricted) {
            for (const s of doc.acl.subjects) await st.insAcl.run(rid, 's', s);
            for (const g of doc.acl.groups) await st.insAcl.run(rid, 'g', g);
            for (const e of doc.acl.entitlements) await st.insAcl.run(rid, 'e', e);
        }
        for (const [k, v] of facetPairs(doc.facets)) await st.insFacet.run(rid, k, v);
    }

    function removalReason(prev, doc) {
        if (doc.deleted) return 'deleted';
        if (doc.visibility === 'draft') return 'draft';
        if (doc.publication_state !== 'published') return 'not_published';
        if (prev && prev.visibility !== doc.visibility) return 'visibility_changed';
        return 'noindex';
    }

    /** Keep Search's envelope defaults while the SDK fills event_id, source, version and timestamp. */
    function eventEnvelope(event_type, subject, payload, traceId) {
        return {
            event_type, subject, payload,
            actor: { type: 'service', id: 'search' },
            priority: 'important', visibility: 'internal',
            ...(traceId && /^[0-9a-f]{32}$/.test(traceId) ? { trace_id: traceId } : {}),
        };
    }

    async function announce(prevRow, prevDoc, doc, exposure, traceId) {
        const prevExposure = prevRow ? prevRow.exposure : EXPOSURE.none;
        const subject = { type: 'document', id: `${doc.owner}/${doc.type}/${doc.id}`, revision: doc.revision };
        const wasPublic = prevExposure >= EXPOSURE.public_unlisted;
        if (exposure < prevExposure) {
            const payload = {
                owner: doc.owner, type: doc.type, id: doc.id, revision: doc.revision,
                reason: removalReason(prevDoc, doc),
                previous_exposure: EXPOSURE_NAME[prevExposure],
                exposure: EXPOSURE_NAME[exposure],
                // Only a URL that was public already: caches and sitemaps purge it.
                canonical_url: wasPublic ? prevRow.canonical_url : null,
            };
            const env = await outbox.emit(eventEnvelope('search.document.removed', subject, payload, traceId));
            // Search's own consumer: the owners' removal feed and the CDN purge queue (purge.js).
            if (purges) await purges.record(env.event_id, payload);
        }
        if (!doc.deleted && exposure > EXPOSURE.none) {
            await outbox.emit(eventEnvelope('search.document.indexed', subject, {
                    owner: doc.owner, type: doc.type, id: doc.id, revision: doc.revision,
                    exposure: EXPOSURE_NAME[exposure],
                    reindexed: Boolean(prevRow),
                    canonical_url: exposure >= EXPOSURE.public_unlisted ? doc.canonical_url : null,
            }, traceId));
        }
    }

    /**
     * Apply a valid index document (or tombstone). Returns
     *   { outcome: 'applied'|'unchanged'|'stale'|'conflict', revision, stored_revision, deleted }
     * Must be called inside a transaction when combined with other writes (inbox); it opens its
     * own otherwise.
     */
    async function apply(input, { via = 'api', eventId = null, traceId = null } = {}) {
        const run = async () => {
            const { doc, hash } = normalize(input);
            const cur = await st.get.get(doc.owner, doc.type, doc.id);
            if (cur) {
                const base = { revision: doc.revision, stored_revision: cur.revision, deleted: Boolean(cur.deleted) };
                if (doc.revision < cur.revision) return { outcome: 'stale', ...base };
                if (doc.revision === cur.revision) {
                    if (cur.deleted && !doc.deleted) return { outcome: 'stale', ...base };
                    if (cur.hash === hash) return { outcome: 'unchanged', ...base };
                    if (!(doc.deleted && !cur.deleted)) return { outcome: 'conflict', ...base };
                }
            }
            const values = rowValues(doc, hash, { via, eventId });
            let rid;
            if (cur) {
                rid = cur.rid;
                await st.update.run({ ...values, rid });
            } else {
                rid = Number((await st.insert.run(values)).lastInsertRowid);
            }
            await writeSideRows(rid, doc, values.exposure);
            await engine.put(rid, doc, values.exposure);
            const prevDoc = cur ? JSON.parse(cur.doc) : null;
            await announce(cur, prevDoc, doc, values.exposure, traceId);
            return { outcome: 'applied', revision: doc.revision, stored_revision: cur ? cur.revision : null, deleted: doc.deleted };
        };
        return db.inTransaction() ? await run() : await db.tx(run);
    }

    /**
     * Tombstone a document. revision omitted = the stored revision (a deletion wins the tie), or
     * 0 for a document Search has never seen (so a late older upsert is still refused).
     */
    async function remove(owner, type, id, { revision = null, via = 'api', eventId = null, traceId = null } = {}) {
        const run = async () => {
            const cur = await st.get.get(owner, type, id);
            const rev = revision != null ? revision : (cur ? cur.revision : 0);
            return await apply({ owner, type, id, revision: rev, deleted: true }, { via, eventId, traceId });
        };
        return db.inTransaction() ? await run() : await db.tx(run);
    }

    async function get(owner, type, id) {
        const row = await st.get.get(owner, type, id);
        return row ? { row, doc: JSON.parse(row.doc) } : null;
    }

    async function byRid(rid) {
        const row = await st.byRid.get(rid);
        return row ? { row, doc: JSON.parse(row.doc) } : null;
    }

    // A bounded candidate set, keyed by rid: SQL row order is not ranking order.
    async function byRids(rids) {
        const found = new Map();
        if (rids.length) {
            for (const row of await st.byRids.all(rids)) found.set(row.rid, { row, doc: JSON.parse(row.doc) });
        }
        return found;
    }

    /** Reconciliation page for an owner: (type, id, revision, deleted, hash) by insertion order. */
    async function ownerPage(owner, { type = null, after = 0, limit = 500 } = {}) {
        const rows = await st.ownerPage.all({ owner, type, after, limit: limit + 1 });
        const more = rows.length > limit;
        const page = rows.slice(0, limit);
        return {
            documents: page.map(r => ({
                type: r.type, id: r.id, revision: r.revision, deleted: Boolean(r.deleted),
                exposure: EXPOSURE_NAME[r.exposure], hash: r.hash, indexed_at: new Date(r.indexed_at).toISOString(),
            })),
            next_after: more && page.length ? page[page.length - 1].rid : null,
        };
    }

    /**
     * Retire what an owner no longer lists, in one id range of one type. `keep` is every id in (after, through] the
     * owner still has; a live document in the range that is not in it is tombstoned at its stored revision, through
     * apply(), so the removal event, the removal feed and the CDN purge are the same as a DELETE's.
     *
     * A source outage must never empty the index, so this only ever acts on what the owner named:
     *   - a document indexed after `asOf` (the moment the owner began reading its catalog) is newer than the list
     *     and stays;
     *   - more than `maxRetire` to retire refuses the whole call and changes nothing (a half-read catalog);
     *   - each tombstone locks and re-reads the row first: one revised or retired meanwhile, even by a reconcile running
     *     at the same moment, is left alone.
     * One transaction: either every retirement and its events commit, or none does.
     * → { refused: 'too_many', would_retire } | { retired: [{ id, revision }], newer, missing, kept }
     */
    async function reconcileRange(owner, type, { after = null, through = null, keep, asOf, maxRetire, dryRun = false, traceId = null }) {
        return await db.tx(async () => {
            const p = { owner, type, after, through, keep, as_of: asOf };
            const c = await st.rangeUnlisted.get(p);
            const live = new Set((await st.rangeListedLive.all(p)).map((r) => r.id));
            const report = { newer: Number(c.newer), missing: keep.filter((id) => !live.has(id)), kept: live.size };
            const due = Number(c.due);
            const list = async (limit) => (await st.rangeDue.all({ ...p, limit })).map((r) => ({ id: r.id, revision: Number(r.revision) }));
            if (dryRun) return { ...report, would_retire: due, retired: await list(DRY_RUN_LIST), dry_run: true };
            if (due > maxRetire) return { refused: 'too_many', would_retire: due, ...report };
            const retired = [];
            // In id order, so two reconciles of overlapping ranges take the row locks in the same order.
            for (const r of await list(maxRetire)) {
                const cur = await st.lockRow.get(owner, type, r.id);
                if (!cur || cur.deleted || Number(cur.revision) !== Number(r.revision) || Number(cur.indexed_at) > asOf) {
                    report.newer++;
                    continue;
                }
                const out = await apply({ owner, type, id: r.id, revision: Number(cur.revision), deleted: true }, { via: 'reconcile', traceId });
                if (out.outcome === 'applied') retired.push({ id: r.id, revision: Number(cur.revision) });
            }
            return { ...report, retired };
        });
    }

    async function counts() {
        const c = await st.counts.get();
        return {
            total: c.total || 0, tombstones: c.tombstones || 0, public_listed: c.public_listed || 0,
            public_unlisted: c.public_unlisted || 0, restricted: c.restricted || 0,
        };
    }

    /** The newest content time among the public, indexable documents, ISO 8601, or null on an empty
     *  index. This is what the sitemap's front-page lastmod is: a real time from the data, not now(). */
    async function newestPublic() {
        const row = await st.newestPublic.get();
        return row && row.lastmod ? String(row.lastmod) : null;
    }

    /** The public, listed documents by owner and type, most first: what the front page says the index holds. */
    async function publicCoverage() {
        return (await st.coverage.all()).map((r) => ({ owner: String(r.owner), type: String(r.type), n: Number(r.n) }));
    }

    /** How many public, listed documents were indexed (added or revised) after `sinceMs`. */
    async function publicIndexedSince(sinceMs) {
        const row = await st.indexedSince.get(sinceMs);
        return row ? Number(row.n) : 0;
    }

    return { apply, remove, get, byRid, byRids, ownerPage, reconcileRange, counts, newestPublic, publicCoverage, publicIndexedSince, EXPOSURE_NAME };
}

module.exports = { createStore, EXPOSURE_NAME };
