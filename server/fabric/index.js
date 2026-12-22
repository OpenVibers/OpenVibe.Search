'use strict';
/**
 * The Search Fabric (capability search.fabric.query): one search over several scopes, routed the
 * cheapest way that answers.
 *
 *   network   Search's own index, permission-aware exactly as the query API (searcher.run)
 *   mine      the same search as the caller, keeping only what is not public
 *   web       the open index first, then paid/free AI providers in a ladder, cached per step
 *   news, images, video, products, people, places, code
 *             facets of the same index, narrowed to the owner/type Search actually holds
 *
 * Every scope runs in parallel and comes back grouped in the requested order; route.explain has one
 * row per step (what answered, from cache, or why it did not run) and route.cost_usd what the paid
 * steps cost. The query text is never part of the answer: a page renders results without writing it
 * into its HTML.
 */
const contracts = require('openvibe-contracts');
const { QueryError, UnavailableError } = require('../api/query');
const { cacheKey } = require('./cache');
const { hostOf, hostMatches, normalizeSite, validSite, SCOPED_INCOMPLETE, plainText, PRICE_USD, V2 } = require('./web');

const DEFAULT_SCOPES = ['network'];
const MAX_RESULTS = 100;
const MAX_EXPLAIN = 20;
const MAX_CITATIONS = 20;
const FRESHNESS_MS = { day: 86400000, week: 7 * 86400000, month: 30 * 86400000, year: 365 * 86400000 };
// In-process document visibility for the Search host's Markdown facade. A symbol property is ignored by JSON and
// the search.fabric-result@1 validator; it never leaves the process.
const RESULT_VISIBILITY = Symbol.for('openvibe.search.resultVisibility');
function withVisibility(result, visibility) {
    if (!result) return result;
    Object.defineProperty(result, RESULT_VISIBILITY, {
        value: visibility == null ? null : String(visibility), enumerable: false, configurable: true,
    });
    return result;
}

/**
 * Does the pinned search.fabric-result@1 already allow the semantic-ranking additions? The fields are
 * optional and additive (a contract diff is in the task's answer), but until Contracts ships them the
 * answer must stay valid: with the current schema they are left out, not sent and rejected.
 */
const FABRIC_RANK_FIELDS = (() => {
    try {
        const schema = contracts.schema('search.fabric-result@1');
        const explain = schema && schema.properties && schema.properties.route
            && schema.properties.route.properties && schema.properties.route.properties.explain;
        const item = explain && explain.items && explain.items.properties;
        const result = schema && schema.properties && schema.properties.results
            && schema.properties.results.items && schema.properties.results.items.properties;
        return {
            explainRanking: Boolean(item && item.ranking),
            explainReason: Boolean(item && item.reason),
            resultRanks: Boolean(result && result.ranks),
        };
    } catch {
        return { explainRanking: false, explainReason: false, resultRanks: false };
    }
})();

function withRanking(row, page) {
    const explain = page && page.explain;
    if (!explain) return row;
    if (FABRIC_RANK_FIELDS.explainRanking && explain.ranking) row.ranking = explain.ranking;
    if (FABRIC_RANK_FIELDS.explainReason && explain.reason) row.reason = explain.reason;
    return row;
}

/**
 * The vertical scopes and the document kinds Search actually indexes for them. A scope with no entry
 * (images and people today) has nothing to narrow yet and says so instead of guessing. Several
 * matchers are allowed where one product has two kinds (a recorded stream and an uploaded video).
 */
const VERTICALS = {
    news: [{ owner: 'news', type: 'story' }],
    video: [{ owner: 'live', type: 'vod' }, { owner: 'media-hub', type: 'video' }],
    products: [{ owner: 'reviews', type: 'entity' }],
    places: [{ owner: 'rent', type: 'city' }, { owner: 'rent', type: 'listing' }, { owner: 'reviews', type: 'entity' }],
    code: [{ owner: 'codes' }],
};

function clip(value, max) {
    return String(value == null ? '' : value).slice(0, max);
}

function msSince(start, now) {
    return Math.max(0, Math.round(now() - start));
}

/** URL identity for de-duplication: no #fragment and no trailing slash. */
function urlKey(url) {
    try {
        const u = new URL(String(url));
        u.hash = '';
        const s = u.toString();
        return s.endsWith('/') ? s.slice(0, -1) : s;
    } catch {
        const s = String(url).split('#')[0];
        return s.endsWith('/') ? s.slice(0, -1) : s;
    }
}

