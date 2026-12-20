'use strict';
/**
 * Search for agents (plan-agent-web item 04): the Search host's cross-site GET|QUERY /.well-known/search.
 *
 * Default scopes are network,web (one call searches every OpenVibe site's public passages and the open web ladder);
 * site= narrows the answer to one host; limit defaults to 10 (at most 10 passages). Anonymous callers get only what
 * the fabric allows anonymous (public, published documents); a signed-in caller's token keeps the fabric's rules.
 * The answer is Markdown only, each passage naming its canonical URL (or its Markdown twin when the site has one)
 * and its score when known — never a generated answer or a fabricated score. Empty queries answer 200 with guidance;
 * a query over 200 characters answers 400; an unavailable index answers 503. Responses carrying any credential
 * (Authorization, cookie or QUERY) are never publicly cached and vary on Cookie; corrupted JSON and oversized bodies
 * are refused, and HEAD returns GET's cache metadata without dispatching paid web work.
 */
const crypto = require('node:crypto');
const { http } = require('openvibe-contracts');
const { twinUrl } = require('openvibe-shared/agent-layer');
const { AuthError } = require('./auth');
const { QueryError } = require('./api/query');
const { withViewer } = require('./api/query');
const { SEARCH_LIMITS } = require('./api/fabric');

const MAX_BODY_BYTES = 65536;
const OURS = /(?:^|\.)(?:openvibe\.[a-z]+|openre\.stream|open\.shoes)$/i;
const PICS_TWIN_PATH = /^\/(?:exif|content-policy|ai-training|terms|privacy|dmca|updates)?$/;
const charLength = (value) => Array.from(String(value == null ? '' : value)).length;
const sliceChars = (value, max) => Array.from(String(value == null ? '' : value)).slice(0, max).join('');
const httpError = (status, message) => Object.assign(new Error(message), { status });

const queryText = (value) => sliceChars(String(value == null ? '' : value).replace(/\s+/g, ' ').trim(), 200);

