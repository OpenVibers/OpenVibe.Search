'use strict';
/**
 * OpenVibe.Search entry point.
 *
 *   node server/index.js            (systemd: openvibe-search.service)
 *
 * start() is also what the tests use: it takes a config (server/config.js load()) plus injectable
 * clock/fetch/log, and returns handles to every part.
 */
const { load } = require('./config');
const { openDb } = require('./db');
const { createEngine } = require('./engine/pg');
const { createStore } = require('./store');
const { createServiceOutbox } = require('openvibe-sdk/events');
const contracts = require('openvibe-contracts');
const { jwksClient } = require('openvibe-sdk/auth');
const { gracefulStop, telemetry } = require('openvibe-sdk/service');
const { createPgTelemetrySink, startTelemetryRetention } = require('openvibe-sdk/telemetry');
const { createAuth } = require('./auth');
const { createPurgeQueue, createPurger } = require('./purge');
const { createSavedSearches } = require('./saved');
const { createSearcher } = require('./api/query');
const { createNetworkPush } = require('./network-push');
const { createSavedNotifier } = require('./saved-notifier');
const { createCodeRegistry } = require('./code/registry');
const { createCodeSearch } = require('./code/search');
const { createCodeDeep } = require('./code/deep');
const { createApp } = require('./app');
const accountDataLib = require('./account-data');
const { createNetworkSender, startSubscriptions } = require('openvibe-sdk/account-data');
const { createPgVectorStore } = require('./fabric/vector-store');
const { createEmbeddingClient } = require('./fabric/embed');
const { createEmbedder } = require('./fabric/embedder');
const { createBindings } = require('./fabric/bindings');

