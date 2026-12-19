'use strict';
/**
 * OpenAPI 3.1 for OpenVibe.Search's JSON API, from the route table below.
 *
 * ROUTES is the table: every entry is one method on one path under /api/v1. server/app.js mounts
 * exactly these routers, and test/openapi.test.js walks the mounted stack and fails when the table
 * and the app differ in either direction — so the document cannot advertise an address the service
 * does not answer.
 *
 *   GET /openapi.json            this document (public, Cache-Control 5 minutes)
 *   GET /api/v1/openapi.json     308 to /openapi.json
 *
 * /api/health and /api/ready are probes. The owner-side indexing API (PUT/DELETE /api/v1/documents,
 * GET /api/v1/owners/…) needs a service token and is the network's internal write path, not the
 * public query surface: it stays out. /internal/events (the signed Events webhook) and /mcp are
 * outside /api.
 *
 * Request fields are what server/api/*.js reads; response properties are the projections those
 * handlers and server/saved.js serialize. Nothing is inferred.
 */
const pkg = require('../package.json');

const MOUNT = '/api/v1';
const SITE = 'https://openvibe.search';

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const str = (extra = {}) => ({ type: 'string', ...extra });
const nullable = (type, extra = {}) => ({ type: [type, 'null'], ...extra });
const arrayOf = (items) => ({ type: 'array', items });
const integer = (extra = {}) => ({ type: 'integer', ...extra });

const problem = {
    description: 'A problem (RFC 9457, application/problem+json): type, title, status and a stable code',
    content: {
        'application/problem+json': {
            schema: {
                type: 'object',
                required: ['type', 'title', 'status'],
                properties: { type: str(), title: str(), status: integer(), code: str(), detail: str(), request_id: str() },
            },
        },
    },
};
const errors = (codes = [400, 401, 403, 404, 429]) => ({
    ...Object.fromEntries(codes.map((code) => [code, problem])),
    default: problem,
});

const path = (name, schema, description) => ({ name, in: 'path', required: true, schema, ...(description && { description }) });
const query = (name, schema, description) => ({ name, in: 'query', required: false, schema, ...(description && { description }) });

const ANONYMOUS = [{}, { bearer: [] }, { cookie: [] }];
const PERSON = [{ bearer: [] }, { cookie: [] }];
const SERVICE = [{ bearer: [] }];

const json = (description, schema) => ({ description, ...(schema ? { content: { 'application/json': { schema } } } : {}) });
const body = (schema, required = true) => ({ required, content: { 'application/json': { schema } } });

const owner = str({ pattern: '^[a-z][a-z0-9-]{1,39}$' });
const type = str({ pattern: '^[a-z][a-z0-9_]{1,39}$' });
const id = str({ pattern: '^[A-Za-z0-9][A-Za-z0-9._:~-]{0,127}$' });
const filterParams = [
    query('owner', owner, 'Only this owner\'s documents'), query('type', type, 'Only this document type'),
    query('lang', str({ pattern: '^[a-zA-Z]{2,3}(-[A-Za-z0-9]{2,8})*$' }), 'Only this language'),
    query('facet.<key>', str({ maxLength: 200 }), 'A facet filter; repeat for several values'),
    query('facets', str(), 'Comma-separated facet keys to count (at most 5)'),
    query('limit', integer({ minimum: 1 }), 'Page size'), query('cursor', str(), 'The next_cursor from the previous page'),
];
const searchBody = { type: 'object', required: ['results', 'next_cursor', 'explain'], properties: {
    results: arrayOf(ref('DocumentMatch')), next_cursor: nullable('string'),
    explain: { type: 'object', properties: { ranking: { type: 'string', enum: ['keyword', 'hybrid'] }, reason: nullable('string') } },
    facets: { type: 'object', additionalProperties: arrayOf({ type: 'object' }) },
} };

const PATHS = {};
function route(method, p, operation) {
    (PATHS[p] = PATHS[p] || {})[method] = operation;
}

