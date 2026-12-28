'use strict';
/**
 * The removal purge queue: Search's own consumer of its search.document.removed decisions.
 *
 * Every change that lowers a document's exposure (store.js announce()) records, in the same
 * transaction as the index change and the outbox event:
 *
 *   removals     one row per removal: the feed products read to drop the document from their own
 *                caches and sitemaps (GET /api/v1/owners/:owner/removals, owner token). Products
 *                own their pages, so Search tells them rather than reaching into them.
 *   cdn_purges   one row per URL to purge from Cloudflare's cache: the canonical URL the document
 *                had while it was public, plus the configured related paths on the same host
 *                (the product's sitemap by default). Written only when CLOUDFLARE_PURGE_TOKEN is
 *                set; without it the CDN side is inert and nothing is queued.
 *
 * The purger (createPurger) posts pending URLs to the Cloudflare API, grouped by zone, at most
 * 30 per call (POST /zones/:zone/purge_cache { files }), with backoff on 429/5xx/network errors,
 * permanent failure after MAX_ATTEMPTS or a 4xx refusal (a refused batch is retried one URL at a
 * time so one bad URL cannot sink the others). The token is sent only in the Authorization
 * header and never stored or logged.
 */

const BACKOFF_MS = [2000, 10000, 60000, 300000, 900000, 1800000, 3600000];
const MAX_ATTEMPTS = 8;
const FILES_PER_CALL = 30;
const DETAIL_MAX = 300;

/**
 * How long the finished totals (purged, failed, skipped) are kept between reads. The full
 * GROUP BY over cdn_purges took 52 ms and ran 242,948 times from 11-18 to 12-28 (334,210 rows),
 * asked by /api/ready and every /metrics scrape. Finished rows only ever grow, so the full count is
 * read once per 10 minutes in production, in one statement so a purge finishing meanwhile is
 * counted once; inside the window the pending count is read every time from the pending-only
 * index. Every call elsewhere (tests read their own writes).
 */
const FINISHED_MS = process.env.NODE_ENV === 'production' ? 600_000 : 0;

