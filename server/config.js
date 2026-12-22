'use strict';
/**
 * OpenVibe.Search configuration. Everything comes from the environment (.env in development,
 * /etc/openvibe/search.env in production); see .env.example for the documented list.
 *
 * load(env) is pure so tests can build a config without touching process.env.
 */

const int = (v, d) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : d;
};
const list = (v, d) => (v == null || v === '' ? d : String(v).split(',').map(s => s.trim()).filter(Boolean));
const strip = (v) => String(v || '').replace(/\/$/, '');
const num = (v, d) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : d;
};

// The AI service's loopback address, from Contracts, so a development boot reaches it without an env var.
const AI_SERVICE = require('openvibe-contracts/manifests/services/ai.json');

const ZONE_ID_RE = /^[0-9a-f]{32}$/;
const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * CLOUDFLARE_ZONE_IDS: `host=zoneid` pairs, comma-separated (openvibe.wiki=<32 hex>,...). A URL
 * belongs to the zone whose host equals its hostname or is a parent of it (longest match wins).
 * Malformed pairs throw at boot rather than silently purging nothing.
 */
function parseZones(v) {
    const out = [];
    for (const pair of list(v, [])) {
        const i = pair.indexOf('=');
        const host = (i > 0 ? pair.slice(0, i) : '').trim().toLowerCase().replace(/\.$/, '');
        const zoneId = (i > 0 ? pair.slice(i + 1) : '').trim().toLowerCase();
        if (!HOST_RE.test(host) || !ZONE_ID_RE.test(zoneId)) throw new Error(`CLOUDFLARE_ZONE_IDS: "${pair}" is not host=<32-hex zone id>`);
        out.push({ host, zoneId });
    }
    return out.sort((a, b) => b.host.length - a.host.length);
}

/**
 * Services whose index-document events are accepted from OpenVibe.Events. Events already
 * guarantees an event's `source` is the service that published it; this list decides which
 * sources may feed the index at all. The direct API is decided by the search.document.write grant.
 */
const DEFAULT_EVENT_OWNERS = ['wiki', 'blog', 'news', 'reviews', 'deals', 'coupons', 'trade',
    'community', 'live', 'media', 'codes', 'games', 'tools', 'sources',
    // Record products (openvibe-publishing/search-feed, contracts 0.128.0): job listings, rental listings, help
    // articles, item definitions and quests; the hosting catalog's plans and providers (contracts 0.145.0).
    'work', 'rent', 'help', 'inventory', 'quest', 'host',
    // open.shoes' model pages (contracts 0.273.0): every store's price for one shoe.
    'shoes',
    // OpenVibe.Tours' places, cities and self-guided walks (contracts 0.274.0).
    'tours',
    // Owner-API writers through openvibe-publishing/search-relay (their own outbox, delivered by PUT/DELETE):
    // OpenVibe.Meme's entries and OpenVibe.Exchange's listings.
    'meme', 'exchange',
    // OpenVibe.Report's Rundown topic pages and OpenVibe.Design's icon and theme pages (contracts 0.275.0).
    'report', 'design',
    // Owner-API writers listed so their front-page card and ?owner= filter exist: OpenVibe.Video's uploads (MediaHub,
    // service id media-hub; an event type has no hyphen), OpenVibe.Food's checked recipes and OpenVibe.Bot's model pages.
    'media-hub', 'food', 'bot'];

