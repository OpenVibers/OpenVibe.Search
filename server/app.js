'use strict';
/** Express app: request context, the v1 API, the Events webhook, health/readiness, metrics. */
const path = require('path');
const express = require('express');
const { http } = require('openvibe-contracts');
const { instrument } = require('openvibe-shared/metrics');
const { createRelease } = require('openvibe-shared/release');
const { createSearchReadiness, registerSearchGauges } = require('./observability');
const { documentsRouter } = require('./api/documents');
const { queryRouter, createSearcher } = require('./api/query');
const { codeRouter } = require('./api/code');
const { createCodeConsole } = require('./web/code-console');
const { fabricRouter } = require('./api/fabric');
const { mcpRouter } = require('./api/mcp');
const protectedResource = require('./protected-resource');
const { createQueryCache } = require('./fabric/cache');
const { createWebProviders } = require('./fabric/web');
const { createFabric } = require('./fabric');
const { createBindings } = require('./fabric/bindings');
const { createFrontData } = require('./web/front-data');
const { savedRouter } = require('./api/saved');
const { createTrending, trendingRouter, siteSet, productSites } = require('./trending');
const { pageRouter } = require('./web/page');
const { createAgentPages, TwinError } = require('./web/agent-pages');
const { webhookRouter } = require('./api/webhook');
const { createLimits } = require('./actor-limits');
const { keyRoute } = require('openvibe-shared/indexnow');
const openapi = require('./openapi');
const pkg = require('../package.json');