async function start({ config, db: givenDb = null, now = () => Date.now(), fetchImpl = globalThis.fetch, networkPush = null, log = console, listen = true, vectorStore: givenVectorStore = null, embeddingClient: givenEmbeddings = null, embedder: givenEmbedder = null } = {}) {
    config = config || load();
    // PostgreSQL (ADR-035): opened and migrated here unless the caller (a test) hands in a migrated handle.
    const db = givenDb || await openDb(config, { log });
    const engine = createEngine(db, { freshness: config.freshness });
    // The index is derived from documents: rebuilt at boot when it disagrees with the documents table.
    const rebuilt = await engine.reconcile();
    if (rebuilt.rebuilt) log.log(`[search] full-text index rebuilt: ${rebuilt.rebuilt} document(s)`);
    const outbox = createServiceOutbox({
        db, source: config.serviceId, eventsUrl: config.events.url, networkInternalUrl: config.networkInternalUrl,
        clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        intervalMs: config.events.relayIntervalMs, log, table: 'service_outbox', now, fetch: fetchImpl,
        eventTypes: ['search.document.indexed', 'search.document.removed'],
        validate: (env) => contracts.validate('events.event-envelope@1', env),
    });
    const purges = createPurgeQueue(db, { config: config.purge, now });
    const purger = createPurger({ db, config: config.purge, fetchImpl, log, now });
    const saved = createSavedSearches(db, { maxPerSubject: config.savedSearches.maxPerSubject, now });
    const store = createStore({ db, engine, outbox, purges, now });
    // Identity keys: the SDK keeps one JWKS client per URL (openvibe-sdk/auth). It serves the last good
    // keys through an outage, refetches at once for an unknown kid (a rotation) and backs off on failure.
    const jwksUrl = `${config.networkInternalUrl}/api/.well-known/jwks`;
    const jwks = jwksClient(jwksUrl, { log, fetch: fetchImpl });
    const auth = createAuth({ config, jwks, log });
    // Semantic ranking (SF-2): the pgvector store (inert on PGlite: available() is false), the AI embedding
    // client, and the job that keeps one embedding per public document. Tests inject a fake vector store.
    const vectorStore = givenVectorStore || createPgVectorStore({ db, model: config.embed.model, dim: config.embed.dim });
    const embeddingClient = givenEmbeddings || createEmbeddingClient({ config, fetchImpl, now, log });
    const embedder = givenEmbedder || createEmbedder({ db, vectors: vectorStore, embeddings: embeddingClient, config, now, log });
    // A hybrid answer's later pages read its first page's vector list (server/fabric/bindings.js).
    const searcher = createSearcher({ config, store, engine, vectorStore, embeddings: embeddingClient, bindings: createBindings({ db, now }), now });
    // Code search sources (server/code): the registry persists the console's switches; the deep mode
    // spends at most two AI runs per signed-in question and is off when the AI client secret is unset.
    const codeRegistry = await createCodeRegistry({ config, db, fetchImpl, now, log }).load();
    const codeSearch = createCodeSearch({ config, registry: codeRegistry, now });
    const codeDeep = createCodeDeep({ config, registry: codeRegistry, search: codeSearch, fetchImpl, now, log });
    // Saved-search notifications through Network: off unless SEARCH_SAVED_NOTIFY=1 with the `search` client's secret.
    let app = null;
    const notifier = createSavedNotifier({
        config, saved, searcher, now, log,
        // The fabric lives in the app (made below); the notifier asks for it at tick time.
        fabric: () => (app && app.locals ? app.locals.fabric : null),
        network: networkPush || createNetworkPush({ config, fetchImpl }),
    });
    const accountData = accountDataLib.create({ db, log });
    const accountSend = config.oauth.clientSecret ? createNetworkSender({ networkInternalUrl: config.networkInternalUrl, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret }) : null;
    app = createApp({ config, db, store, engine, auth, outbox, purges, purger, saved, searcher, notifier, fetchImpl, log, now, vectorStore, embeddings: embeddingClient, accountData, accountSend, codeRegistry, codeSearch, codeDeep });

    // The background refresher is not started under the test runtime (the tests stub the fetch and load
    // the keys once below); a real boot refreshes on an unref'd timer. keyLoaded settles the first load.
    if (config.nodeEnv !== 'test') jwks.start();
    const keyLoaded = jwks.keys().catch(() => null);
    outbox.start();
    purger.start();
    notifier.start();
    embedder.start();
    const pruneTimer = setInterval(async () => { try { await outbox.outbox.prune(); } catch (err) { log.error(`[outbox] prune: ${err.message}`); } }, 6 * 3600 * 1000);
    pruneTimer.unref?.();
    // Expired Search Fabric answers are cheap to keep but pointless to serve; drop them hourly.
    const queryCache = app.locals.queryCache;
    const cachePruneTimer = setInterval(async () => { try { await queryCache.prune(); } catch (err) { log.error(`[fabric] cache prune: ${err.message}`); } }, 3600 * 1000);
    cachePruneTimer.unref?.();
    // Trending searches keep 8 days of counts and 2 of visitors (server/trending.js).
    const trendPruneTimer = setInterval(async () => { try { await app.locals.trending.prune(); } catch (err) { log.error(`[trending] prune: ${err.message}`); } }, 3600 * 1000);
    trendPruneTimer.unref?.();

    let server = null;
    let accountSubscription = null;
    if (listen) {
        server = await new Promise((resolve, reject) => {
            // Socket activation (2026-10-31): systemd's .socket unit holds the listener across restarts, so a deploy
            // queues requests in the kernel instead of answering 502. Without the socket unit, the usual listen.
            const socketActivated = process.env.LISTEN_FDS === '1' && Number(process.env.LISTEN_PID) === process.pid;
            const s = app.listen(...(socketActivated ? [{ fd: 3 }] : [config.port, config.host]), () => resolve(s));
            s.on('error', reject);
        });
        log.log(`[search] listening on http://${config.host}:${server.address().port} (engine ${engine.name})`);
        if (config.events.webhookSecrets.length && config.events.url && config.oauth.clientSecret) {
            accountSubscription = startSubscriptions({
                eventsUrl: config.events.url, endpoint: `http://127.0.0.1:${config.port}/internal/events`, secret: config.events.webhookSecrets[0],
                networkInternalUrl: config.networkInternalUrl, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret, log,
            });
        }
    }

    async function close() {
        clearInterval(pruneTimer);
        if (accountSubscription) accountSubscription.stop();
        clearInterval(cachePruneTimer);
        clearInterval(trendPruneTimer);
        jwks.stop();
        await outbox.stop();
        await purger.stop();
        await notifier.stop();
        await embedder.stop();
        if (server) {
            server.closeAllConnections?.();
            await new Promise(resolve => server.close(() => resolve()));
        }
        if (!givenDb) await db.close();
    }

    return {
        config, db, engine, store, outbox, purges, purger, saved, searcher, notifier, jwks, keyLoaded, auth, app, server, close,
        queryCache, vectorStore, embeddingClient, embedder, fabric: app.locals.fabric, codeRegistry, codeSearch, codeDeep,
    };
}

if (require.main === module) {
    require('dotenv').config();
    start().then((handles) => {
        // SIGTERM/SIGINT (openvibe-sdk/service, docs/service.md's handles family): requests in flight get 8 s,
        // then handles.close() (the prune timer and JWKS refresher stopped, the relay, purger and saved-search
        // notifier stopped, the server closed, the database closed; a rejection exits 1); past 10 s the process exits 1.
        // Request telemetry (openvibe-sdk/service, plan T1): one aggregated sample per route template, method and status
        // class each minute, stored in this service's telemetry_samples table; rows older than 14 days go daily.
        telemetry.init({ service: 'search', sink: createPgTelemetrySink({ db: handles.db, log: console }), skipPrefixes: ['/shared'], intervalMs: 60_000 });
        const telemetryRetention = startTelemetryRetention({ db: handles.db, log: console, olderThanDays: 14 });
        gracefulStop({ name: 'search', server: handles.server, handles, drainMs: 8000, deadlineMs: 10000, stop: [async () => { if (telemetryRetention) await telemetryRetention.stop(); await telemetry.stop(); }] });
    }).catch((err) => {
        console.error(`[search] failed to start: ${err.stack || err}`);
        process.exit(1);
    });
}

module.exports = { start };