function isFresh(publishedAt, freshness, at) {
    const window = FRESHNESS_MS[freshness];
    if (!window || !publishedAt) return true;
    const t = Date.parse(publishedAt);
    return !Number.isFinite(t) || t >= at - window;
}

/** Who made it, by name (facets.author, Contracts 0.465.0), or null. */
function resultAuthor(facets) {
    const v = facets && typeof facets.author === 'string' ? facets.author.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    return v ? { name: v } : null;
}
/** How many saw it (facets.views, a whole number), or null. */
function resultViews(facets) {
    const n = facets ? Number(facets.views) : NaN;
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** A document's picture for its result: facets.image when it is an https address on openvibe.media, else null. */
function resultImage(facets) {
    const v = facets && typeof facets.image === 'string' ? facets.image : '';
    return /^https:\/\/openvibe\.media\/[^\s"'<>\\]{1,190}$/.test(v) ? v : null;
}

/** One document from Search's index as a fabric result. `scope` decides the group it belongs to. */
function documentResult(doc, scope) {
    if (!doc || !doc.canonical_url) return null;
    const url = clip(doc.canonical_url, 2048);
    const snippet = doc.snippet_html ? plainText(doc.snippet_html, 600)
        : doc.summary ? plainText(doc.summary, 600) : null;
    const site = hostOf(url);
    const out = {
        scope,
        kind: 'document',
        title: clip(doc.title || url, 300),
        url,
        snippet: snippet || null,
        site: site ? clip(site, 253) : null,
        // 12-15 (the owner on openvibe.video's related cards: "previews don't work"): the picture the owner sent as
        // facets.image (Live's recordings and clips first), only from OpenVibe.Media, which every site's CSP allows.
        image: resultImage(doc.facets),
        // 12-15 (the owner on the related cards: "add views + user details"): who made it and how many saw it, when the
        // owner sends them (Contracts 0.465.0).
        ...(resultAuthor(doc.facets) ? { author: resultAuthor(doc.facets) } : {}),
        ...(resultViews(doc.facets) != null ? { views: resultViews(doc.facets) } : {}),
        published_at: doc.published_at ? clip(doc.published_at, 40) : null,
        retrieved_at: null,
        provider: null,
        owner: doc.owner ? clip(doc.owner, 32) : null,
        type: doc.type ? clip(doc.type, 32) : null,
        id: doc.id ? clip(doc.id, 200) : null,
        score: null,
    };
    if (FABRIC_RANK_FIELDS.resultRanks && doc.ranks) out.ranks = doc.ranks;
    return withVisibility(out, doc.visibility || null);
}

/** An open-index document as a web page: it is in Search's index, but it cites like any web source. */
function openIndexResult(doc, at) {
    const r = documentResult(doc, 'web');
    if (!r) return null;
    return withVisibility({
        ...r,
        kind: 'page',
        retrieved_at: new Date(at).toISOString(),
        provider: 'open_index',
        owner: null, type: null, id: null,
    }, doc.visibility || null);
}

/** Cache TTLs by freshness: a day's news is stale in an hour, the week's in six, the rest in a day. */
function cacheTtl(freshness) {
    if (freshness === 'day') return 3600000;
    if (freshness === 'week') return 6 * 3600000;
    return 24 * 3600000;
}

function createFabric({ config, searcher, cache, web, db, now = () => Date.now(), log = console }) {
    const fabric = config.fabric || {};
    const st = {
        stat: db.prepare('SELECT calls, answered, ms_total FROM query_provider_stats WHERE day = ? AND provider = ?'),
        bump: db.prepare(`INSERT INTO query_provider_stats (day, provider, calls, answered, ms_total)
            VALUES (@day, @provider, 1, @answered, @ms_total)
            ON CONFLICT (day, provider) DO UPDATE SET
                calls = query_provider_stats.calls + 1,
                answered = query_provider_stats.answered + EXCLUDED.answered,
                ms_total = query_provider_stats.ms_total + EXCLUDED.ms_total`),
    };

    const day = () => new Date(now()).toISOString().slice(0, 10);
    const dailyCap = () => {
        const cap = Number(fabric.dailyCap);
        return Number.isFinite(cap) ? cap : 500;
    };

    async function providerStats(provider) {
        const row = await st.stat.get(day(), provider);
        return {
            calls: row ? Number(row.calls) : 0,
            answered: row ? Number(row.answered) : 0,
            ms_total: row ? Number(row.ms_total) : 0,
        };
    }

    /** One provider call: counted whether or not it answered; `answered` only when it returned results. */
    async function recordProvider(provider, r) {
        await st.bump.run({
            day: day(), provider,
            answered: r.ok && r.results.length ? 1 : 0,
            ms_total: Math.max(0, Math.round(Number(r.ms) || 0)),
        });
    }

    function networkFilters(requested) {
        const filters = { facets: [] };
        if (requested.owner) filters.owner = requested.owner;
        if (requested.type) filters.type = requested.type;
        if (requested.lang) filters.language = requested.lang;
        if (requested.site) filters.site = normalizeSite(requested.site);
        return filters;
    }

    function runNetwork({ q, viewer, limit, cursor, requested, noEmbed = false }) {
        return (async () => {
            const started = now();
            const page = await searcher.run({ text: q, filters: networkFilters(requested), viewer, limit, cursor, noEmbed });
            const results = [];
            for (const doc of page.results || []) {
                const r = documentResult(doc, 'network');
                if (r) results.push(r);
                if (results.length >= limit) break;
            }
            return {
                results,
                next_cursor: page.next_cursor || null,
                explain: [withRanking({ scope: 'network', step: 'index', ok: true, count: results.length, ms: msSince(started, now) }, page)],
            };
        })();
    }

    function runMine({ q, viewer, limit, cursor, requested, noEmbed = false }) {
        return (async () => {
            if (!viewer.subject) {
                return {
                    results: [], next_cursor: null,
                    explain: [{ scope: 'mine', step: 'index', ok: false, count: 0, skipped: 'needs a signed-in person' }],
                };
            }
            const started = now();
            const page = await searcher.run({ text: q, filters: { ...networkFilters(requested), mineOnly: true }, viewer, limit, cursor, noEmbed });
            const results = [];
            for (const doc of page.results || []) {
                // The scope is the caller's own private material; public hits are the network scope's.
                if (doc.visibility === 'public') continue;
                const r = documentResult(doc, 'mine');
                if (r) results.push(r);
                if (results.length >= limit) break;
            }
            return {
                results,
                next_cursor: page.next_cursor || null,
                explain: [withRanking({ scope: 'mine', step: 'index', ok: true, count: results.length, ms: msSince(started, now) }, page)],
            };
        })();
    }

    function runVertical({ scope, q, viewer, limit, requested = {}, noEmbed = false }) {
        const matchers = VERTICALS[scope];
        if (!matchers || !matchers.length) {
            return Promise.resolve({
                results: [], next_cursor: null,
                explain: [{ scope, step: 'index', ok: false, count: 0, skipped: 'not indexed yet' }],
            });
        }
        return (async () => {
            const started = now();
            const site = requested.site ? { site: normalizeSite(requested.site) } : {};
            const settled = await Promise.allSettled(matchers.map(async (m) => searcher.run({
                text: q, filters: { facets: [], ...m, ...site }, viewer, limit, noEmbed,
            })));
            const pages = settled.filter(entry => entry.status === 'fulfilled').map(entry => entry.value);
            const results = [];
            const seen = new Set();
            for (const page of pages) {
                for (const doc of page.results || []) {
                    const key = `${doc.owner}/${doc.type}/${doc.id}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    const r = documentResult(doc, scope);
                    if (r) results.push(r);
                    if (results.length >= limit) break;
                }
                if (results.length >= limit) break;
            }
            const ms = msSince(started, now);
            const explain = pages.length
                ? [withRanking({ scope, step: 'index', ok: true, count: results.length, ms }, pages[0])]
                : [];
            if (pages.length !== settled.length) {
                for (const entry of settled) if (entry.status === 'rejected') log.warn(`[fabric] ${scope} index read: ${entry.reason && entry.reason.message}`);
                explain.push({ scope, step: 'index', ok: false, count: 0, ms });
            }
            return { results, next_cursor: null, explain };
        })();
    }

    /** The web ladder and its merged, de-duplicated results (one explain row per step). */
    async function runWeb({ q, viewer, limit, freshness, site, depth, noEmbed = false }) {
        const explain = [];
        const merged = [];
        const seen = new Set();
        const siteNeedle = normalizeSite(site) || null;
        const threshold = Math.min(limit, 3);
        // standard stops climbing once earlier steps found enough; deep runs every step.
        const enough = () => depth !== 'deep' && merged.length >= threshold;
        const matchesSite = (r) => {
            if (!siteNeedle) return true;
            const host = hostOf(r && r.url);
            return hostMatches(host, siteNeedle);
        };

        function add(results) {
            const added = [];
            for (const r of results) {
                if (!r || !r.url) continue;
                if (!matchesSite(r)) continue;
                const key = urlKey(r.url);
                if (!key || seen.has(key)) continue;
                seen.add(key);
                added.push(r);
                merged.push(r);
            }
            return added;
        }

        function row(step, fields) {
            explain.push({ scope: 'web', step, ...fields });
        }

        // 1. OpenVibe's own open index: free and always first, for anonymous and signed-in callers alike.
        {
            const started = now();
            const owners = (Array.isArray(fabric.openIndexOwners) ? fabric.openIndexOwners : ['sources'])
                .filter((o) => typeof o === 'string' && o);
            const pages = await Promise.allSettled(owners.map(async (owner) => searcher.run({
                text: q, filters: { facets: [], owner, ...(siteNeedle ? { site: siteNeedle } : {}) }, viewer, limit, noEmbed,
            })));
            const stepResults = [];
            const at = now();
            let anyIndex = false;
            for (const page of pages) {
                if (page.status === 'rejected') {
                    // Keep other scopes and a healthy owner index when one read fails.
                    log.warn(`[fabric] open index read: ${page.reason && page.reason.message}`);
                    row('open_index', { ok: false, count: 0, ms: msSince(started, now) });
                    continue;
                }
                anyIndex = true;
                for (const doc of page.value.results || []) {
                    const r = openIndexResult(doc, at);
                    if (r && matchesSite(r)) stepResults.push(r);
                    if (stepResults.length >= limit) break;
                }
                if (stepResults.length >= limit) break;
            }
            const added = add(stepResults);
            if (anyIndex) row('open_index', { ok: true, count: added.length, ms: msSince(started, now) });
        }

        async function ladder(step, providers, { paid, v2 = false }) {
            const started = now();
            const skip = (why) => row(step, { ok: false, count: 0, skipped: why });
            if (enough()) return skip('earlier steps answered');

            // A cached answer costs nothing and is served to anyone the earlier steps did not satisfy.
            // Old scoped legacy entries can be uncapped/unspecified false empties. Keep completeness in the cache
            // identity without changing the DB format or letting hot/quick reads erase a coverage warning.
            const scopedLegacy = !v2 && siteNeedle;
            const key = cacheKey([q, 'web', scopedLegacy ? `${step}:scoped-v2` : step, freshness, site]);
            const partialKey = scopedLegacy ? cacheKey([q, 'web', `${step}:scoped-v2:partial`, freshness, site]) : null;
            let cached = null, incomplete = false;
            try {
                cached = await cache.get(key);
                if (!cached && partialKey) { cached = await cache.get(partialKey); incomplete = Boolean(cached); }
            } catch (err) { log.warn(`[fabric] cache read: ${err.message}`); }
            if (cached) {
                const results = (Array.isArray(cached.results) ? cached.results : []).map((r) => ({ ...r, scope: 'web' }));
                const added = add(results);
                return row(step, { ok: !incomplete, count: added.length, ms: msSince(started, now), cached: true, cost_usd: 0,
                    ...(incomplete ? { skipped: SCOPED_INCOMPLETE } : {}) });
            }

            if (depth === 'quick') return skip('quick search reads indexes only');
            if (paid && !(viewer.subject || viewer.kind === 'service')) return skip('paid providers need a signed-in person');
            if (fabric.web === false) return skip('web search is off');
            const availability = web.available();
            if (!availability.configured) return skip(availability.reason || 'not configured');
            if (paid) {
                const stats = await providerStats(step);
                if (stats.calls >= dailyCap()) return skip('daily cap reached');
            }

            // A site filter must not lose a valid host hit behind a provider's global top-`limit` cap. The v2 request
            // carries include_domains; legacy uses a site-scoped query and its actual maximum of 20.
            const providerLimit = siteNeedle ? Math.max(limit, 20) : limit;
            const r = v2
                ? await web.search(q, { depth, limit: providerLimit, site, freshness })
                : await web.research(q, { providers, limit: providerLimit, site });
            if (r.skipped) return skip(r.skipped);
            await recordProvider(step, r);
            const coverage = r.incomplete ? { skipped: SCOPED_INCOMPLETE } : {};
            if (!r.ok) return row(step, { ok: false, count: 0, ms: r.ms, ...(r.cost_usd ? { cost_usd: r.cost_usd } : {}), ...coverage });
            const results = r.results.filter((x) => matchesSite(x)).slice(0, limit);
            try {
                await cache.put(r.incomplete && partialKey ? partialKey : key, { scope: 'web', step, results, cost_usd: r.cost_usd }, cacheTtl(freshness));
            } catch (err) {
                log.warn(`[fabric] cache write: ${err.message}`);
            }
            const added = add(results);
            return row(step, { ok: !r.incomplete, count: added.length, ms: r.ms, cost_usd: r.cost_usd, ...coverage });
        }

        // Exchange search v2 first (several engines merged); DeepSeek's search only when it did not answer.
        await ladder('exchange', [], { paid: true, v2: true });
        // Search v2 already asks DeepSeek among its engines: when it answered, the separate DeepSeek step would pay for
        // the same engine twice, so even a deep search goes on to the free steps only.
        const v2Answered = explain.some((e) => e.step === 'exchange' && e.ok && e.count > 0);
        if (v2Answered && depth === 'deep') row('deepseek', { ok: false, count: 0, skipped: 'search v2 asked DeepSeek already' });
        else await ladder('deepseek', ['deepseek'], { paid: true });
        await ladder('wikipedia', ['wikipedia'], { paid: false });
        return { results: merged.slice(0, limit), next_cursor: null, explain };
    }

    /**
     * Answer one request. Validation, defaults and QueryError are the API's contract; this function
     * never throws for a scope the caller may not use (that is a route.explain row). UnavailableError: an
     * index read failed and no scope answered at all (an outage, never an empty 200).
     */
    async function query(body, viewer, options = {}) {
        viewer = viewer || { kind: 'anonymous', subject: null };
        const noEmbed = Boolean(options && options.noEmbed);
        const checked = contracts.validate('search.fabric-request@1', body);
        if (!checked.valid) {
            const first = checked.errors[0];
            const detail = first ? `${first.path === '/' ? '' : `${first.path}: `}${first.message}` : 'body does not match search.fabric-request@1';
            throw new QueryError('search.bad_query', detail);
        }

        const q = body.q;
        const scopes = body.scopes && body.scopes.length ? body.scopes : DEFAULT_SCOPES;
        const freshness = body.freshness || 'any';
        const depth = body.depth || 'standard';
        const limit = body.limit || 20;
        const cursor = body.cursor;
        if (body.filters?.site != null && !validSite(body.filters.site)) {
            throw new QueryError('search.bad_query', 'filters.site must name a host');
        }
        const site = normalizeSite(body.filters?.site) || null;
        const requested = { ...body.filters, ...(site ? { site } : {}) };
        const askedForAnswer = body.answer === true;

        const runs = await Promise.allSettled(scopes.map(async (scope) => {
            if (scope === 'network') return runNetwork({ q, viewer, limit, cursor, requested, noEmbed });
            if (scope === 'mine') return runMine({ q, viewer, limit, cursor, requested, noEmbed });
            if (scope === 'web') return runWeb({ q, viewer, limit, freshness, site, depth, noEmbed });
            return runVertical({ scope, q, viewer, limit, requested, noEmbed });
        }));

        let results = [];
        let explain = [];
        const cursors = {};
        for (let i = 0; i < scopes.length; i++) {
            const entry = runs[i];
            if (entry.status === 'rejected') {
                if (entry.reason instanceof QueryError) throw entry.reason;
                log.warn(`[fabric] ${scopes[i]} index read: ${entry.reason && entry.reason.message}`);
                explain.push({ scope: scopes[i], step: 'index', ok: false, count: 0 });
                continue;
            }
            const run = entry.value;
            results.push(...run.results);
            explain.push(...run.explain);
            if (run.next_cursor) cursors[scopes[i]] = run.next_cursor;
        }

        // Freshness is a property of the result, whichever scope found it; a site filter narrows results to that host
        // (the web ladder already scopes by host, and the network scope's per-site facade relies on this too).
        const at = now();
        if (freshness !== 'any') results = results.filter((r) => isFresh(r.published_at, freshness, at));
        if (site) results = results.filter((r) => hostMatches(hostOf(r.url), site));
        results = results.slice(0, MAX_RESULTS);

        const groups = {};
        for (const scope of scopes) groups[scope] = results.filter((r) => r.scope === scope).length;

        // A failed index read keeps the healthy scopes' hits (a partial answer, its row ok: false). But when an index
        // read failed and nothing else answered (no step ok, nothing found), the empty list is an outage, not "no
        // matches": every caller must be able to tell the two apart, so the fabric throws as it did before.
        const indexFailed = explain.some((e) => (e.step === 'index' || e.step === 'open_index') && e.ok === false && !e.skipped);
        const answered = results.length > 0 || explain.some((e) => e.ok === true || Number(e.count) > 0);
        if (indexFailed && !answered) {
            throw new UnavailableError('the search index is temporarily unavailable', {
                results: [], groups, route: { explain: explain.slice(0, MAX_EXPLAIN) },
            });
        }

        if (askedForAnswer) {
            explain.push({ scope: scopes[0], step: 'answer', ok: false, skipped: 'answers are not on yet' });
        }

        const citations = results.filter((r) => r.scope === 'web').slice(0, MAX_CITATIONS).map((r, i) => ({
            n: i + 1,
            url: r.url,
            title: r.title,
            provider: r.provider,
            retrieved_at: r.retrieved_at,
        }));

        const cost_usd = explain.reduce((sum, r) => sum + (Number(r.cost_usd) || 0), 0);
        const answer = {
            results,
            groups,
            answer: null,
            citations,
            route: { explain: explain.slice(0, MAX_EXPLAIN), cost_usd },
            next_cursor: scopes.length === 1 && (scopes[0] === 'network' || scopes[0] === 'mine')
                ? (cursors[scopes[0]] || null)
                : null,
        };

        // Development and tests catch a schema drift before it ships; production keeps answering.
        if (!config.isProduction) {
            const valid = contracts.validate('search.fabric-result@1', answer);
            if (!valid.valid) {
                const first = valid.errors[0];
                log.error(`[fabric] answer violates search.fabric-result@1: ${first ? `${first.path} ${first.message}` : 'unknown'}`);
            }
        }
        return answer;
    }

    /** GET /api/v1/query/providers: the ladder's offers, with today's paid-provider usage. */
    async function providers() {
        const checkedAt = new Date(now()).toISOString();
        const stats = await providerStats('deepseek');
        const v2 = await providerStats('exchange');
        const cap = dailyCap();
        const availability = web.available();
        const off = !availability.configured ? availability.reason : fabric.web === false ? 'web search is off' : null;
        const reason = off || (stats.calls >= cap ? 'daily cap reached' : null);
        const v2Reason = off || (v2.calls >= cap ? 'daily cap reached' : null);
        return [
            {
                provider: 'open_index', scopes: ['web'], price_usd_per_call: 0,
                independent_index: true, available: true, checked_at: checkedAt,
            },
            {
                provider: 'exchange', scopes: ['web'], price_usd_per_call: V2.standard.maxUsd,
                independent_index: false, available: !v2Reason, reason: v2Reason || null,
                daily_cap: cap, used_today: v2.calls,
                latency_ms_p50: v2.calls ? Math.round(v2.ms_total / v2.calls) : null,
                answered_rate: v2.calls ? v2.answered / v2.calls : null,
                terms_url: 'https://openvibe.exchange/search',
                checked_at: checkedAt,
            },
            {
                provider: 'deepseek', scopes: ['web', 'news'], price_usd_per_call: PRICE_USD,
                independent_index: false, available: !reason, reason: reason || null,
                daily_cap: cap, used_today: stats.calls,
                latency_ms_p50: stats.calls ? Math.round(stats.ms_total / stats.calls) : null,
                answered_rate: stats.calls ? stats.answered / stats.calls : null,
                terms_url: 'https://api-docs.deepseek.com/guides/search',
                checked_at: checkedAt,
            },
            {
                provider: 'wikipedia', scopes: ['web'], price_usd_per_call: 0,
                independent_index: true, available: true,
                terms_url: 'https://foundation.wikimedia.org/wiki/Policy:Terms_of_Use',
                checked_at: checkedAt,
            },
        ];
    }

    return { query, providers };
}

module.exports = { createFabric, VERTICALS, urlKey, cacheTtl, RESULT_VISIBILITY, withVisibility };
