'use strict';
/**
 * Search engine: PostgreSQL full-text search in the service's own database (ADR-035; the engine docs/adr-engine.md
 * chose, with the same interface and the same guarantees).
 *
 * One table, search_fts, split by audience so an anonymous query never touches, ranks against or counts anything but
 * public listed documents:
 *
 *   audience 3  documents with exposure public_listed (public, published, indexable)
 *   audience 1  documents with exposure restricted (unlisted/members/private, published)
 *
 * Drafts, unpublished, deleted and public-noindex documents have no row, so no query can reach them. Every query is
 * also filtered by `documents.exposure` and, for restricted rows, by the viewer's ACL keys (doc_acl) in the same SQL:
 * visibility is decided before anything is ranked, counted, snippeted or suggested.
 *
 * Text is folded before it is indexed or queried (NFKD, combining marks removed), split into runs of letters and
 * digits and tokenized by the `simple` configuration (lower case, no stemming, no stop words): the index and every
 * query see the same text. Title, summary and body weigh 10, 4 and 1 (tsvector weights A, B, C), with the freshness
 * boost described below. The owner and type are not text fields (a word that equals an owner is not a match), and a
 * ranking tier puts a site's own records first, then title matches, then summary-only, then body-only ones
 * (server/ranking.js). Every function here is async; put and remove run inside the store's transaction (ambient).
 * Nothing outside this file writes SQL against search_fts.
 */
const { EXPOSURE } = require('../document');
const { fold, words, siteOnlyQuery, siteUrlPattern, isQuestion, FIELD_FACTORS, TITLE_WORDS_MAX } = require('../ranking');
const FIELD = Object.fromEntries(FIELD_FACTORS);

const CONFIG = 'simple';
const WEIGHTS = '{0.1, 0.1, 0.4, 1.0}';   // D, C body, B summary, A title: ts_rank weights 1 / 4 / 10
const MARK_OPEN = '\u0001';
const MARK_CLOSE = '\u0002';
const HEADLINE = `StartSel=${MARK_OPEN}, StopSel=${MARK_CLOSE}, MaxWords=16, MinWords=8, ShortWord=0, MaxFragments=1, FragmentDelimiter=" … "`;

const DAY_MS = 24 * 3600 * 1000;

/**
 * The filter predicate shared by the full-text engine and the vector store (alias d = documents).
 * Filters never change visibility; the caller adds that. `since` is internal (saved searches).
 */
function filterClause(filters, params) {
    const parts = [];
    if (filters.owner) { parts.push('d.owner = @f_owner'); params.f_owner = filters.owner; }
    if (filters.type) { parts.push('d.type = @f_type'); params.f_type = filters.type; }
    if (filters.language) { parts.push('d.language = @f_lang'); params.f_lang = filters.language; }
    if (filters.site) {
        const site = String(filters.site).toLowerCase().replace(/^www\./, '');
        if (site) {
            params.f_site = site;
            // Root URLs with a query (?campaign=...) have no '/' after the host: stop at /, :, ? or #.
            const host = `lower(substring(d.canonical_url from '^[A-Za-z][A-Za-z0-9+.-]*://([^/:?#]+)'))`;
            parts.push(`(${host} = @f_site OR right(${host}, length(@f_site) + 1) = '.' || @f_site)`);
        }
    }
    if (filters.mineOnly) parts.push("COALESCE(d.visibility, 'public') <> 'public'");
    // Internal only (saved-search notifications): documents indexed (a new revision) after `since`, epoch ms.
    if (filters.since != null) { parts.push('d.indexed_at > @f_since::bigint'); params.f_since = Number(filters.since); }
    (filters.facets || []).forEach(([key, values], i) => {
        params[`f_fk${i}`] = key;
        params[`f_fv${i}`] = values.map(String);
        parts.push(`EXISTS (SELECT 1 FROM doc_facets x WHERE x.rid = d.rid AND x.key = @f_fk${i} AND x.value = ANY(@f_fv${i}::text[]))`);
    });
    return parts.length ? ` AND ${parts.join(' AND ')}` : '';
}

