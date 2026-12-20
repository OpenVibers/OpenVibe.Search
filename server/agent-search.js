'use strict';
/**
 * Search for agents (plan-agent-web item 04): the Search host's cross-site GET|QUERY /.well-known/search.
 *
 * Default scopes are network,web (one call searches every OpenVibe site's public passages and the open web ladder);
 * site= narrows the answer to one host; limit defaults to 10 (at most 10 passages). Anonymous callers get only what
 * the fabric allows anonymous (public, published documents); a signed-in caller's token keeps the fabric's rules.
 * The answer is Markdown only, each passage naming its source Markdown twin URL and score — never a generated answer.
 * Empty queries answer 200 with guidance; a query over 200 characters answers 400; an unavailable index answers 503.
 */
const { http } = require('openvibe-contracts');
const { twinUrl } = require('openvibe-shared/agent-layer');
const { AuthError } = require('./auth');
const { QueryError } = require('./api/query');
const { withViewer } = require('./api/query');
const { SEARCH_LIMITS } = require('./api/fabric');

const queryText = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, 200);
function markdown(q, results) {
    const query = queryText(q);
    const lines = [`# Search results for: "${query.replace(/"/g, '\\"')}"`, ''];
    const items = Array.isArray(results) ? results : [];
    if (!items.length) {
        lines.push('No public passages matched this query.', '', 'Try fewer or different words; only public, published pages are searchable.', '');
        return lines.join('\n');
    }
    for (const r of items.slice(0, 10)) {
        const url = r && r.url ? String(r.url) : '';
        if (!url) continue;
        const score = Number.isFinite(Number(r && r.score)) ? Math.max(0, Number(r.score)).toFixed(2) : '0.00';
        const title = String(r.title || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        const passage = String(r.snippet || r.summary || '').replace(/\r\n?/g, '\n').trim().slice(0, 1000).replace(/</g, '&lt;').replace(/>/g, '&gt;');
        lines.push(`## ${twinUrl(url)} (score: ${score})`, '');
        if (title) lines.push(`**${title.replace(/[*_`\[\]]/g, '\\$&')}**`, '');
        if (passage) lines.push(passage, '');
        lines.push('---', '');
    }
    if (lines.length <= 2) lines.push('No public passages matched this query.', '');
    return lines.join('\n');
}

async function readRequest(req, url) {
    if (req.method !== 'QUERY') {
        return {
            q: url.searchParams.get('q') == null ? '' : String(url.searchParams.get('q')),
            limit: url.searchParams.get('limit'), site: url.searchParams.get('site'),
            scopes: url.searchParams.get('scopes'), freshness: url.searchParams.get('freshness'),
        };
    }
    let raw = '';
    if (req.body !== undefined) {
        if (Buffer.isBuffer(req.body)) raw = req.body.toString('utf8');
        else if (typeof req.body === 'string') raw = req.body;
        else if (req.body && typeof req.body === 'object') {
            return {
                q: req.body.q == null ? '' : String(req.body.q), limit: req.body.limit, site: req.body.site,
                scopes: Array.isArray(req.body.scopes) ? req.body.scopes.join(',') : req.body.scopes, freshness: req.body.freshness,
            };
        }
    } else {
        for await (const chunk of req) {
            raw += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
            if (raw.length > 65536) throw Object.assign(new Error('search query body is too large'), { status: 413 });
        }
    }
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (/application\/json|\+json/.test(contentType) || /^\s*[{[]/.test(raw)) {
        try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return {
                    q: parsed.q == null ? '' : String(parsed.q), limit: parsed.limit, site: parsed.site,
                    scopes: Array.isArray(parsed.scopes) ? parsed.scopes.join(',') : parsed.scopes, freshness: parsed.freshness,
                };
            }
        } catch { /* plain text query that happens to start with a bracket */ }
    }
    const text = raw.trim();
    return {
        q: text || (url.searchParams.get('q') == null ? '' : String(url.searchParams.get('q'))),
        limit: url.searchParams.get('limit'), site: url.searchParams.get('site'),
        scopes: url.searchParams.get('scopes'), freshness: url.searchParams.get('freshness'),
    };
}

function agentSearch({ fabric, auth, limits, log = console }) {
    const guarded = withViewer(auth, async (req, res, viewer) => {
        const methodHead = req.method === 'HEAD';
        const send = (status, body, { publicCache = false, retryAfter = null } = {}) => {
            res.statusCode = status;
            res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
            res.setHeader('Vary', 'Accept, Authorization');
            res.setHeader('Cache-Control', publicCache ? 'public, max-age=60' : 'no-store');
            if (retryAfter) res.setHeader('Retry-After', String(retryAfter));
            if (status === 200 && publicCache) {
                const tag = `W/"search-${require('crypto').createHash('sha1').update(body).digest('base64url').slice(0, 22)}"`;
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
            throw err;
        }
        const q = String(parsed.q == null ? '' : parsed.q).trim();
        if (!q) return send(200, '# Search\n\nNo query was given. Ask with `?q=your question` (GET) or send the question in a QUERY request body.\n\nResults are Markdown passages from public pages and the open web, each naming its source Markdown twin URL and score.\n', { publicCache: true });
        if (q.length > 200) return send(400, '# Search query too long\n\nQueries are at most 200 characters.\n');
        const rawLimit = parseInt(parsed.limit, 10);
        const limit = Math.min(10, Math.max(1, Number.isFinite(rawLimit) ? rawLimit : 10));
        const scopes = parsed.scopes ? String(parsed.scopes).split(',').map((s) => s.trim()).filter(Boolean).slice(0, 10) : ['network', 'web'];
        const body = { q, scopes, limit };
        if (parsed.site && String(parsed.site).trim()) body.filters = { site: String(parsed.site).trim().toLowerCase() };
        if (parsed.freshness && ['any', 'day', 'week', 'month', 'year'].includes(String(parsed.freshness))) body.freshness = String(parsed.freshness);
        let answer;
        try { answer = await fabric.query(body, viewer); }
        catch (err) {
            if (err instanceof QueryError) return send(400, `# Search request refused\n\n${String(err.message || 'The query is not valid.').replace(/[<>]/g, '')}\n`);
            log.warn(`[agent-search] fabric failed: ${err && err.message}`);
            return send(503, '# Search is unavailable\n\nAsk again in half a minute.\n', { retryAfter: 30 });
        }
        const publicCache = !req.headers.authorization && req.method === 'GET';
        return send(200, markdown(q, (answer.results || []).slice(0, limit)), { publicCache });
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
