'use strict';
/**
 * Where an agent finds this host's search (plan-agent-web items 04 and 05): /.well-known/agent.json names the
 * /.well-known/search endpoint (server/agent-search.js) in its `search` field, and /.well-known/api-catalog (RFC 9727,
 * a linkset) lists the JSON API and the search endpoint, with a `search` relation. These are the two places
 * openvibe-sdk's agent discovery reads; without them it found no search here while the endpoint answered.
 *
 * The manifest is openvibe-shared/agent-layer's own (agentManifest), with `search` added while the pinned Shared does
 * not add it itself; mounted before the layer, so this answer is the one served. Both documents are public, the same for
 * every caller, and read-only (GET and HEAD).
 */
const { agentManifest } = require('openvibe-shared/agent-layer');

const SEARCH_PATH = '/.well-known/search';
const MANIFEST_PATH = '/.well-known/agent.json';
const CATALOG_PATH = '/.well-known/api-catalog';
const LINKSET_TYPE = 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"';

/** agent.json: the shared manifest and the search endpoint, as an absolute URL. */
function manifestOf(descriptor) {
    const m = agentManifest(descriptor);
    const search = m.search || (m.home ? new URL(descriptor.search || SEARCH_PATH, m.home).href : null);
    return search ? { ...m, search } : m;
}

/** /.well-known/api-catalog (RFC 9727): the APIs this host serves, and its search endpoint. */
function catalogOf(descriptor) {
    const m = manifestOf(descriptor);
    const home = m.home;
    const at = (p) => new URL(p, home).href;
    const linkset = [{
        anchor: at(CATALOG_PATH),
        item: [m.api, m.search].filter(Boolean).map((href) => ({ href })),
    }];
    if (m.api) {
        linkset.push({
            anchor: m.api,
            ...(m.openapi ? { 'service-desc': [{ href: m.openapi, type: 'application/openapi+json' }] } : {}),
            ...(m.docs ? { 'service-doc': [{ href: m.docs, type: 'text/html' }] } : {}),
        });
    }
    if (m.search) linkset.push({ anchor: at('/'), search: [{ href: m.search, type: 'text/markdown' }] });
    return { linkset };
}

/** GET|HEAD /.well-known/agent.json and /.well-known/api-catalog. */
function agentDiscovery(descriptor) {
    const m = manifestOf(descriptor);
    const manifest = JSON.stringify(m);
    const catalog = JSON.stringify(catalogOf(descriptor));
    const catalogLink = `<${new URL(CATALOG_PATH, m.home).href}>; rel="api-catalog"`;
    return (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        const path = req.path;
        let body, type;
        if (path === MANIFEST_PATH) { body = manifest; type = 'application/json; charset=utf-8'; }
        else if (path === CATALOG_PATH) { body = catalog; type = LINKSET_TYPE; }
        else return next();
        res.setHeader('Content-Type', type);
        res.setHeader('Cache-Control', 'public, max-age=3600');
        if (path === CATALOG_PATH) res.setHeader('Link', catalogLink);
        return res.end(req.method === 'HEAD' ? undefined : body);
    };
}

module.exports = { agentDiscovery, manifestOf, catalogOf, SEARCH_PATH };
