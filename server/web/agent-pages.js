'use strict';
// The Markdown twins of OpenVibe.Search's public pages (openvibe-shared/agent-layer), rendered by the page
// router itself, anonymously and in-process, so a result twin is the same search an anonymous browser gets (only
// public, published documents). Results pages are noindex for crawlers but still have a twin, as agents need the
// answer; the front page and /updates are indexable and carry the discovery tags in their HTML.
const PUBLIC_PATH_RE = /^\/(?:$|updates$)/;

// The page reads req.query, which Express parses before the router: a router called directly had none, so a result
// twin (/?q=… or /index.md?q=…) was the front page under a results canonical (12-21). It is parsed by the app's own
// query parser, so q[]=x, owner[]=wiki, cursor[]=… and repeated keys search exactly as they do for a browser (12-22).
function anonymousRequest(path, search, parseQuery) {
    return {
        method: 'GET', url: path + search, originalUrl: path + search, path, params: {}, query: parseQuery(search.slice(1)),
        headers: { accept: 'text/html', host: 'search.openvibe.network' }, cookies: {},
        protocol: 'https', secure: true, ip: '127.0.0.1', ips: [], subdomains: [], hostname: 'search.openvibe.network',
        get(name) { return this.headers[String(name || '').toLowerCase()] || ''; },
        accepts(types) {
            if (!Array.isArray(types)) return 'text/html';
            return types.some((t) => t === 'html' || t === 'text/html') ? 'html' : false;
        },
        is() { return false; },
    };
}

function captureResponse() {
    return {
        statusCode: 200, headers: {}, body: null, headersSent: false, locals: Object.create(null),
        status(code) { this.statusCode = code; return this; },
        set(name, value) { this.headers[String(name)] = value; return this; },
        setHeader(name, value) { this.headers[String(name)] = value; return this; },
        getHeader(name) { return this.headers[String(name)]; },
        removeHeader(name) { delete this.headers[String(name)]; },
        type(value) { this.headers['Content-Type'] = value === 'html' ? 'text/html; charset=utf-8' : String(value); return this; },
        location(url) { this.headers.Location = url; return this; },
        send(body) { this.body = body; this.headersSent = true; return this; },
        json(body) { this.body = JSON.stringify(body); this.headersSent = true; return this; },
        redirect(code, url) { this.statusCode = code; this.headers.Location = url; this.body = ''; this.headersSent = true; return this; },
        end(body) { if (body !== undefined) this.body = body; this.headersSent = true; return this; },
        cookie() { return this; }, clearCookie() { return this; },
    };
}

/** Why a twin has no page: a search the page refuses (400), or one it could not answer now (503, ask again). A page
 *  that does not exist stays null, the agent layer's 404. Answered by the app's error handler (server/app.js). */
class TwinError extends Error {
    constructor(status, code, detail, cause) {
        super(detail);
        this.status = status;
        this.code = code;
        if (cause) this.cause = cause;
    }
}

const RENDER_TIMEOUT_MS = 10000;

function createAgentPages({ router, queryParser }) {
    if (typeof queryParser !== 'function') throw new TypeError('createAgentPages needs the app\'s query parser');
    async function renderPublicPage(path, { query } = {}) {
        const p = String(path || '/').replace(/\/+$/, '') || '/';
        if (!PUBLIC_PATH_RE.test(p)) return null;
        const search = query && query.toString() ? `?${query.toString()}` : '';
        const req = anonymousRequest(p, search, queryParser);
        const res = captureResponse();
        // A route that failed (next(err)) or never answered used to come back as "no page", and a store outage or a
        // bad cursor answered 404 like a page that does not exist (12-22).
        let failure = null;
        let timedOut = false;
        await new Promise((resolve) => {
            let settled = false;
            let timer = null;
            const finish = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } };
            timer = setTimeout(() => { timedOut = true; finish(); }, RENDER_TIMEOUT_MS);
            if (timer.unref) timer.unref();
            const send = res.send.bind(res);
            res.send = (body) => { send(body); finish(); return res; };
            const redirect = res.redirect.bind(res);
            res.redirect = (code, url) => { redirect(code, url); finish(); return res; };
            try { router(req, res, (err) => { if (err) failure = err; finish(); }); } catch (err) { failure = err; finish(); }
        });
        if (failure || (timedOut && !res.headersSent)) {
            throw new TwinError(503, 'search.unavailable', 'the search could not be answered just now; ask again shortly', failure);
        }
        if (res.statusCode === 400) {
            const refused = res.locals.queryError || {};
            throw new TwinError(400, refused.code || 'search.bad_query', refused.detail || 'the search is not valid');
        }
        if (res.statusCode !== 200 || res.body == null) return null;
        const html = Buffer.isBuffer(res.body) ? res.body.toString('utf8') : String(res.body);
        if (!/^text\/html/i.test(String(res.headers['Content-Type'] || ''))) return null;
        return { html };
    }

    return { renderPublicPage };
}

module.exports = { createAgentPages, TwinError, PUBLIC_PATH_RE };