/**
 * Freshness multiplier for a document dated `iso` at reference time `nowMs`:
 *
 *   1 + weight × 2^(−age_days / halfLifeDays)
 *
 * With the defaults (weight 1, half-life 30 days) a document published today counts ×2.0, one
 * 30 days old ×1.5, 60 days ×1.25, 90 days ×1.125, a year old ×1.0002: relevance still decides,
 * and between comparably relevant documents the newer one ranks first. A future date counts as
 * today; no date (or an unparsable one) counts ×1. Weight 0 turns the boost off. The SQL below
 * computes the same from search_fts.fresh_at.
 */
function freshnessBoost(iso, nowMs, halfLifeDays, weight) {
    if (!weight || !iso) return 1;
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return 1;
    const ageDays = Math.max(0, (nowMs - t) / DAY_MS);
    return 1 + weight * Math.pow(2, -ageDays / halfLifeDays);
}

function createEngine(db, { freshness = { weight: 1, halfLifeDays: 30 } } = {}) {
    const st = {
        del: db.prepare('DELETE FROM search_fts WHERE rid = ?'),
        ins: db.prepare(`INSERT INTO search_fts (rid, audience, fresh_at, title, summary, body, tsv)
                         VALUES (@rid, @audience, @fresh_at, @title, @summary, @body,
                                 setweight(to_tsvector('${CONFIG}', @f_title), 'A') || setweight(to_tsvector('${CONFIG}', @f_summary), 'B')
                                 || setweight(to_tsvector('${CONFIG}', @f_body), 'C'))`),
    };

    /** (Re)index one document according to its exposure. Call inside the store's transaction. */
    async function put(rid, doc, exposure) {
        await remove(rid);
        if (exposure !== EXPOSURE.public_listed && exposure !== EXPOSURE.restricted) return;
        const at = Date.parse(doc.published_at || doc.updated_at || '');
        const title = doc.title || '';
        const summary = doc.summary || '';
        const body = doc.body || '';
        await st.ins.run({
            rid, audience: exposure, fresh_at: Number.isFinite(at) ? at : null, title, summary, body,
            f_title: words(title), f_summary: words(summary), f_body: words(body),
        });
    }

    async function remove(rid) {
        await st.del.run(rid);
    }

    // ── SQL building ─────────────────────────────────────────

    /**
     * The ACL predicate for restricted rows (alias d). private: the viewer's subject is in
     * acl.subjects. members/unlisted: subject, group or entitlement match. Returns null when the
     * viewer has no subject (then the restricted branch is not queried at all).
     */
    function aclClause(viewer, params) {
        if (!viewer || !viewer.subject) return null;
        params.v_subject = viewer.subject;
        params.v_groups = (viewer.groups || []).map(String);
        params.v_ents = (viewer.entitlements || []).map(String);
        return `(
            (d.visibility = 'private' AND EXISTS (SELECT 1 FROM doc_acl a WHERE a.rid = d.rid AND a.kind = 's' AND a.value = @v_subject))
            OR (d.visibility IN ('members', 'unlisted') AND EXISTS (SELECT 1 FROM doc_acl a WHERE a.rid = d.rid AND (
                   (a.kind = 's' AND a.value = @v_subject)
                OR (a.kind = 'g' AND a.value = ANY(@v_groups::text[]))
                OR (a.kind = 'e' AND a.value = ANY(@v_ents::text[])))))
        )`;
    }

    /**
     * The visible, matching set as (rid, rank, importance, recency) rows. match = toMatch()'s query.
     * rank is minus the tier (site 10 + title 3 / summary 2 / body 1) and ts_rank times the freshness
     * boost at reference time `now` (ms), so lower ranks first and pages of one query (which carry
     * their first page's `now` in the cursor) rank against the same clock. The owner and type are not
     * in the tsvector: a word that only equals an owner never matches. Rows whose owner and title are
     * the same keep only the best-ranked one.
     *
     * A rank tie between records is broken by `importance`, then by `recency` (documents.sort_at =
     * updated_at, else published_at). Only Live publishes a signal, in facets the index already holds:
     * a live channel, then one with more followers (`followers`); for a VOD, its duration (Search is
     * not sent views). Every channel in the index has streamed at least once, because Live only
     * publishes a channel after its first stream. Other documents tie at importance 0, so their only
     * new tie-break is recency. `recency` is empty when freshness (weight 0) is off, which keeps that
     * mode's old index-order tie-break.
     */
    function matchedSet({ match, filters, viewer, now = Date.now() }, params) {
        params.match = tsquery(match);
        params.r_now = now;
        params.r_half = freshness.halfLifeDays;
        params.r_weight = freshness.weight;
        params.site_re = siteUrlPattern(match) || '';
        const where = filterClause(filters, params);
        const q = `to_tsquery('${CONFIG}', @match)`;
        const base = `ts_rank('${WEIGHTS}'::float4[], f.tsv, ${q}, 1)
            * CASE WHEN f.fresh_at IS NULL OR @r_weight::float8 = 0 THEN 1
                   ELSE 1 + @r_weight::float8 * power(2::float8, -(GREATEST(0, @r_now::bigint - f.fresh_at)::float8 / ${DAY_MS}) / @r_half::float8) END`;
        const title = `ts_rank('{0,0,0,1}'::float4[], f.tsv, ${q}, 0)`;
        const summary = `ts_rank('{0,0,0.4,0}'::float4[], f.tsv, ${q}, 0)`;
        const body = `ts_rank('{0,0.1,0,0}'::float4[], f.tsv, ${q}, 0)`;
        const site = `(@site_re::text <> '' AND d.canonical_url ~* @site_re)`;
        const field = `CASE WHEN ${title} > 0 THEN 3 WHEN ${summary} > 0 THEN 2 WHEN ${body} > 0 THEN 1 ELSE 0 END`;
        const tier = `(CASE WHEN ${site} THEN 10 ELSE 0 END + ${field})`;
        // A channel's title is its handle and its summary the service sentence; "thin" is normal for a
        // channel, not a quality signal, so the thin sink stays for the documents it was written for.
        const thin = `(d.type <> 'channel' AND char_length(btrim(f.title)) <= 24 AND char_length(btrim(f.summary)) <= 80)`;
        // Every channel's summary is Live's one sentence, "<name> streams on OpenVibe.Live."; matching
        // it says nothing about this channel. The body is the last stream titles, so the length-
        // normalized ts_rank makes a busier channel score *lower*. Inside the field tier those channels
        // are tied on relevance, and importance/recency decide. A channel whose title matches keeps
        // its score: that is a real match.
        const boilerplate = `(d.owner = 'live' AND d.type = 'channel' AND ${title} = 0 AND f.summary ~ ' streams on OpenVibe[.]Live[.]$')`;
        const relevance = `CASE WHEN ${boilerplate} THEN 0 ELSE ${base} END`;
        // Thin VODs sink below documents with a real title and summary inside the same tier; -2 is
        // larger than any base score (ts_rank × freshness < 2), so it decides before relevance does.
        // A question lifts an article half a tier: above the recordings that share its tier, below the next tier up,
        // so it is among the candidates the page ranks (ranking.js isQuestion).
        const answer = isQuestion(match) ? `CASE WHEN d.type = 'article' THEN 50 ELSE 0 END` : '0';
        // A relaxed query ranks by how much of it a document holds before the field tiers: the summed weights of
        // its words in the document (rare words weigh more), to one decimal (ranking.js coverage does the same).
        // Each word counts in its best field: the title (A) fully, the summary (B) 0.6, the body 0.3 (FIELD_FACTORS).
        const cover = match.any && match.weights ? `ROUND((${match.words.map((w, i) => {
            const wt = Number(match.weights[w]) || 0;
            params[`cwa_${i}`] = tsTerm(match, i, 'A');
            params[`cwb_${i}`] = tsTerm(match, i, 'B');
            params[`cw_${i}`] = tsTerm(match, i);
            return `CASE WHEN f.tsv @@ to_tsquery('${CONFIG}', @cwa_${i}) THEN ${wt * FIELD.title}
                         WHEN f.tsv @@ to_tsquery('${CONFIG}', @cwb_${i}) THEN ${wt * FIELD.summary}
                         WHEN f.tsv @@ to_tsquery('${CONFIG}', @cw_${i}) THEN ${wt * FIELD.body} ELSE 0 END`;
        }).join(' + ')})::numeric, 1)::float8` : '0';
        // Inside a tier, a title holding more of the query's words first (ranking.js titleWords): 10 a word, at most
        // TITLE_WORDS_MAX, under a question's 50 and over relevance (< 2).
        const titleCount = match.words.length > 1 ? `LEAST(${TITLE_WORDS_MAX}, ${match.words.map((_, i) => {
            params[`tw_${i}`] = tsTerm(match, i, 'A');
            return `(CASE WHEN f.tsv @@ to_tsquery('${CONFIG}', @tw_${i}) THEN 1 ELSE 0 END)`;
        }).join(' + ')})` : '0';
        const rank = `-(${cover} * 10000 + ${tier} * 100 + ${answer} + ${titleCount} * 10 + (${relevance}) + CASE WHEN ${thin} THEN -2 ELSE 0 END)`;
        const facetNumber = (key) => `(SELECT x.value::float8 FROM doc_facets x
            WHERE x.rid = d.rid AND x.key = '${key}' AND x.value ~ '^[0-9]+([.][0-9]+)?$'
            ORDER BY x.value LIMIT 1)`;
        const importance = `CASE
            WHEN d.owner = 'live' AND d.type = 'channel' THEN
                (CASE WHEN EXISTS (SELECT 1 FROM doc_facets x WHERE x.rid = d.rid AND x.key = 'live' AND x.value = 'true')
                      THEN 1000000 ELSE 0 END)
                + LEAST(COALESCE(${facetNumber('followers')}, 0), 999999)
            WHEN d.owner = 'live' AND d.type = 'vod' THEN LEAST(COALESCE(${facetNumber('duration_seconds')}, 0), 999999)
            ELSE 0 END`;
        const recency = `CASE WHEN @r_weight::float8 = 0 THEN '' ELSE d.sort_at END`;
        const select = `SELECT d.rid AS rid, d.owner AS owner, f.title AS title, ${rank} AS rank,
            ${importance} AS importance, ${recency} AS recency`;
        const branches = [`${select}
            FROM search_fts f JOIN documents d ON d.rid = f.rid
            WHERE f.audience = ${EXPOSURE.public_listed} AND f.tsv @@ ${q}
              AND d.exposure = ${EXPOSURE.public_listed} AND d.deleted = 0${where}`];
        const acl = aclClause(viewer, params);
        if (acl) {
            branches.push(`${select}
                FROM search_fts f JOIN documents d ON d.rid = f.rid
                WHERE f.audience = ${EXPOSURE.restricted} AND f.tsv @@ ${q}
                  AND d.exposure = ${EXPOSURE.restricted} AND d.deleted = 0${where} AND ${acl}`);
        }
        // "openvibe live"/"openvibe tools": the site's own records are candidates even when their text
        // does not repeat the site name (the Tools pages never do). They rank in the site tier below the
        // site records that do match the words; the window dedupe folds a document that is in both sets.
        if (params.site_re && siteOnlyQuery(match)) {
            branches.push(`${select}
                FROM search_fts f JOIN documents d ON d.rid = f.rid
                WHERE f.audience = ${EXPOSURE.public_listed} AND d.canonical_url ~* @site_re
                  AND d.exposure = ${EXPOSURE.public_listed} AND d.deleted = 0${where}`);
            if (acl) {
                branches.push(`${select}
                    FROM search_fts f JOIN documents d ON d.rid = f.rid
                    WHERE f.audience = ${EXPOSURE.restricted} AND d.canonical_url ~* @site_re
                      AND d.exposure = ${EXPOSURE.restricted} AND d.deleted = 0${where} AND ${acl}`);
            }
        }
        return `SELECT rid, rank, importance, recency FROM (
            SELECT m.rid, m.rank, m.importance, m.recency,
                   ROW_NUMBER() OVER (PARTITION BY m.owner, lower(btrim(m.title))
                                      ORDER BY m.rank, m.importance DESC, m.recency DESC, m.rid) AS rn
            FROM (${branches.join('\nUNION ALL\n')}) m
        ) x WHERE x.rn = 1`;
    }

    /** The visible set without a text query (browse). */
    function visibleSet({ filters, viewer }, params) {
        const where = filterClause(filters, params);
        const acl = aclClause(viewer, params);
        const vis = acl
            ? `(d.exposure = ${EXPOSURE.public_listed} OR (d.exposure = ${EXPOSURE.restricted} AND ${acl}))`
            : `d.exposure = ${EXPOSURE.public_listed}`;
        return `SELECT d.rid AS rid, d.sort_at AS sort_at FROM documents d WHERE d.deleted = 0 AND ${vis}${where}`;
    }

    // ── Queries ──────────────────────────────────────────────

    /** { word: weight } for a relaxed query's words (wordWeight of each word's bounded public document frequency). */
    async function wordWeights(match) {
        const out = {};
        for (let i = 0; i < match.words.length; i++) {
            const row = await db.prepare(`SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM search_fts f
                WHERE f.audience = ${EXPOSURE.public_listed} AND f.tsv @@ to_tsquery('${CONFIG}', @q) LIMIT ${DF_CAP}) x`).get({ q: tsTerm(match, i) });
            out[match.words[i]] = wordWeight(row ? row.n : 0);
        }
        return out;
    }

    /** The keyset condition "sorts after `k`" ({ rank, importance, recency, rid }) on the matched set, as `prefix_*` params. */
    function sortsAfter(k, prefix, params) {
        params[`${prefix}_rank`] = k.rank;
        params[`${prefix}_importance`] = k.importance;
        params[`${prefix}_recency`] = k.recency;
        params[`${prefix}_rid`] = k.rid;
        return `(rank > @${prefix}_rank::float8
                OR (rank = @${prefix}_rank::float8 AND importance < @${prefix}_importance::float8)
                OR (rank = @${prefix}_rank::float8 AND importance = @${prefix}_importance::float8 AND recency < @${prefix}_recency::text)
                OR (rank = @${prefix}_rank::float8 AND importance = @${prefix}_importance::float8 AND recency = @${prefix}_recency::text AND rid > @${prefix}_rid::bigint))`;
    }

    /**
     * The owner and title of every match that sorts after `after` and not after `through` (both keyset cursors, as
     * search() takes them), for the same viewer, filters and clock. A hybrid answer's keyword tail reads the part of
     * itself earlier pages showed (server/api/query.js), so a later page does not show one result identity again.
     */
    async function titles({ match, filters = {}, viewer, after, through, now = Date.now() }) {
        const params = {};
        const set = matchedSet({ match, filters, viewer, now }, params);
        const rows = await db.prepare(`SELECT x.rid, d.owner, f.title
            FROM (SELECT rid FROM (${set}) m WHERE ${sortsAfter(after, 'a', params)} AND NOT ${sortsAfter(through, 't', params)}) x
            JOIN documents d ON d.rid = x.rid JOIN search_fts f ON f.rid = x.rid`).all(params);
        return rows.map((r) => ({ rid: Number(r.rid), owner: r.owner, title: r.title }));
    }

    /**
     * Ranked full-text search. after = { rank, importance, recency, rid } keyset cursor. The snippet is
     * computed for the page's rows only: the summary and body when they match, else the title.
     */
    async function search({ match, filters = {}, viewer, limit, after, now = Date.now() }) {
        const params = { limit: limit + 1 };
        let sql = `SELECT rid, rank, importance, recency FROM (${matchedSet({ match, filters, viewer, now }, params)}) m`;
        if (after) sql += ` WHERE ${sortsAfter(after, 'c', params)}`;
        sql += ' ORDER BY rank, importance DESC, recency DESC, rid LIMIT @limit';
        const page = `SELECT p.rid, p.rank, p.importance, p.recency,
                CASE WHEN to_tsvector('${CONFIG}', f.summary || ' ' || f.body) @@ to_tsquery('${CONFIG}', @match)
                     THEN ts_headline('${CONFIG}', f.summary || ' ' || f.body, to_tsquery('${CONFIG}', @match), @hl)
                     ELSE ts_headline('${CONFIG}', f.title, to_tsquery('${CONFIG}', @match), @hl) END AS snip
            FROM (${sql}) p JOIN search_fts f ON f.rid = p.rid
            ORDER BY p.rank, p.importance DESC, p.recency DESC, p.rid`;
        params.hl = HEADLINE;
        const rows = await db.prepare(page).all(params);
        const more = rows.length > limit;
        const hits = rows.slice(0, limit);
        const last = hits[hits.length - 1];
        return { hits, next: more && last ? { rank: last.rank, importance: last.importance, recency: last.recency, rid: last.rid } : null };
    }

    /** Newest first, no text query. after = { sort_at, rid }. */
    async function browse({ filters = {}, viewer, limit, after }) {
        const params = { limit: limit + 1 };
        let sql = `SELECT rid, sort_at FROM (${visibleSet({ filters, viewer }, params)}) v`;
        if (after) {
            sql += ' WHERE (sort_at < @c_sort OR (sort_at = @c_sort AND rid < @c_rid::bigint))';
            params.c_sort = after.sort_at;
            params.c_rid = after.rid;
        }
        sql += ' ORDER BY sort_at DESC, rid DESC LIMIT @limit';
        const rows = await db.prepare(sql).all(params);
        const more = rows.length > limit;
        const hits = rows.slice(0, limit).map(r => ({ rid: r.rid, rank: null, snip: null, sort_at: r.sort_at }));
        const last = hits[hits.length - 1];
        return { hits, next: more && last ? { sort_at: last.sort_at, rid: last.rid } : null };
    }

    /**
     * Value counts for facet keys over exactly the visible matching set (same SQL as the hits),
     * so a count can never include a document the viewer cannot see.
     */
    async function facetCounts({ match, filters = {}, viewer, keys, perKey = 20 }) {
        const out = {};
        for (const key of keys) {
            const params = { fkey: key, per: perKey };
            const set = match ? matchedSet({ match, filters, viewer }, params) : visibleSet({ filters, viewer }, params);
            out[key] = await db.prepare(`SELECT f.value AS value, COUNT(*)::int AS count FROM doc_facets f
                WHERE f.key = @fkey AND f.rid IN (SELECT rid FROM (${set}) s)
                GROUP BY f.value ORDER BY count DESC, value LIMIT @per`).all(params);
        }
        return out;
    }

    /** Title prefix suggestions over the visible set. */
    async function suggest({ match, filters = {}, viewer, limit }) {
        const params = { limit };
        return await db.prepare(`SELECT rid, rank FROM (${matchedSet({ match, filters, viewer }, params)}) m
            ORDER BY rank, importance DESC, recency DESC, rid LIMIT @limit`).all(params);
    }

    /**
     * Which of these rids the vector side may name: public listed, not deleted and inside the filters, the same rule
     * as the vector store's nearest (server/fabric/vector-store.js). A hybrid answer's later pages rebuild its fused
     * list from the first page's vector list (server/fabric/bindings.js); this keeps that list from showing a document
     * that has since left the public listed set.
     */
    async function listed({ rids, filters = {} }) {
        const out = new Set();
        if (!rids.length) return out;
        const params = { l_rids: rids.map(Number) };
        const where = filterClause(filters, params);
        const rows = await db.prepare(`SELECT d.rid AS rid FROM documents d
            WHERE d.rid = ANY(@l_rids::bigint[]) AND d.deleted = 0 AND d.exposure = ${EXPOSURE.public_listed}${where}`).all(params);
        for (const r of rows) out.add(Number(r.rid));
        return out;
    }

    async function counts() {
        const rows = await db.prepare('SELECT audience, COUNT(*)::int AS n FROM search_fts GROUP BY audience').all();
        const of = (a) => (rows.find((r) => Number(r.audience) === a) || { n: 0 }).n;
        return { public_listed: of(EXPOSURE.public_listed), restricted: of(EXPOSURE.restricted) };
    }

    /**
     * Rebuild the index from documents.doc when its counts disagree with the documents table (for instance after a
     * restore). Returns what it did.
     */
    async function reconcile() {
        const docs = await db.prepare(`SELECT
                COUNT(*) FILTER (WHERE exposure = ${EXPOSURE.public_listed} AND deleted = 0)::int AS public_listed,
                COUNT(*) FILTER (WHERE exposure = ${EXPOSURE.restricted} AND deleted = 0)::int AS restricted
            FROM documents`).get();
        const idx = await counts();
        if (idx.public_listed === docs.public_listed && idx.restricted === docs.restricted) return { rebuilt: 0 };
        let rebuilt = 0;
        await db.tx(async () => {
            await db.prepare('DELETE FROM search_fts').run();
            const rows = await db.prepare(`SELECT rid, exposure, doc FROM documents WHERE deleted = 0 AND exposure IN (${EXPOSURE.public_listed}, ${EXPOSURE.restricted}) ORDER BY rid`).all();
            for (const r of rows) {
                await put(r.rid, typeof r.doc === 'string' ? JSON.parse(r.doc) : r.doc, Number(r.exposure));
                rebuilt++;
            }
        });
        return { rebuilt };
    }

    return { name: 'postgresql-fts', put, remove, search, titles, browse, facetCounts, suggest, listed, counts, reconcile, freshness, wordWeights };
}