function knownTwinUrl(url, result) {
    // Mine results are the caller's private documents; they have no public Markdown twins (a private Wiki hit must
    // keep its canonical URL instead of pointing at a nonexistent .md page).
    if (result && result.scope === 'mine') return false;
    let u;
    try { u = new URL(String(url)); } catch { return false; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    if (!OURS.test(host)) return false;
    const path = u.pathname.replace(/\/+$/, '') || '/';
    if (host === 'openvibe.pics' || host.endsWith('.openvibe.pics')) return PICS_TWIN_PATH.test(path);
    return true;
}

/** Upstream scope explanations that apply to an answer: unindexed scopes and sign-in-required scopes. */
function scopeNotes(answer) {
    const explain = answer && answer.route && Array.isArray(answer.route.explain) ? answer.route.explain : [];
    const rows = explain.filter((e) => e && e.step === 'index');
    const notes = [];
    const seen = new Set();
    for (const e of rows) {
        const scope = String(e.scope || 'scope');
        const skipped = String(e.skipped || '');
        if (e.ok === false && /not indexed/i.test(skipped)) {
            const key = `u:${scope}:${scope}`;
            if (!seen.has(key)) { seen.add(key); notes.push({ kind: 'unindexed', scope, text: `${scope} is not indexed yet` }); }
        } else if (e.ok === false && /signed-in|sign in|signin/i.test(skipped)) {
            const key = `s:${scope}`;
            if (!seen.has(key)) { seen.add(key); notes.push({ kind: 'signin', scope, text: `${scope} needs a signed-in person` }); }
        }
    }
    return { rows, notes };
}

function markdown(q, results, answer = null) {
    const query = queryText(q);
    const lines = [`# Search results for: "${query.replace(/"/g, '\\"')}"`, ''];
    const items = Array.isArray(results) ? results : [];
    const { rows, notes } = scopeNotes(answer);
    const emptyLines = () => {
        const anyIndexed = rows.some((e) => e.ok !== false);
        if (notes.length && !anyIndexed) {
            const text = notes.map((n) => n.kind === 'signin' ? `${n.scope} needs a signed-in person (sign in to search your own private material)` : n.text).join('; ');
            return [`No results: ${text}.`, '', notes.some((n) => n.kind === 'signin') ? 'Sign in with a Network account to search your own material.' : 'Try the network or web scopes.', ''];
        }
        if (notes.length && anyIndexed) {
            return ['No public passages matched this query.', '', `Scope notes: ${notes.map((n) => n.text).join('; ')}.`, ''];
        }
        return ['No public passages matched this query.', '', 'Try fewer or different words; only public, published pages are searchable.', ''];
    };
    if (!items.length) {
        lines.push(...emptyLines());
        return lines.join('\n');
    }
    if (notes.length) lines.push(`Scope notes: ${notes.map((n) => n.text).join('; ')}.`, '');
    for (const r of items.slice(0, 10)) {
        const url = r && r.url ? String(r.url) : '';
        if (!url) continue;
        const target = knownTwinUrl(url, r) ? twinUrl(url) : url;
        const rawScore = r ? r.score : null;
        const n = rawScore === null || rawScore === undefined || rawScore === '' ? NaN : Number(rawScore);
        const score = Number.isFinite(n) ? ` (score: ${Math.max(0, n).toFixed(2)})` : '';
        const title = String(r.title || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        const passage = String(r.snippet || r.summary || '').replace(/\r\n?/g, '\n').trim().slice(0, 1000).replace(/</g, '&lt;').replace(/>/g, '&gt;');
        lines.push(`## ${target}${score}`, '');
        if (title) lines.push(`**${title.replace(/[*_`\[\]]/g, '\\$&')}**`, '');
        if (passage) lines.push(passage, '');
        lines.push('---', '');
    }
    if (lines.length <= 2) lines.push(...emptyLines());
    return lines.join('\n');
}

function fieldsOf(obj, url) {
    if (Object.prototype.hasOwnProperty.call(obj, 'q') && typeof obj.q !== 'string') throw httpError(400, 'QUERY JSON q must be a string');
    return {
        q: obj.q == null ? '' : obj.q, limit: obj.limit, site: obj.site,
        scopes: Array.isArray(obj.scopes) ? obj.scopes.join(',') : obj.scopes, freshness: obj.freshness,
    };
}

function queryParams(url) {
    return {
        q: url.searchParams.get('q') == null ? '' : String(url.searchParams.get('q')),
        limit: url.searchParams.get('limit'), site: url.searchParams.get('site'),
        scopes: url.searchParams.get('scopes'), freshness: url.searchParams.get('freshness'),
    };
}

async function rawBody(req) {
    if (req.body !== undefined) {
        if (Buffer.isBuffer(req.body)) {
            if (req.body.length > MAX_BODY_BYTES) throw httpError(413, 'search query body is too large');
            return { raw: req.body.toString('utf8'), parsed: null };
        }
        if (typeof req.body === 'string') {
            if (Buffer.byteLength(req.body, 'utf8') > MAX_BODY_BYTES) throw httpError(413, 'search query body is too large');
            return { raw: req.body, parsed: null };
        }
        if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
            const keys = Object.keys(req.body);
            if (keys.length || req._body) {
                let size = 0;
                try { size = Buffer.byteLength(JSON.stringify(req.body), 'utf8'); } catch { size = 0; }
                if (size > MAX_BODY_BYTES) throw httpError(413, 'search query body is too large');
                return { raw: null, parsed: req.body };
            }
            // A generic JSON middleware turns a non-JSON QUERY into {}, leaving the raw stream unread.
        }
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        total += buf.length;
        if (total > MAX_BODY_BYTES) throw httpError(413, 'search query body is too large');
        chunks.push(buf);
    }
    return { raw: Buffer.concat(chunks, total).toString('utf8'), parsed: null };
}

async function readRequest(req, url) {
    if (req.method !== 'QUERY') return queryParams(url);
    const input = await rawBody(req);
    if (input.parsed) return fieldsOf(input.parsed, url);
    const raw = input.raw;
    if (!raw.trim()) return queryParams(url);
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (/application\/json|\+json/.test(contentType)) {
        let parsed;
        try { parsed = JSON.parse(raw); } catch { throw httpError(400, 'QUERY JSON body is not valid JSON'); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw httpError(400, 'QUERY JSON body must be an object');
        return fieldsOf(parsed, url);
    }
    return {
        q: raw.trim(), limit: url.searchParams.get('limit'), site: url.searchParams.get('site'),
        scopes: url.searchParams.get('scopes'), freshness: url.searchParams.get('freshness'),
    };
}

function agentSearch({ fabric, auth, limits, log = console }) {
    const guarded = withViewer(auth, async (req, res, viewer) => {
        const methodHead = req.method === 'HEAD';
        const authHeader = req.headers && req.headers.authorization ? String(req.headers.authorization) : '';
        const cookie = req.headers && req.headers.cookie ? String(req.headers.cookie) : '';
        const hasCredential = Boolean(authHeader || cookie || (viewer && (viewer.subject || (viewer.kind && viewer.kind !== 'anonymous') || viewer.via)));
        const send = (status, body, { retryAfter = null, extraHeaders = null } = {}) => {
            res.statusCode = status;
            res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
            res.setHeader('Vary', 'Accept, Authorization, Cookie');
            res.setHeader('Cache-Control', 'no-store');
            if (retryAfter) res.setHeader('Retry-After', String(retryAfter));
            if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) if (v != null) res.setHeader(k, String(v));
            const isGetHead = req.method === 'GET' || methodHead;
            if (status === 200 && isGetHead && !hasCredential) {
                const tag = `W/"search-${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 22)}"`;
                res.setHeader('ETag', tag);
                if (String(req.headers['if-none-match'] || '').split(/,\s*/).some((t) => t === tag || t === '*')) {
                    res.statusCode = 304;
                    res.removeHeader('Content-Type');
                    return res.end();
                }
            }
            return res.end(methodHead ? undefined : body);
        };
        const url = new URL(req.url, 'https://search.invalid');
        let parsed;
        try { parsed = await readRequest(req, url); }
        catch (err) {
            if (err && err.status === 413) return send(413, '# Search request too large\n\nA QUERY body is at most 64 KB of plain text or JSON.\n');
            if (err && err.status === 400) return send(400, '# Search request refused\n\nThe query body must be plain text or a JSON object.\n');
            throw err;
        }
        const q = String(parsed.q == null ? '' : parsed.q).trim();
        if (!q) return send(200, '# Search\n\nNo query was given. Ask with `?q=your question` (GET) or send the question in a QUERY request body.\n\nResults are Markdown passages from public pages and the open web, each naming its source URL and score.\n');
        if (charLength(q) > 200) return send(400, '# Search query too long\n\nQueries are at most 200 characters.\n');
        const rawLimit = parseInt(parsed.limit, 10);
        const limit = Math.min(10, Math.max(1, Number.isFinite(rawLimit) ? rawLimit : 10));
        const scopes = parsed.scopes ? String(parsed.scopes).split(',').map((s) => s.trim()).filter(Boolean).slice(0, 10) : ['network', 'web'];
        const body = { q, scopes, limit };
        if (parsed.site && String(parsed.site).trim()) body.filters = { site: String(parsed.site).trim().toLowerCase() };
        if (parsed.freshness && ['any', 'day', 'week', 'month', 'year'].includes(String(parsed.freshness))) body.freshness = String(parsed.freshness);
        // HEAD is metadata only: quick skips paid/free web provider work, and noEmbed keeps a cold hybrid query from
        // starting a billable embedding (bearer, cookie or anonymous). Cached results remain free.
        if (methodHead) body.depth = 'quick';
        let answer;
        try { answer = await fabric.query(body, viewer, { noEmbed: methodHead }); }
        catch (err) {
            if (err instanceof QueryError) return send(400, `# Search request refused\n\n${String(err.message || 'The query is not valid.').replace(/[<>]/g, '')}\n`);
            log.warn(`[agent-search] fabric failed: ${err && err.message}`);
            return send(503, '# Search is unavailable\n\nAsk again in half a minute.\n', { retryAfter: 30 });
        }
        return send(200, markdown(q, (answer.results || []).slice(0, limit), answer));
    }, limits('search.fabric', SEARCH_LIMITS));
    return (req, res, next) => {
        if (!['GET', 'HEAD', 'QUERY'].includes(req.method)) return next();
        let url;
        try { url = new URL(req.url, 'https://search.invalid'); } catch { return next(); }
        if (url.pathname !== '/.well-known/search') return next();
        return guarded(req, res, (err) => {
            if (err instanceof AuthError) return http.sendProblem(res, err.status, err.code, { detail: err.message, ctx: req.ov });
            return next(err);
        });
    };
}

module.exports = { agentSearch, searchMarkdown: markdown, readRequest };