/** The zone a URL belongs to: exact host or a parent domain in the map, longest first. */
function zoneFor(url, zones) {
    let u;
    try { u = new URL(url); } catch { return null; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    const host = u.hostname.toLowerCase();
    for (const z of zones) {
        if (host === z.host || host.endsWith(`.${z.host}`)) return z.zoneId;
    }
    return null;
}

/** The canonical URL plus the related paths on its host, without fragments, de-duplicated. */
function purgeUrls(canonicalUrl, relatedPaths) {
    let u;
    try { u = new URL(canonicalUrl); } catch { return []; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return [];
    u.hash = '';
    const out = [u.toString()];
    for (const p of relatedPaths) out.push(`${u.origin}${p}`);
    return [...new Set(out)];
}

function createPurgeQueue(db, { config, now = () => Date.now(), finishedKeepMs = FINISHED_MS }) {
    const cdnOn = Boolean(config.cloudflareToken);
    const st = {
        insRemoval: db.prepare(`INSERT INTO removals (event_id, owner, type, id, revision, reason, previous_exposure, exposure, canonical_url, at)
            VALUES (@event_id, @owner, @type, @id, @revision, @reason, @previous_exposure, @exposure, @canonical_url, @at) RETURNING seq`),
        insPurge: db.prepare(`INSERT INTO cdn_purges (removal_seq, zone_id, url, state, detail, created_at, done_at)
            VALUES (@removal_seq, @zone_id, @url, @state, @detail, @created_at, @done_at)
            ON CONFLICT (zone_id, url) WHERE state = 'pending' DO NOTHING`),
        ownerFeed: db.prepare('SELECT * FROM removals WHERE owner = ? AND seq > ? ORDER BY seq LIMIT ?'),
        // Matches the predicate of idx_cdn_purges_pending: an index-only count, never the table.
        pendingCount: db.prepare("SELECT COUNT(*) AS n FROM cdn_purges WHERE state = 'pending'"),
        // Every state from one statement, so one snapshot: a purge going pending → finished counts once.
        allCounts: db.prepare('SELECT state, COUNT(*) AS n FROM cdn_purges GROUP BY state'),
        purgesFor: db.prepare('SELECT * FROM cdn_purges WHERE removal_seq = ? ORDER BY seq'),
    };

    /**
     * Record one removal (the payload of the search.document.removed event). Must run inside the
     * transaction that made the change, like the outbox.
     */
    async function record(eventId, p) {
        if (!db.inTransaction()) throw new Error('purge.record() must run inside the transaction that makes the change');
        const at = now();
        const removalSeq = Number((await st.insRemoval.run({
            event_id: eventId, owner: p.owner, type: p.type, id: p.id, revision: p.revision, reason: p.reason,
            previous_exposure: p.previous_exposure, exposure: p.exposure, canonical_url: p.canonical_url || null, at,
        })).lastInsertRowid);
        if (!cdnOn || !p.canonical_url) return removalSeq;
        for (const url of purgeUrls(p.canonical_url, config.relatedPaths)) {
            const zoneId = zoneFor(url, config.zones);
            await st.insPurge.run({
                removal_seq: removalSeq, zone_id: zoneId, url,
                state: zoneId ? 'pending' : 'skipped',
                detail: zoneId ? null : 'no Cloudflare zone configured for this host (CLOUDFLARE_ZONE_IDS)',
                created_at: at, done_at: zoneId ? null : at,
            });
        }
        return removalSeq;
    }

    /** The owner's removal feed, oldest first after a cursor. */
    async function ownerFeed(owner, { after = 0, limit = 200 } = {}) {
        const rows = await st.ownerFeed.all(owner, after, limit);
        return {
            removals: rows.map(r => ({
                seq: r.seq, event_id: r.event_id, type: r.type, id: r.id, revision: r.revision, reason: r.reason,
                previous_exposure: r.previous_exposure, exposure: r.exposure, canonical_url: r.canonical_url,
                at: new Date(r.at).toISOString(),
            })),
            next_after: rows.length ? rows[rows.length - 1].seq : null,
        };
    }

    async function allCounts() {
        const out = { pending: 0, purged: 0, failed: 0, skipped: 0 };
        for (const r of await st.allCounts.all()) out[r.state] = Number(r.n);
        return out;
    }

    // The kept full count ({ at, value }), or the one in flight ({ at, pending }) that callers at the
    // same moment share. A fresh answer takes pending and the finished totals from that one statement:
    // two statements would count a purge that finished between them twice (pending, then finished).
    let hold = null;
    function fullCount() {
        const at = now();
        const pending = Promise.resolve().then(allCounts);
        hold = { at, pending };
        return pending.then((value) => { if (hold && hold.pending === pending) hold = { at, value }; return value; },
            (err) => { if (hold && hold.pending === pending) hold = null; throw err; });
    }

    /**
     * { pending, purged, failed, skipped }. A fresh full count when none is kept (every call with
     * finishedKeepMs 0); inside the window, pending now and the finished totals of the kept count
     * (a purge finishing inside the window shows in the totals at the next full count). Each call
     * answers from the hold it chose: while it waits for pending, another call may start or finish
     * the next full count and replace `hold`.
     */
    async function cdnCounts() {
        if (!(finishedKeepMs > 0)) return allCounts();
        const kept = hold;
        if (kept && kept.pending) return { ...(await kept.pending) };
        if (kept && now() - kept.at < finishedKeepMs) {
            const { purged, failed, skipped } = kept.value;
            const p = await st.pendingCount.get();
            return { pending: Number(p.n), purged, failed, skipped };
        }
        return { ...(await fullCount()) };
    }

    return { record, ownerFeed, cdnCounts, purgesFor: async (seq) => await st.purgesFor.all(seq), cdnOn: () => cdnOn };
}

/**
 * createPurger({ db, config, fetchImpl?, log?, now? }) → { start, stop, flush, running }
 * Does nothing without config.cloudflareToken.
 */
function createPurger({ db, config, fetchImpl = globalThis.fetch, log = console, now = () => Date.now() }) {
    const token = config.cloudflareToken;
    const q = {
        due: db.prepare(`SELECT seq, zone_id, url, attempts FROM cdn_purges
            WHERE state = 'pending' AND next_attempt_at <= ? ORDER BY seq LIMIT ?`),
        purged: db.prepare("UPDATE cdn_purges SET state = 'purged', attempts = attempts + 1, detail = ?, done_at = ? WHERE seq = ?"),
        retry: db.prepare('UPDATE cdn_purges SET attempts = attempts + 1, next_attempt_at = ?, detail = ? WHERE seq = ?'),
        failed: db.prepare("UPDATE cdn_purges SET state = 'failed', attempts = attempts + 1, detail = ?, done_at = ? WHERE seq = ?"),
    };
    let timer = null;
    let flushing = null;

    const clip = (s) => (token ? String(s || '').split(token).join('[token]') : String(s || '')).slice(0, DETAIL_MAX);

    async function mark(rows, fn) { await db.tx(async () => { for (const r of rows) await fn(r); }); }

    async function retryOrFail(rows, detail) {
        await mark(rows, async (r) => {
            if (r.attempts + 1 >= MAX_ATTEMPTS) await q.failed.run(clip(`gave up after ${MAX_ATTEMPTS} attempts: ${detail}`), now(), r.seq);
            else await q.retry.run(now() + BACKOFF_MS[Math.min(r.attempts, BACKOFF_MS.length - 1)], clip(detail), r.seq);
        });
    }

    async function call(zoneId, urls) {
        const res = await fetchImpl(`${config.apiBase}/zones/${encodeURIComponent(zoneId)}/purge_cache`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ files: urls }),
            signal: AbortSignal.timeout(15000),
        });
        let body = null;
        try { body = await res.json(); } catch { body = null; }
        return { status: res.status, body };
    }

    /** → { purged, retrying, failed } for one zone's batch. */
    async function purgeBatch(zoneId, rows) {
        let r;
        try {
            r = await call(zoneId, rows.map(x => x.url));
        } catch (err) {
            await retryOrFail(rows, `network: ${err.message}`);
            return { purged: 0, retrying: rows.length, failed: 0 };
        }
        const errors = (r.body && Array.isArray(r.body.errors) ? r.body.errors : []).map(e => `${e.code}: ${e.message}`).join('; ');
        if (r.status >= 200 && r.status < 300 && r.body && r.body.success === true) {
            const id = r.body.result && r.body.result.id ? `cloudflare purge ${r.body.result.id}` : 'purged';
            await mark(rows, async x => await q.purged.run(clip(id), now(), x.seq));
            return { purged: rows.length, retrying: 0, failed: 0 };
        }
        if (r.status === 429 || r.status >= 500 || r.status === 408) {
            await retryOrFail(rows, `HTTP ${r.status} ${errors}`);
            return { purged: 0, retrying: rows.length, failed: 0 };
        }
        // Refused (bad URL, token without purge permission, unknown zone): isolate, then fail.
        if (rows.length > 1) {
            const total = { purged: 0, retrying: 0, failed: 0 };
            for (const row of rows) {
                const s = await purgeBatch(zoneId, [row]);
                total.purged += s.purged; total.retrying += s.retrying; total.failed += s.failed;
            }
            return total;
        }
        await mark(rows, async x => await q.failed.run(clip(`HTTP ${r.status} ${errors || 'refused'}`), now(), x.seq));
        log.warn(`[purge] Cloudflare refused a purge: HTTP ${r.status} ${clip(errors)}`);
        return { purged: 0, retrying: 0, failed: rows.length };
    }

    async function doFlush() {
        const total = { purged: 0, retrying: 0, failed: 0 };
        if (!token) return total;
        const rows = await q.due.all(now(), 200);
        const byZone = new Map();
        for (const r of rows) {
            if (!byZone.has(r.zone_id)) byZone.set(r.zone_id, []);
            byZone.get(r.zone_id).push(r);
        }
        for (const [zoneId, zoneRows] of byZone) {
            for (let i = 0; i < zoneRows.length; i += FILES_PER_CALL) {
                const s = await purgeBatch(zoneId, zoneRows.slice(i, i + FILES_PER_CALL));
                total.purged += s.purged; total.retrying += s.retrying; total.failed += s.failed;
            }
        }
        if (total.retrying) log.warn(`[purge] ${total.retrying} URL(s) not purged yet; will retry`);
        return total;
    }

    function flush() {
        if (!flushing) flushing = doFlush().finally(() => { flushing = null; });
        return flushing;
    }

    function start() {
        if (timer || !token) return;
        timer = setInterval(() => { flush().catch(err => log.warn(`[purge] ${err.message}`)); }, config.intervalMs);
        timer.unref?.();
    }

    function stop() {
        if (timer) clearInterval(timer);
        timer = null;
        return flushing || Promise.resolve();
    }

    return { start, stop, flush, running: () => Boolean(timer) };
}

module.exports = { createPurgeQueue, createPurger, zoneFor, purgeUrls, MAX_ATTEMPTS, FILES_PER_CALL, FINISHED_MS };
