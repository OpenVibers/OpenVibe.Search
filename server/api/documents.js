'use strict';
/**
 * Owner-side API (service token with search.document.write; a service writes and reads only the
 * documents it owns: svc:wiki → owner "wiki").
 *
 *   PUT    /api/v1/documents/:owner/:type/:id           upsert (search.index-document@1 body)
 *   DELETE /api/v1/documents/:owner/:type/:id?revision=  tombstone
 *   GET    /api/v1/owners/:owner/documents?type=&after=&limit=
 *                                                        reconciliation: (type, id, revision, deleted, hash)
 *   POST   /api/v1/owners/:owner/reconcile              retire live documents in an id range the owner no
 *                                                        longer lists { type, as_of, after_id, through_id, ids,
 *                                                        max_retire, dry_run }
 *   GET    /api/v1/owners/:owner/documents/:type/:id    the stored document + effective indexability
 *   GET    /api/v1/owners/:owner/rejections?after=      index-document events Search refused
 *   GET    /api/v1/owners/:owner/removals?after=&limit= documents that left results or public
 *                                                        delivery (server/purge.js): the owner drops
 *                                                        them from its caches and sitemaps
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { validate, effectiveIndexability } = require('../document');
const { CAPS } = require('../auth');

const OWNER_RE = /^[a-z][a-z0-9-]{1,39}$/;
const TYPE_RE = /^[a-z][a-z0-9_]{1,39}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:~-]{0,127}$/;
// POST /api/v1/owners/:owner/reconcile: ids per chunk, and how many one chunk may retire (default and most).
const RECONCILE_IDS_MAX = 1000;
const RECONCILE_RETIRE_DEFAULT = 100;
const RECONCILE_RETIRE_MAX = 500;

function validIdentity(p) {
    return OWNER_RE.test(p.owner) && TYPE_RE.test(p.type) && (p.id === undefined || ID_RE.test(p.id));
}

function outcomeResponse(res, ctx, r) {
    if (r.outcome === 'stale') {
        return http.sendProblem(res, 409, 'search.stale_revision', {
            detail: `revision ${r.revision} is older than the stored revision ${r.stored_revision}${r.deleted ? ' (tombstone)' : ''}`,
            ctx, extra: { stored_revision: r.stored_revision, deleted: r.deleted },
        });
    }
    if (r.outcome === 'conflict') {
        return http.sendProblem(res, 409, 'search.revision_conflict', {
            detail: `revision ${r.revision} is already indexed with different content; send a new revision`,
            ctx, extra: { stored_revision: r.stored_revision },
        });
    }
    return res.json(r);
}

function documentsRouter({ store, auth, db, outbox, purges, limits, now = () => Date.now() }) {
    const router = express.Router();
    const guard = auth.requireCap(CAPS.write);
    // Per-actor limits (server/actor-limits.js), by service principal; reconciliation reads take the
    // defaults. A direct indexer syncs its catalog in a burst (Tools: every tool on a first run), so
    // indexing keeps the default minute, but the hour is tighter: bulk content comes through Events
    // (search.index_document.*), not one PUT at a time.
    const index = { minute: 120, hour: 1200 };

    function ownerCheck(req, res) {
        const ctx = req.ov;
        if (!validIdentity(req.params)) {
            http.sendProblem(res, 400, 'search.bad_identity', { detail: 'owner, type or id is malformed', ctx });
            return false;
        }
        if (req.params.owner !== req.principal.service) {
            http.sendProblem(res, 403, 'search.not_owner', { detail: `svc:${req.principal.service} cannot write or read documents owned by ${req.params.owner}`, ctx });
            return false;
        }
        return true;
    }

    router.put('/api/v1/documents/:owner/:type/:id', guard, limits('search.document.index', index), async (req, res) => {
        const ctx = req.ov;
        if (!ownerCheck(req, res)) return;
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
        if (!body) return http.sendProblem(res, 400, 'search.bad_document', { detail: 'body must be an index document object', ctx });
        for (const k of ['owner', 'type', 'id']) {
            if (body[k] !== undefined && body[k] !== req.params[k]) {
                return http.sendProblem(res, 422, 'search.bad_document', { detail: `body ${k} does not match the path`, ctx });
            }
        }
        const doc = { ...body, owner: req.params.owner, type: req.params.type, id: req.params.id };
        const v = validate(doc);
        if (!v.valid) return http.sendProblem(res, 422, 'search.bad_document', { detail: 'document does not match search.index-document@1', ctx, errors: v.errors });
        const r = await store.apply(doc, { via: 'api', traceId: ctx.traceId });
        if (r.outcome === 'applied') outbox.kick().catch(() => {});
        return outcomeResponse(res, ctx, r);
    });

    router.delete('/api/v1/documents/:owner/:type/:id', guard, limits('search.document.remove', index), async (req, res) => {
        const ctx = req.ov;
        if (!ownerCheck(req, res)) return;
        let revision = null;
        if (req.query.revision !== undefined) {
            if (!/^\d{1,15}$/.test(String(req.query.revision))) return http.sendProblem(res, 400, 'search.bad_revision', { detail: 'revision must be a non-negative integer', ctx });
            revision = Number(req.query.revision);
        }
        const r = await store.remove(req.params.owner, req.params.type, req.params.id, { revision, via: 'api', traceId: ctx.traceId });
        if (r.outcome === 'applied') outbox.kick().catch(() => {});
        return outcomeResponse(res, ctx, r);
    });

    router.get('/api/v1/owners/:owner/documents', guard, limits('search.owner.documents'), async (req, res) => {
        const ctx = req.ov;
        if (!ownerCheck(req, res)) return;
        const type = req.query.type ? String(req.query.type) : null;
        if (type && !TYPE_RE.test(type)) return http.sendProblem(res, 400, 'search.bad_identity', { detail: 'type is malformed', ctx });
        const after = /^\d{1,15}$/.test(String(req.query.after || '')) ? Number(req.query.after) : 0;
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 1000);
        res.json({ owner: req.params.owner, ...await store.ownerPage(req.params.owner, { type, after, limit }) });
    });

    // Retire what the owner no longer has, one id range of one type at a time (store.reconcileRange). The owner walks
    // its catalog in id order (byte order) and sends each chunk's ids with the chunk's bounds; Search tombstones the
    // live documents in those bounds that the chunk does not list. Guards, so an outage is never a blanket removal:
    // an empty list for a whole type is refused, more than max_retire refuses the chunk, a document indexed after
    // as_of stays, and dry_run only reports.
    router.post('/api/v1/owners/:owner/reconcile', guard, limits('search.owner.reconcile', index), async (req, res, next) => { try {
        const ctx = req.ov;
        if (!ownerCheck(req, res)) return;
        const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
        const bad = (detail) => http.sendProblem(res, 422, 'search.bad_reconcile', { detail, ctx });
        if (typeof b.type !== 'string' || !TYPE_RE.test(b.type)) return bad('type is required and must be a document type');
        const bound = (v) => (v === undefined || v === null ? null : v);
        const after = bound(b.after_id);
        const through = bound(b.through_id);
        for (const v of [after, through]) if (v !== null && (typeof v !== 'string' || !ID_RE.test(v))) return bad('after_id and through_id must be document ids');
        if (after !== null && through !== null && after >= through) return bad('after_id must sort before through_id');
        if (!Array.isArray(b.ids) || b.ids.length > RECONCILE_IDS_MAX) return bad(`ids must be a list of at most ${RECONCILE_IDS_MAX} document ids`);
        const keep = [...new Set(b.ids)];
        for (const id of keep) {
            if (typeof id !== 'string' || !ID_RE.test(id)) return bad('every id must be a document id');
            if ((after !== null && id <= after) || (through !== null && id > through)) return bad(`id ${id} is outside (after_id, through_id]`);
        }
        const asOf = typeof b.as_of === 'string' ? Date.parse(b.as_of) : NaN;
        if (!Number.isFinite(asOf)) return bad('as_of is required: the time the catalog read began (ISO 8601)');
        if (asOf > now()) return bad('as_of is in the future');
        let maxRetire = RECONCILE_RETIRE_DEFAULT;
        if (b.max_retire !== undefined) {
            if (!Number.isInteger(b.max_retire) || b.max_retire < 1 || b.max_retire > RECONCILE_RETIRE_MAX) return bad(`max_retire must be 1 to ${RECONCILE_RETIRE_MAX}`);
            maxRetire = b.max_retire;
        }
        // A caller asking for a report must never get a removal: anything but a boolean is refused, not read as false.
        if (b.dry_run !== undefined && typeof b.dry_run !== 'boolean') return bad('dry_run must be true or false');
        const dryRun = b.dry_run === true;
        if (!keep.length && after === null && through === null && !dryRun) {
            return http.sendProblem(res, 409, 'search.reconcile_empty', {
                detail: 'an empty list for a whole type looks like a source outage, so nothing was retired; delete documents one by one, or send bounds', ctx,
            });
        }
        const r = await store.reconcileRange(req.params.owner, b.type, { after, through, keep, asOf, maxRetire, dryRun, traceId: ctx.traceId });
        if (r.refused) {
            return http.sendProblem(res, 409, 'search.reconcile_too_many', {
                detail: `${r.would_retire} document(s) would be retired, more than max_retire ${maxRetire}; nothing was retired`, ctx,
                extra: { would_retire: r.would_retire, max_retire: maxRetire },
            });
        }
        if (r.retired.length && !dryRun) outbox.kick().catch(() => {});
        res.json({
            owner: req.params.owner, type: b.type, after_id: after, through_id: through, as_of: new Date(asOf).toISOString(),
            dry_run: dryRun, listed: keep.length, kept: r.kept, newer: r.newer,
            retired: r.retired, ...(dryRun ? { would_retire: r.would_retire } : {}), missing: r.missing,
        });
    } catch (err) { return next(err); } });

    router.get('/api/v1/owners/:owner/documents/:type/:id', guard, limits('search.owner.document'), async (req, res) => {
        const ctx = req.ov;
        if (!ownerCheck(req, res)) return;
        const found = await store.get(req.params.owner, req.params.type, req.params.id);
        if (!found) return http.sendProblem(res, 404, 'search.not_found', { detail: 'no such document', ctx });
        res.json({
            document: found.doc,
            effective_indexability: effectiveIndexability(found.doc),
            exposure: store.EXPOSURE_NAME[found.row.exposure],
            via: found.row.via,
            event_id: found.row.event_id,
            indexed_at: new Date(found.row.indexed_at).toISOString(),
        });
    });

    router.get('/api/v1/owners/:owner/rejections', guard, limits('search.owner.rejections'), async (req, res) => {
        if (!ownerCheck(req, res)) return;
        const after = /^\d{1,15}$/.test(String(req.query.after || '')) ? Number(req.query.after) : 0;
        const rows = await db.prepare('SELECT * FROM ingest_rejections WHERE owner = ? AND seq > ? ORDER BY seq LIMIT 200').all(req.params.owner, after);
        res.json({
            rejections: rows.map(r => ({
                seq: r.seq, event_id: r.event_id, event_type: r.event_type, type: r.type, id: r.id, revision: r.revision,
                code: r.code, detail: r.detail, at: new Date(r.at).toISOString(),
            })),
            next_after: rows.length ? rows[rows.length - 1].seq : null,
        });
    });

    router.get('/api/v1/owners/:owner/removals', guard, limits('search.owner.removals'), async (req, res) => {
        if (!ownerCheck(req, res)) return;
        const after = /^\d{1,15}$/.test(String(req.query.after || '')) ? Number(req.query.after) : 0;
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 1000);
        res.json({ owner: req.params.owner, ...await purges.ownerFeed(req.params.owner, { after, limit }) });
    });

    return router;
}

module.exports = { documentsRouter, OWNER_RE, TYPE_RE, ID_RE };