function createApp({ config, db, store, engine, auth, outbox, purges, purger, saved, searcher: givenSearcher = null, notifier = null, vectorStore = null, embeddings = null, accountData = null, accountSend = null, fetchImpl = globalThis.fetch, log = console, now, codeRegistry = null, codeSearch = null, codeDeep = null }) {
    const app = express();
    app.use('/auth', require('./web-sso').webSso({ config, fetchImpl, log }));
    app.disable('x-powered-by');
    app.set('trust proxy', 'loopback');
    app.set('query parser', 'extended');
    const release = createRelease({ service: 'search', root: path.join(__dirname, '..') });
    require('./web/page').setRelease(release.release);
    // HTTP golden signals by route template, process metrics, release_info and the Search gauges;
    // GET /metrics answers direct loopback callers only (Track O).
    const metrics = instrument(app, { service: 'search', release: release.release });
    app.use(require('openvibe-sdk/service').telemetryMiddleware);   // request telemetry: a no-op until server/index.js calls telemetry.init()
    registerSearchGauges(metrics.registry, { db, engine, outbox, purges });
    app.use(http.middleware());
    // One W3C trace across services (openvibe-shared/trace): calls made while serving a request carry its traceparent.
    require('openvibe-shared/trace').install(app);
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        next();
    });

    // The webhook reads its raw body itself (the signature covers the exact bytes).
    // IndexNow (openvibe-shared/indexnow): Search publishes no pages of its own to submit, so this
    // service has nothing to ping — only the key file is served at /<key>.txt, when INDEXNOW_KEY is
    // set. Mounted before the static handlers so nothing shadows it; an unset key means off, and a
    // malformed one (not 8-128 letters and digits) is logged and left off rather than stopping boot.
    if (config.indexnow.key) {
        try {
            keyRoute(app, config.indexnow.key, { host: config.baseUrl, log });
        } catch (err) {
            log.warn(`[indexnow] INDEXNOW_KEY ignored, key file not served: ${err.message}`);
        }
    }

    // This site's own pinned copy of the OpenVibe Frame's browser files (openvibe-shared/serve).
    app.use('/shared', require('openvibe-shared/serve').handler());
    // Terms, Privacy and DMCA in this site's own words (openvibe-shared/legal, profile 'public'; 11-03: the footer's
    // legal links answered 404 here). The facts must match the code: change both together.
    const legal = require('openvibe-shared/legal');
    app.get(legal.PATHS, legal.handler({
        "host": "search.openvibe.network",
        "name": "Search.OpenVibe.Network",
        "id": "search",
        "service": "search",
        "profile": "public",
        "what": "One search box over what the network's services have published: streams, clips, pastes, wiki pages, news and more, from OpenVibe's own index."
    }));
    app.use(webhookRouter({ config, db, store, outbox, accountData, accountSend, log, now }));

    app.use('/api', express.json({ limit: config.maxBodyBytes, type: ['application/json', 'application/*+json'] }));

    app.get('/api/health', (_req, res) => {
        res.json({ status: 'ok', service: 'openvibe-search', version: pkg.version });
    });

    // Readiness (openvibe-shared/ready): 503 only when the database (documents and full-text tables)
    // fails; the Network key and index consistency are optional and degrade it (see observability.js).
    const readiness = createSearchReadiness({ db, config, engine, store, outbox, purges, purger, saved, notifier, release: release.release });
    app.get('/api/ready', readiness.handler);
    // GET /openapi.json: the public OpenAPI 3.1 document (server/openapi.js); /api/v1/openapi.json redirects here.
    openapi.mount(app);
    // GET /release.json (ADR-016) and POST /release-metrics (open tabs' update reports into /metrics).
    release.mount(app, { registry: metrics.registry });

    const searcher = givenSearcher || createSearcher({ config, store, engine, vectorStore, embeddings, bindings: createBindings({ db, now }), now });
    // One per-actor limiter for the API routes below (server/actor-limits.js); the Events webhook,
    // health, ready, release.json and metrics above are never limited.
    const limits = createLimits({ config, now: now || (() => Date.now()), registry: metrics.registry, log });
    // The Search Fabric: one cache and one web-provider ladder for the process. The hourly prune timer
    // lives in server/index.js, which clears it on close.
    const clock = now || (() => Date.now());
    const queryCache = createQueryCache({ db, now: clock });
    const web = createWebProviders({ config, fetchImpl, now: clock, log });
    const fabric = createFabric({ config, searcher, cache: queryCache, web, db, now: clock, log });
    app.locals.queryCache = queryCache;
    app.locals.fabric = fabric;
    // Trending searches (§AD.13 (1)): every search box's beacon, the trending list and Report's stats.
    const trending = createTrending({ db, now: clock, sites: siteSet(require('openvibe-contracts')), products: productSites(require('openvibe-contracts')), log });
    app.locals.trending = trending;
    app.use(trendingRouter({ trending, express }));
    app.use(documentsRouter({ store, auth, db, outbox, purges, limits, now: clock }));
    app.use(queryRouter({ config, store, engine, auth, searcher, limits }));
    app.use(fabricRouter({ fabric, auth, limits }));
    // Code search over the hosted sources, and the owner console that switches them (server/code).
    if (codeRegistry && codeSearch && codeDeep) {
        app.use(codeRouter({ auth, limits, registry: codeRegistry, search: codeSearch, deep: codeDeep }));
        app.use(createCodeConsole({ config, auth, registry: codeRegistry }));
    }
    // MCP over Streamable HTTP: the same fabric, viewer and search.fabric limit as the query route above.
    app.use(mcpRouter({ fabric, auth, limits, config }));
    app.use(savedRouter({ config, saved, searcher, auth, limits, fabric }));
    // GET / (HTML search page for browsers, the text route index otherwise), /robots.txt, /llms.txt and
    // /sitemap.xml (whose lastmods come from the index and the deployed release, never from the clock).
    // The front page's numbers and shelves (server/web/front-data.js): read as an anonymous visitor, kept five minutes.
    const frontData = createFrontData({ store, searcher, log });
    const webPages = pageRouter({ searcher, auth, baseUrl: config.baseUrl, newestPublic: () => store.newestPublic(), releasedAt: release.full().released_at, owners: config.events.owners, frontData, saved, namedResultTwins: config.twins.namedResults, log });
    app.use(webPages);
    // RFC 9728: the protected-resource metadata for the MCP endpoint (server/protected-resource.js). The document a
    // client reads to learn that openvibe.network signs the tokens /mcp accepts, and the URL the 401 challenge names.
    app.get('/.well-known/oauth-protected-resource', (_req, res) => {
        res.set('Cache-Control', 'public, max-age=3600');
        res.json(protectedResource.document(config));
    });

    // Search for agents (plan-agent-web item 04): the Search host's cross-site GET|QUERY /.well-known/search,
    // answering Markdown passages from the fabric (network,web by default; site= narrows; public only anonymously).
    app.use(require('./agent-search').agentSearch({ fabric, auth, limits, log }));
    // Where agents find it: agent.json's `search` and /.well-known/api-catalog's `search` relation (openvibe-sdk discovery).
    app.use(require('./agent-discovery').agentDiscovery(require('./agent-descriptor')));
    // The agent layer (openvibe-shared/agent-layer): /.well-known/agent.json, and the Markdown twins of the public
    // pages. Mounted after the page router, so a browser gets the page's own head and cache and only a twin request
    // reaches it; before the 404, so an unknown .md is a 404.
    require('openvibe-shared/agent-layer').mount(app, {
        descriptor: require('./agent-descriptor'),
        // The twin's in-process request is parsed by this app's own query parser, as a browser's is.
        render: createAgentPages({ router: webPages, queryParser: app.get('query parser fn') }).renderPublicPage,
    });

    app.use((req, res) => http.sendProblem(res, 404, 'search.not_found', { detail: `no route ${req.method} ${req.path}`, ctx: req.ov }));

    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, _next) => {
        if (err.type === 'entity.parse.failed') return http.sendProblem(res, 400, 'search.bad_json', { detail: 'request body is not valid JSON', ctx: req.ov });
        if (err.type === 'entity.too.large') return http.sendProblem(res, 413, 'search.too_large', { detail: 'request body too large', ctx: req.ov });
        // A Markdown twin that has no page: a refused search is the reader's to fix (400), a search that could not be
        // answered now is retryable (503), and neither is a 404 (server/web/agent-pages.js).
        if (err instanceof TwinError && !res.headersSent) {
            res.setHeader('Cache-Control', 'no-store');
            if (err.status >= 500) {
                res.setHeader('Retry-After', '30');
                log.warn(`[twin] ${req.method} ${req.path}: ${err.cause ? err.cause.message || err.cause : err.message}`);
            }
            return http.sendProblem(res, err.status, err.code, { detail: err.message, ctx: req.ov });
        }
        log.error(`[app] ${req.method} ${req.path}: ${err.stack || err}`);
        if (res.headersSent) return res.end();
        return http.sendProblem(res, 500, 'search.internal', { detail: 'internal error', ctx: req.ov });
    });

    app.locals.metrics = metrics;
    return app;
}

module.exports = { createApp };
