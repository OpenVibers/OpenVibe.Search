'use strict';
/**
 * The embedding job (SF-2): keeps search_embeddings in step with the public documents table.
 *
 * It is a job loop in the codebase's style (createPurger/createSavedNotifier): start() puts an unref'd
 * timer on the process, tick() is one pass (overlapping calls share it), stop() clears it and waits.
 * A transactional queue of document ids supplies the next public documents whose vector is missing or
 * stale. A periodic metadata-only comparison repairs missed work; idle ticks read no document bodies. It embeds up
 * to 32 at a time — title + summary + body, cut to 2 000 characters — through OpenVibe.AI, and stores each vector under the documents table's identity (owner, type, id).
 *
 * It is off when SEARCH_EMBED=0, under the restore-drill flag (SEARCH_DRILL=1), or when AI is not
 * configured. Selects only public, published documents; a withdrawn or changed document cannot receive an
 * in-flight result, and nearest() never serves stale vectors for nonpublic rows. At most SEARCH_EMBED_PER_MIN
 * documents are embedded per rolling minute. A failed AI call stores nothing and backs off
 * exponentially (2 s .. 1 h); the documents stay pending and are retried after the delay.
 *
 * createEmbedder({ db, vectors, embeddings, config, now?, log? }) -> { start, stop, tick, state, running }
 */
const { createEmbeddingQueue } = require('./embed-queue');

const BATCH_SIZE = 32;
const MAX_CHARS = 2000;
const BACKOFF_MS = [2000, 10000, 60000, 300000, 900000, 1800000, 3600000];

/** Why the job is off, or null when it may run. `embeddings.available()` is synchronous by contract. */
function disabledReason(config, embeddings) {
    const embed = config.embed || {};
    if (!embed.enabled) return 'off (SEARCH_EMBED=0)';
    if (config.drill) return 'off (SEARCH_DRILL=1)';
    let state;
    try { state = embeddings && embeddings.available ? embeddings.available() : { configured: false, reason: 'no embedding client' }; } catch { state = { configured: false, reason: 'embedding client unavailable' }; }
    if (!state.configured) return `off (${state.reason || 'AI is not configured'})`;
    return null;
}

/** The text one document contributes: title + summary + body, cut to 2 000 characters. */
function embeddingText(doc) {
    const d = typeof doc === 'string' ? JSON.parse(doc) : (doc || {});
    return [d.title, d.summary, d.body].filter((x) => typeof x === 'string' && x.length).join('\n').slice(0, MAX_CHARS);
}

function createEmbedder({ db, vectors, embeddings, config, now = () => Date.now(), log = console }) {
    const embed = config.embed || {};
    const perMinute = Math.max(1, Number(embed.perMinute) || 120);
    const intervalMs = Math.max(1000, Number(embed.intervalMs) || 60000);
    const off = disabledReason(config, embeddings);
    const queue = createEmbeddingQueue({ db, vectors, now });

    let timer = null;
    let ticking = null;
    let failures = 0;
    let nextTryAt = 0;
    let windowStart = now();
    let usedThisWindow = 0;

    function budgetLeft() {
        const at = now();
        if (at - windowStart >= 60000) { windowStart = at; usedThisWindow = 0; }
        return Math.max(0, perMinute - usedThisWindow);
    }

    function backoff(error) {
        failures++;
        nextTryAt = now() + BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)];
        log.warn(`[embed] ${error}; retrying in ${Math.round((nextTryAt - now()) / 1000)}s`);
        return nextTryAt;
    }

    async function doTick({ repair = false } = {}) {
        if (off) return { skipped: off };
        if (now() < nextTryAt) return { backoff: true, retry_at: nextTryAt, failures };
        if (!vectors || typeof vectors.available !== 'function') return { skipped: 'no_vectors' };
        if (!await vectors.available()) return { skipped: 'no_vectors' };

        await queue.refresh({ force: repair });
        const sample = queue.config();
        let embedded = 0;
        let batches = 0;
        // Bound stale/finished candidate inspection too, even if it does not spend the AI budget.
        let inspected = 0;
        const status = async (extra = {}) => ({ embedded, batches, queued_pending: await queue.queued(), ...extra });
        while (inspected < perMinute) {
            const left = Math.min(budgetLeft(), perMinute - inspected);
            if (left <= 0) break;
            const candidates = await queue.next(Math.min(BATCH_SIZE, left), sample);
            if (!candidates.length) break;
            inspected += candidates.length;
            const rows = candidates.filter(r => r.doc != null);
            const output = new Map();
            if (rows.length) {
                const r = await embeddings.embed(rows.map(row => embeddingText(row.doc)));
                usedThisWindow += rows.length;
                if (!r || !r.ok) {
                    const error = (r && r.error) || 'AI did not answer';
                    return status({ failed: 1, error, retry_at: backoff(error) });
                }
                const vectorsOut = r.vectors || [];
                if (vectorsOut.length !== rows.length || vectorsOut.some(v => !Array.isArray(v) || v.length !== sample.dim)) {
                    return status({ failed: 1, error: 'invalid vectors', retry_at: backoff(`AI answered ${vectorsOut.length} vector(s) of the wrong dimension`) });
                }
                for (let i = 0; i < rows.length; i++) output.set(String(rows[i].rid), vectorsOut[i]);
                failures = 0;
                nextTryAt = 0;
                batches++;
            }
            embedded += await queue.finish(candidates, output, sample, new Date(now()).toISOString());
        }
        return status();
    }

    /** Exact dry-run counts, no AI and no queue/state writes (scripts/embed-backfill.js --dry). */
    async function plan() {
        if (off) return { skipped: off };
        if (!vectors || typeof vectors.available !== 'function') return { skipped: 'no_vectors' };
        if (!await vectors.available()) return { skipped: 'no_vectors' };
        return queue.plan();
    }

    /** One pass (overlapping calls share it). */
    function tick(options) {
        if (!ticking) ticking = doTick(options).finally(() => { ticking = null; });
        return ticking;
    }

    function start() {
        if (timer || off) return;
        timer = setInterval(() => { tick().catch((err) => log.warn(`[embed] tick: ${err.message}`)); }, intervalMs);
        timer.unref?.();
    }

    function stop() {
        if (timer) clearInterval(timer);
        timer = null;
        return ticking ? ticking.catch(() => {}) : Promise.resolve();
    }

    return {
        start, stop, tick, plan,
        running: () => Boolean(timer),
        state: () => off || (timer ? 'running' : 'stopped'),
        failures: () => failures,
        nextTryAt: () => nextTryAt,
    };
}

module.exports = { createEmbedder, disabledReason, embeddingText, BATCH_SIZE, MAX_CHARS, BACKOFF_MS };