// ── Relaxed queries: how much a word says ────────────────────

// A word's document frequency is counted up to DF_CAP public documents (a bounded index scan); its weight is
// ln(1 + DF_SCALE / (1 + df)), so a place or brand name in 30 documents (5.8) outweighs "walk" or "things" in a
// thousand (2.4). Only the relaxed (any-word) answer uses it.
const DF_CAP = 1000;
const DF_SCALE = 10000;
function wordWeight(df) {
    return Math.round(Math.log(1 + DF_SCALE / (1 + Math.max(0, Number(df) || 0))) * 100) / 100;
}

// ── Query text → tsquery ─────────────────────────────────────

/**
 * Turns user text into a safe query: word tokens only (no operators or syntax reach PostgreSQL), all required. A
 * trailing `*` on the last word makes it a prefix; column 'title' restricts every word to the title. Returns
 * { words, prefix, column } or null when nothing searchable is left.
 */
function toMatch(q, { maxTerms = 16, column = null, prefixLast = false } = {}) {
    const text = String(q || '').normalize('NFKC');
    const words = (fold(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).slice(0, maxTerms);
    if (!words.length) return null;
    const prefix = prefixLast || /[\p{L}\p{N}_]\*\s*$/u.test(text);
    return { words, prefix, column };
}

/**
 * toMatch()'s query → to_tsquery text: 'w1' & 'w2' & 'w3':* (and :A on each word for the title). any: true (the
 * relaxed answer to several words that found little, server/api/query.js) joins them with | instead.
 */
function tsTerm(m, i, field = null) {
    const weight = field || (m.column === 'title' ? 'A' : '');
    const star = m.prefix && i === m.words.length - 1 ? '*' : '';
    return `'${m.words[i]}'${star || weight ? `:${star}${weight}` : ''}`;
}

function tsquery(m) {
    return m.words.map((_, i) => tsTerm(m, i)).join(m.any ? ' | ' : ' & ');
}

/** Plain text with the engine's snippet marks → HTML with <mark>, everything else escaped. */
function snippetHtml(snip) {
    if (!snip) return null;
    const esc = String(snip).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    return esc.split(MARK_OPEN).join('<mark>').split(MARK_CLOSE).join('</mark>');
}

module.exports = { createEngine, toMatch, tsquery, tsTerm, wordWeight, snippetHtml, freshnessBoost, fold, words, filterClause };