function load(env = process.env) {
    const nodeEnv = env.NODE_ENV || 'development';
    const isProduction = nodeEnv === 'production';
    const port = int(env.PORT, 4710);
    return {
        port,
        host: env.HOST || '127.0.0.1',
        nodeEnv,
        isProduction,
        serviceId: 'search',
        baseUrl: strip(env.BASE_URL || (isProduction ? 'https://search.openvibe.network' : `http://localhost:${port}`)),

        // Identity: OpenVibe.Network signs service tokens (audience openvibe.search) and user JWTs; the
        // SDK's JWKS client fetches the keys from <networkInternalUrl>/api/.well-known/jwks.
        networkInternalUrl: strip(env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000'),
        issuer: strip(env.OV_NETWORK_ISSUER || env.OV_NETWORK_URL || 'https://openvibe.network'),
        audience: 'openvibe.search',
        // A browser's user JWT is accepted when its aud contains one of these.
        userAudiences: list(env.SEARCH_USER_AUDIENCES, ['openvibe.search', 'openvibe.network']),
        oauth: {
            clientId: env.OV_OAUTH_CLIENT_ID || 'search',
            clientSecret: env.OV_OAUTH_CLIENT_SECRET || '',
        },

        // PostgreSQL (ADR-035): DATABASE_URL serves (PgBouncer), DATABASE_DIRECT_URL migrates (owner role).
        db: { url: env.DATABASE_URL || '', directUrl: env.DATABASE_DIRECT_URL || '' },

        // Events: the SDK outbox relays with EVENTS_URL and the OAuth client secret (rows wait otherwise).
        events: {
            url: strip(env.EVENTS_URL || ''),
            relayIntervalMs: int(env.EVENTS_RELAY_INTERVAL_MS, 2000),
            // Subscription secrets for POST /internal/events (comma-separated: rotation keeps both).
            webhookSecrets: list(env.SEARCH_EVENTS_SECRET, []),
            owners: list(env.SEARCH_EVENT_OWNERS, DEFAULT_EVENT_OWNERS),
        },

        query: {
            maxLimit: 50,
            defaultLimit: 20,
            maxTerms: 16,
            maxFacetFilters: 8,
            // The farthest a vector-only hit may be (cosine distance, bge-small-en-v1.5). Measured on production
            // 2026-10-30: real matches sit at 0.15-0.23 ("merge pdf" -> Merge PDF 0.153), the nearest document to an
            // unrelated query at 0.34-0.55 ("mechanical keyboard" -> Pitch Changer 0.392). Without a floor every query
            // returned its five nearest tools, related or not. SEARCH_VECTOR_MAX_DISTANCE overrides.
            vectorMaxDistance: Number.isFinite(Number(env.SEARCH_VECTOR_MAX_DISTANCE)) && env.SEARCH_VECTOR_MAX_DISTANCE !== '' && env.SEARCH_VECTOR_MAX_DISTANCE != null
                ? Number(env.SEARCH_VECTOR_MAX_DISTANCE) : 0.30,
        },
        maxBodyBytes: int(env.SEARCH_MAX_BODY_BYTES, 256 * 1024),

        // Restore-drill mode (SEARCH_DRILL=1, `ovhost drill search`): background jobs that write or call out
        // stay off. The drill's empty OV_OAUTH_CLIENT_SECRET is a second switch for anything that needs AI.
        drill: env.SEARCH_DRILL === '1',

        // Semantic ranking (SF-2): one local `bge-small-en-v1.5` embedding (384 dimensions) per public document,
        // through OpenVibe.AI's /api/v1/embed. SEARCH_EMBED=0 turns the job off; SEARCH_EMBED_PER_MIN bounds how
        // many documents one rolling minute may embed; SEARCH_EMBED_INTERVAL_MS is how often a pass starts.
        embed: {
            enabled: env.SEARCH_EMBED !== '0',
            model: String(env.SEARCH_EMBED_MODEL || 'bge-small-en-v1.5').trim() || 'bge-small-en-v1.5',
            dim: Math.max(1, int(env.SEARCH_EMBED_DIM, 384)),
            perMinute: Math.max(1, int(env.SEARCH_EMBED_PER_MIN, 120)),
            intervalMs: Math.max(1000, int(env.SEARCH_EMBED_INTERVAL_MS, 60000)),
        },

        // The Search Fabric's web ladder (server/fabric): OpenVibe.AI's research endpoint for the web
        // providers, its own open index first. SEARCH_WEB=off leaves the ladder's providers off (the
        // open index and cached answers still work); SEARCH_WEB_DAILY bounds paid DeepSeek calls per day.
        fabric: {
            aiUrl: strip(env.OV_AI_INTERNAL_URL || AI_SERVICE.internalOrigin || ''),
            web: env.SEARCH_WEB !== 'off',
            dailyCap: int(env.SEARCH_WEB_DAILY, 500),
            openIndexOwners: list(env.SEARCH_OPEN_INDEX_OWNERS, ['sources']),
        },

        // Code search (server/code): hosted code indexes merged behind GET /api/v1/search/code, and a
        // signed-in deep mode that spends at most two AI runs per question. Keys are server-side only
        // (GITHUB_CODE_TOKEN, SOURCEGRAPH_TOKEN, FORGE_TOKEN); the owner console shows the variable names.
        code: {
            enabled: env.SEARCH_CODE !== 'off',
            timeoutMs: Math.max(500, int(env.SEARCH_CODE_TIMEOUT_MS, 8000)),
            cacheMs: Math.max(0, int(env.SEARCH_CODE_CACHE_MS, 60_000)),
            github: {
                api: strip(env.GITHUB_API_URL || 'https://api.github.com'),
                token: String(env.GITHUB_CODE_TOKEN || '').trim(),
                perMinute: Math.max(1, int(env.SEARCH_GITHUB_PER_MINUTE, 10)),
            },
            sourcegraph: {
                url: strip(env.SOURCEGRAPH_URL || 'https://sourcegraph.com'),
                token: String(env.SOURCEGRAPH_TOKEN || '').trim(),
                perMinute: Math.max(1, int(env.SEARCH_SOURCEGRAPH_PER_MINUTE, 30)),
            },
            forge: {
                url: strip(env.FORGE_URL || 'https://git.openvibe.codes'),
                token: String(env.FORGE_TOKEN || '').trim(),
                repos: list(env.FORGE_CODE_REPOS, []),
                maxRepos: Math.max(1, int(env.SEARCH_FORGE_MAX_REPOS, 20)),
                perMinute: Math.max(1, int(env.SEARCH_FORGE_PER_MINUTE, 60)),
            },
            deep: {
                enabled: env.SEARCH_CODE_DEEP !== 'off',
                // Same AI origin and service-token client as the Fabric's web ladder; the run API is
                // ai.complete, which the router serves from the cheapest healthy model.
                aiUrl: strip(env.SEARCH_CODE_AI_URL || env.OV_AI_INTERNAL_URL || AI_SERVICE.internalOrigin || 'https://ai.openvibe.services'),
                audience: env.OV_AI_AUDIENCE || 'openvibe.ai',
                scope: env.OV_AI_SCOPE || 'ai.run.create',
                maxQueries: Math.max(3, Math.min(5, int(env.SEARCH_CODE_DEEP_QUERIES, 4))),
                maxFiles: Math.max(1, Math.min(10, int(env.SEARCH_CODE_DEEP_FILES, 6))),
                maxChars: Math.max(2000, int(env.SEARCH_CODE_DEEP_CHARS, 24000)),
                maxAnswerTokens: Math.max(200, Math.min(1600, int(env.SEARCH_CODE_DEEP_TOKENS, 800))),
                waitMs: Math.max(1000, int(env.SEARCH_CODE_DEEP_WAIT_MS, 25000)),
                timeoutMs: Math.max(5000, int(env.SEARCH_CODE_DEEP_TIMEOUT_MS, 120000)),
            },
        },

        // Freshness weighting of full-text relevance (README "Ranking"):
        //   score = bm25 × (1 + weight × 2^(−age_days / halfLifeDays)); weight 0 turns it off.
        freshness: {
            weight: Math.max(0, num(env.SEARCH_FRESHNESS_WEIGHT, 1)),
            halfLifeDays: Math.max(0.01, num(env.SEARCH_FRESHNESS_HALF_LIFE_DAYS, 30)),
        },

        // Markdown twins (server/web/page.js). A named result twin (/index.md?q=…) runs a search at the .md location,
        // so it is on only with SEARCH_NAMED_RESULT_TWINS=1, once the vhost gives that location the page's limit
        // (deploy/nginx: limit_req zone=ovsearch_query). Off, /index.md?q=… is a 302 to /?q=…&format=markdown.
        twins: { namedResults: env.SEARCH_NAMED_RESULT_TWINS === '1' },

        savedSearches: {
            maxPerSubject: Math.max(1, int(env.SEARCH_SAVED_MAX_PER_SUBJECT, 50)),
            // Notifications of new matches through OpenVibe.Network (server/saved-notifier.js): off unless
            // SEARCH_SAVED_NOTIFY=1, and then only with OV_OAUTH_CLIENT_SECRET (the Network OAuth client `search`).
            notify: env.SEARCH_SAVED_NOTIFY === '1',
            notifyIntervalMs: Math.max(1000, int(env.SEARCH_SAVED_NOTIFY_INTERVAL_MS, 15 * 60 * 1000)),
            notifyBatch: Math.max(1, int(env.SEARCH_SAVED_NOTIFY_BATCH, 100)),
        },

        // Per-actor limits at the API routes (server/actor-limits.js, roadmap WS-R task 4): the requests
        // one caller may make to a read route per minute and per hour. Indexing, suggest and saved-search
        // changes set their own numbers where they are mounted.
        limits: {
            minute: Math.max(1, int(env.SEARCH_LIMITS_MINUTE, 120)),
            hour: Math.max(1, int(env.SEARCH_LIMITS_HOUR, 3000)),
        },

        // IndexNow (openvibe-shared/indexnow): Search publishes no pages of its own to submit, so
        // there is nothing to ping — only the key file is served, at /<key>.txt, when a key is set.
        // Unset: off, nothing is mounted and nothing is ever sent.
        indexnow: { key: String(env.INDEXNOW_KEY || '').trim() },

        // Removal purge queue (server/purge.js). Every removal is recorded for owners; the
        // Cloudflare purge of a formerly public URL runs only when the token is set.
        purge: {
            cloudflareToken: env.CLOUDFLARE_PURGE_TOKEN || '',
            zones: parseZones(env.CLOUDFLARE_ZONE_IDS),
            // Paths on the removed URL's host purged with it (the product's sitemap, feeds).
            relatedPaths: list(env.CLOUDFLARE_PURGE_RELATED_PATHS, ['/sitemap.xml'])
                .filter(p => /^\/[A-Za-z0-9._~\/-]*$/.test(p)),
            apiBase: strip(env.CLOUDFLARE_API_BASE || 'https://api.cloudflare.com/client/v4'),
            intervalMs: int(env.CLOUDFLARE_PURGE_INTERVAL_MS, 5000),
        },
    };
}

module.exports = { load, parseZones, DEFAULT_EVENT_OWNERS };