// ── Query ─────────────────────────────────────────────────────────────────────────────────────
route('get', '/search', {
    operationId: 'search', summary: 'Search the index as the caller', tags: ['query'], security: ANONYMOUS,
    description: 'Visible to any origin (Access-Control-Allow-Origin *). Anonymous callers see public, published, indexable documents only; a user token adds documents whose ACL names the person; a service token with search.query.delegate and X-OV-Subject adds that person\'s groups and entitlements.',
    parameters: [query('q', str({ maxLength: 500 }), 'The words; an empty q browses'), ...filterParams],
    responses: { 200: json('A page of matches and how it was ranked', searchBody), ...errors() },
});
route('get', '/suggest', {
    operationId: 'suggest', summary: 'Title suggestions for a search box', tags: ['query'], security: ANONYMOUS,
    description: 'Visible to any origin. At most 20 suggestions; q is at most 100 characters.',
    parameters: [query('q', str({ maxLength: 100 })), query('owner', owner), query('type', type), query('limit', integer({ minimum: 1, maximum: 20 }))],
    responses: { 200: json('Suggestions', { type: 'object', required: ['suggestions'], properties: { suggestions: arrayOf(ref('Suggestion')) } }), ...errors() },
});
route('get', '/search/media', {
    operationId: 'searchMedia', summary: 'Search inside one Media object by its signals', tags: ['query'], security: ANONYMOUS,
    description: 'Visible to any origin. Fronts Media\'s consent-aware search across a Media object\'s transcript, sound events and timeline markers; Access/sharing/consent stays Media\'s decision, made with the caller\'s own credential (anonymous sees public objects only; a user token adds its private objects; a delegated service token adds the named person via X-OV-Subject). Never cached; missing/unreadable objects answer 404 alike.',
    parameters: [
        query('object', str({ pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{5,120}$', maxLength: 120 }), 'The Media object id or alias'),
        query('q', str({ maxLength: 120 }), 'Words; every whitespace term must match'),
        query('kinds', str(), 'Comma-separated: transcript, sound, markers (default all)'),
        query('from', integer({ minimum: 0 }), 'Window start in elapsed milliseconds'), query('to', integer({ minimum: 0 }), 'Window end (exclusive)'),
        query('limit', integer({ minimum: 1, maximum: 50 }), 'Maximum matches (default 20)'),
    ],
    responses: { 200: json('Matches inside the object and which tracks were available', { type: 'object', required: ['object_id', 'query', 'matches', 'truncated'], properties: {
        object_id: str(), revision: nullable('string'), query: str(), from_ms: integer(), to_ms: integer(),
        tracks: { type: 'object', additionalProperties: { type: 'object' } },
        matches: arrayOf({ type: 'object', additionalProperties: true }), truncated: { type: 'boolean' },
    } }), ...errors([400, 401, 403, 404, 429, 503]) },
});
route('get', '/documents/{owner}/{type}/{id}', {
    operationId: 'getDocument', summary: 'One document by its exact id', tags: ['query'], security: ANONYMOUS,
    description: 'A document the caller may not see and one that does not exist give the same 404. Nothing here returns an ACL, a draft, an unpublished or deleted document.',
    parameters: [path('owner', owner), path('type', type), path('id', id)],
    responses: { 200: json('The document', { type: 'object', required: ['document'], properties: { document: ref('DocumentMatch') } }), ...errors([400, 404, 429]) },
});

// ── Trending searches (§AD.13 (1); server/trending.js) ──────────────────────────────
route('post', '/searched', {
    operationId: 'searched', summary: 'One search typed into a search box (a beacon)', tags: ['trending'], security: ANONYMOUS,
    description: 'JSON, or text/plain JSON from navigator.sendBeacon: { q, site? }. Counted under the request\'s Origin when it is one of the network\'s own domains (else the body\'s site when it is one). Do Not Track and Global Privacy Control count nothing; nothing personal or explicit is counted; a visitor counts at most 20 a minute. Always 204.',
    requestBody: body({ type: 'object', properties: { q: str({ maxLength: 200 }), site: str({ maxLength: 120 }) } }),
    responses: { 204: { description: 'Received (counted or not)' } },
});
route('get', '/trending', {
    operationId: 'trending', summary: 'What people are searching for, rising first', tags: ['trending'], security: ANONYMOUS,
    description: 'Visible to any origin. A query shows once 5 or more distinct visitors searched it in two days. The site\'s own trending come first and the network\'s fill the rest.',
    parameters: [query('site', str({ maxLength: 120 }), 'A network domain, e.g. openvibe.exchange'), query('limit', integer({ minimum: 1, maximum: 20 }))],
    responses: { 200: json('Trending searches', { type: 'object', required: ['trending'], properties: { site: str(), trending: arrayOf({ type: 'object', properties: { query: str(), searches: integer(), rising: { type: 'boolean' } } }), updated_at: str() } }), ...errors([429]) },
});
route('get', '/trending/stats', {
    operationId: 'trendingStats', summary: 'Searches by day and site, and the top searches (OpenVibe.Report)', tags: ['trending'], security: ANONYMOUS,
    description: 'Visible to any origin; aggregates only, no visitor and no person.',
    parameters: [query('days', integer({ minimum: 1, maximum: 7 }))],
    responses: { 200: json('Search statistics', { type: 'object', properties: { days: integer(), by_day: arrayOf({ type: 'object' }), by_site: arrayOf({ type: 'object' }), top: arrayOf({ type: 'object' }) } }), ...errors([429]) },
});

// ── Search Fabric ────────────────────────────────────────────────────────────────────────────
route('post', '/query', {
    operationId: 'fabricQuery', summary: 'One Search Fabric request (index plus the web ladder)', tags: ['fabric'], security: ANONYMOUS,
    description: 'search.fabric.query when a service token presents it; a browser caller is anonymous. The body is search.fabric-request@1.',
    requestBody: body({ type: 'object' }),
    responses: { 200: json('search.fabric-result@1', { type: 'object' }), ...errors([400, 401, 403, 429]) },
});
route('get', '/query', {
    operationId: 'fabricQueryGet', summary: 'The same Fabric request in the query string', tags: ['fabric'], security: ANONYMOUS,
    description: 'Visible to any origin.',
    parameters: [query('q', str()), query('scopes', str({ description: 'Comma-separated scopes' })), query('freshness', str()), query('depth', str()),
        query('cursor', str()), query('limit', integer({ minimum: 1 })), query('owner', owner), query('type', type), query('lang', str()), query('site', str())],
    responses: { 200: json('search.fabric-result@1', { type: 'object' }), ...errors([400, 401, 403, 429]) },
});
route('get', '/query/providers', {
    operationId: 'fabricProviders', summary: 'The web ladder\'s provider offers', tags: ['fabric'], security: ANONYMOUS,
    description: 'Visible to any origin; search.provider-offer@1 items.',
    responses: { 200: json('Providers', { type: 'object', required: ['providers'], properties: { providers: arrayOf({ type: 'object' }) } }), ...errors([429]) },
});

// ── Code search ──────────────────────────────────────────────────────────────────────────────
route('get', '/search/code', {
    operationId: 'searchCode', summary: 'Search code across the hosted sources', tags: ['code'], security: ANONYMOUS,
    description: 'Published, public code only. GitHub, Sourcegraph public and OpenVibe Git are merged and de-duplicated; exact identifier matches rank first, then stars and recency. Visible to any origin.',
    parameters: [
        query('q', str({ maxLength: 200 }), 'The code query (an identifier, call or distinctive phrase)'),
        query('lang', str({ maxLength: 40 }), 'Only this language'), query('repo', str({ maxLength: 200 }), 'Only a repository matching this name'),
        query('licence', str({ maxLength: 40 }), 'Only this SPDX licence'), query('limit', integer({ minimum: 1, maximum: 50 }), 'Page size'),
        query('cursor', str(), 'The next_cursor from the previous page'),
    ],
    responses: { 200: json('Merged code results and one row per source', ref('CodePage')), ...errors() },
});
route('post', '/search/code/deep', {
    operationId: 'deepCodeSearch', summary: 'A cited answer over code, using two metered AI runs', tags: ['code'], security: PERSON,
    description: 'Signed in only. A model rewrites the question into at most five code queries, the top files are fetched, and a second cheap model answers with file:line citations. The response carries the real tokens and cost of the runs.',
    requestBody: body({ type: 'object', required: ['q'], properties: {
        q: str({ maxLength: 200 }), lang: str({ maxLength: 40 }), repo: str({ maxLength: 200 }), licence: str({ maxLength: 40 }),
    } }),
    responses: { 200: json('The answer, its citations, the queries and the run cost', ref('CodeDeep')), ...errors([400, 401, 403, 429, 502, 503]) },
});

// ── Saved searches ───────────────────────────────────────────────────────────────────────────
route('get', '/saved-searches', {
    operationId: 'listSavedSearches', summary: 'The caller\'s saved searches, newest first', tags: ['saved-searches'], security: PERSON,
    responses: { 200: json('Saved searches and the per-person maximum', { type: 'object', required: ['saved_searches'], properties: {
        saved_searches: arrayOf(ref('SavedSearch')), max: integer(),
    } }), ...errors([401, 403, 429]) },
});
route('post', '/saved-searches', {
    operationId: 'saveSearch', summary: 'Save a query (201 new, 200 already saved)', tags: ['saved-searches'], security: PERSON,
    description: 'A saved search needs words or at least one filter. scope web watches the web for its words once a day (no network filters, at most 10 per person): the owner is told of results not shown before. A cookie-authenticated write must come from this origin.',
    requestBody: body({ type: 'object', properties: {
        name: str({ maxLength: 100 }), q: str({ maxLength: 500 }), owner, type, lang: str(), scope: str({ enum: ['network', 'web'] }),
        facets: { type: 'object', additionalProperties: { oneOf: [str(), arrayOf(str())] } },
    } }, false),
    responses: { 201: json('The saved search', { type: 'object', required: ['saved_search'], properties: { saved_search: ref('SavedSearch') } }),
        200: json('Already saved: the existing one', { type: 'object', required: ['saved_search'], properties: { saved_search: ref('SavedSearch') } }), ...errors() },
});
route('get', '/saved-searches/{id}', {
    operationId: 'getSavedSearch', summary: 'One of the caller\'s saved searches', tags: ['saved-searches'], security: PERSON,
    parameters: [path('id', str())],
    responses: { 200: json('The saved search', { type: 'object', required: ['saved_search'], properties: { saved_search: ref('SavedSearch') } }), ...errors([401, 403, 404, 429]) },
});
route('delete', '/saved-searches/{id}', {
    operationId: 'deleteSavedSearch', summary: 'Delete one of the caller\'s saved searches', tags: ['saved-searches'], security: PERSON,
    parameters: [path('id', str())],
    responses: { 204: { description: 'Deleted' }, ...errors([401, 403, 404, 429]) },
});
route('get', '/saved-searches/{id}/results', {
    operationId: 'runSavedSearch', summary: 'Run a saved search now, as the caller', tags: ['saved-searches'], security: PERSON,
    description: 'The ACL applies when it runs, never when it was saved.',
    parameters: [path('id', str()), query('limit', integer({ minimum: 1 })), query('cursor', str())],
    responses: { 200: json('The saved search and a page of matches', { allOf: [searchBody, { type: 'object', properties: {
        saved_search: { type: 'object', required: ['id', 'name'], properties: { id: str(), name: str() } },
    } }] }), ...errors([401, 403, 404, 429]) },
});

function openapi() {
    return {
        openapi: '3.1.0',
        info: {
            title: 'OpenVibe.Search API',
            version: pkg.version,
            description: pkg.description,
            license: { name: 'AGPL-3.0-only', identifier: 'AGPL-3.0-only' },
            contact: { name: 'OpenVibers', url: 'https://github.com/OpenVibers/OpenVibe.Search', email: 'contact@openvibe.network' },
        },
        servers: [{ url: SITE }],
        tags: ['query', 'fabric', 'code', 'saved-searches'].map((name) => ({ name })),
        components: {
            securitySchemes: {
                bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'A Network user JWT (people) or a service token for audience openvibe.search carrying search.query.delegate (acting for X-OV-Subject)' },
                cookie: { type: 'apiKey', in: 'cookie', name: 'ov_token', description: 'The browser session: the same Network user JWT as a host-only cookie' },
            },
            schemas: {
                DocumentMatch: { type: 'object', required: ['owner', 'type', 'id', 'title', 'canonical_url'], properties: {
                    owner, type, id, revision: integer(), visibility: { type: 'string', enum: ['public', 'unlisted', 'members', 'private'] },
                    title: str(), summary: nullable('string'), canonical_url: str({ format: 'uri' }), facets: nullable('object'),
                    language: nullable('string'), authorship: nullable('object'), provenance: nullable('object'),
                    published_at: nullable('string', { format: 'date-time' }), updated_at: nullable('string', { format: 'date-time' }),
                    indexable: { type: 'boolean' }, snippet_html: str(), ranks: { type: 'object', properties: { keyword: nullable('integer'), vector: nullable('integer') } },
                } },
                Suggestion: { type: 'object', required: ['owner', 'type', 'id', 'title'], properties: {
                    owner, type, id, title: str(), canonical_url: str({ format: 'uri' }),
                } },
                CodeLine: { type: 'object', properties: { number: nullable('integer'), text: str(), match: { type: 'boolean' } } },
                CodeResult: { type: 'object', required: ['source', 'repo', 'path', 'permalink'], properties: {
                    source: str(), sources: arrayOf(str()), repo: str(), repo_url: nullable('string'), path: str(), ref: nullable('string'),
                    line_start: nullable('integer'), line_end: nullable('integer'), lines: arrayOf(ref('CodeLine')),
                    language: nullable('string'), stars: integer(), licence: nullable('string'), last_commit_at: nullable('string'),
                    last_commit_source: nullable('string'), permalink: str({ format: 'uri' }), exact_identifier: { type: 'boolean' },
                } },
                CodeSource: { type: 'object', properties: {
                    id: str(), kind: str({ const: 'code' }), label: str(), cost: str(),
                    key: { type: 'object', properties: { name: str(), required: { type: 'boolean' }, configured: { type: 'boolean' } } },
                    quota: { type: 'object', properties: { per_minute: nullable('integer'), window: str() } },
                    enabled: { type: 'boolean' }, health: str(), order: integer(), calls: integer(), failures: integer(),
                    last_ok_at: nullable('string'), last_error_at: nullable('string'), last_error: nullable('string'), last_latency_ms: nullable('integer'),
                } },
                CodePage: { type: 'object', required: ['query', 'results', 'sources', 'next_cursor'], properties: {
                    query: { type: 'object' }, results: arrayOf(ref('CodeResult')), sources: arrayOf(ref('CodeSource')),
                    next_cursor: nullable('string'), took_ms: integer(),
                } },
                CodeDeep: { type: 'object', required: ['answer', 'citations', 'route'], properties: {
                    query: { type: 'object' }, queries: arrayOf(str()), answer: str(), citations: arrayOf({ type: 'object' }),
                    results: arrayOf(ref('CodeResult')), route: { type: 'object' },
                } },
                SavedSearch: { type: 'object', required: ['id', 'name', 'q', 'filters'], properties: {
                    id: str(), name: str(), q: str(), filters: { type: 'object' },
                    created_at: str({ format: 'date-time' }), updated_at: str({ format: 'date-time' }), last_run_at: nullable('string', { format: 'date-time' }),
                    scope: str({ enum: ['network', 'web'] }), web_checked_at: nullable('string', { format: 'date-time' }),
                } },
            },
        },
        paths: { ...Object.fromEntries(Object.entries(PATHS).sort(([a], [b]) => a.localeCompare(b)).map(([p, item]) => [MOUNT + p, item])) },
    };
}

/** The documented routes as "METHOD /api/v1/path": what the app must mount. */
function routes() {
    return Object.entries(PATHS).flatMap(([p, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${MOUNT}${p}`)).sort();
}

/** Serve GET /openapi.json here; GET /api/v1/openapi.json redirects to it (308). */
function mount(app, document = openapi()) {
    const send = (_req, res) => {
        res.set('Cache-Control', 'public, max-age=300');
        res.type('application/json; charset=utf-8').send(JSON.stringify(document));
    };
    app.get('/openapi.json', send);
    app.get('/api/v1/openapi.json', (_req, res) => res.redirect(308, '/openapi.json'));
}

module.exports = { openapi, routes, mount, MOUNT };
