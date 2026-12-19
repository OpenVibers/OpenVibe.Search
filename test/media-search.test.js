'use strict';
// Inside-media search (media brain item 163, Search slice): GET /api/v1/search/media fronts
// Media's consent-aware GET /v1/timelines/:objectId/search. Search forwards only allow-listed
// query parameters and the caller's own credential; Media keeps the access/consent decision.
// 400s are mapped to search.bad_query, private/missing objects to one 404, upstream problems
// to search.media_unavailable; nothing is cached and oversized/malformed answers are refused.
const assert = require('assert');
const http = require('http');
const express = require('express');
const { queryRouter } = require('../server/api/query');

const OBJECT = 'med_01K9WC28KB3AXPVD0C9W3E7Y6F';
const USER = 'usr_01K9WC28KB3AXPVD0C9W3E7Y6F';

(async () => {
    const calls = [];
    let responder = null;
    const fetchImpl = async (url, opts) => {
        calls.push({ url: String(url), headers: opts.headers, signal: opts.signal });
        return responder(String(url), opts);
    };
    const auth = {
        async viewer(req) {
            const authorization = String(req.get('Authorization') || '');
            if (authorization === 'Bearer user-token') return { kind: 'user', subject: USER, groups: [], entitlements: [] };
            if (authorization === 'Bearer service-token') {
                const sub = req.get('X-OV-Subject');
                return sub ? { kind: 'service', service: 'svc:search', subject: sub, groups: [], entitlements: [] } : { kind: 'service', service: 'svc:search' };
            }
            return { kind: 'anonymous' };
        },
    };
    const limits = () => (_req, _res, run) => run();
    const app = express();
    app.use(queryRouter({
        config: { mediaUrl: 'http://media.test', mediaTimeoutMs: 1000 }, store: {}, engine: {}, auth, limits, fetchImpl, searcher: {},
    }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (path, headers = {}) => {
        const r = await fetch(base + path, { headers });
        const text = await r.text();
        let body = null;
        try { body = JSON.parse(text); } catch { /* */ }
        return { status: r.status, headers: r.headers, body, text };
    };
    const mediaOk = (extra = {}) => new Response(JSON.stringify({
        object_id: OBJECT, revision: 'rev-1', query: 'hello', from_ms: 0, to_ms: 5000,
        tracks: { transcript: { available: true }, sound: { available: true }, markers: { available: true } },
        matches: [{ kind: 'transcript', at_ms: 1000, end_ms: 2000, text: 'hello there' }], truncated: false, ...extra,
    }), { status: 200, headers: { 'content-type': 'application/json' } });

    try {
        // Anonymous: allow-listed parameters forwarded, no Authorization; Media's answer passes through.
        calls.length = 0;
        responder = async () => mediaOk();
        let r = await get(`/api/v1/search/media?object=${OBJECT}&q=hello&kinds=transcript,sound&from=0&to=5000&limit=10&owner=evil`);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(calls.length, 1);
        const u = new URL(calls[0].url);
        assert.strictEqual(u.origin + u.pathname, `http://media.test/v1/timelines/${OBJECT}/search`);
        assert.deepStrictEqual(Object.fromEntries(u.searchParams), { q: 'hello', kinds: 'transcript,sound', from: '0', to: '5000', limit: '10' });
        assert.strictEqual('owner' in Object.fromEntries(u.searchParams), false, 'unknown parameters are never forwarded');
        assert.strictEqual(calls[0].headers.Authorization, undefined, 'anonymous sends no credential');
        assert.strictEqual(calls[0].headers['X-OV-Viewer-Subject'], undefined);
        assert.strictEqual(r.body.matches[0].text, 'hello there');
        assert.match(String(r.headers.get('cache-control')), /no-store|private/);
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');

        // A person's bearer travels verbatim; Media decides what that person may read.
        calls.length = 0;
        responder = async (_url, opts) => {
            assert.strictEqual(opts.headers.Authorization, 'Bearer user-token');
            return mediaOk();
        };
        r = await get(`/api/v1/search/media?object=${OBJECT}&q=hello`, { Authorization: 'Bearer user-token' });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(calls.length, 1);

        // A delegated service caller: bearer + the verified X-OV-Subject forwarded as X-OV-Viewer-Subject.
        calls.length = 0;
        responder = async (_url, opts) => {
            assert.strictEqual(opts.headers.Authorization, 'Bearer service-token');
            assert.strictEqual(opts.headers['X-OV-Viewer-Subject'], USER);
            return mediaOk();
        };
        r = await get(`/api/v1/search/media?object=${OBJECT}&q=hello`, { Authorization: 'Bearer service-token', 'X-OV-Subject': USER });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(calls.length, 1);

        // Local validation refuses bad input before any Media call.
        const before = calls.length;
        for (const qs of [
            'object=bad%20id&q=hello',
            'q=hello',
            `object=${OBJECT}`,
            `object=${OBJECT}&q=${'x'.repeat(121)}`,
            `object=${OBJECT}&q=hello&kinds=transcript,bogus`,
            `object=${OBJECT}&q=hello&kinds=transcript,transcript`,
            `object=${OBJECT}&q=hello&limit=0`,
            `object=${OBJECT}&q=hello&limit=51`,
            `object=${OBJECT}&q=hello&from=-1`,
            `object=${OBJECT}&q=hello&to=abc`,
        ]) {
            r = await get(`/api/v1/search/media?${qs}`);
            assert.strictEqual(r.status, 400, `${qs} -> ${r.status}`);
            assert.strictEqual(r.body.code, 'search.bad_query', `${qs} -> ${r.text}`);
        }
        assert.strictEqual(calls.length, before, 'no Media call for locally refused queries');

        // Media's own 400 problem becomes search.bad_query with its detail.
        responder = async () => new Response(JSON.stringify({ title: 'Bad Request', code: 'timeline.invalid_query', detail: 'to must be greater than from' }), { status: 400, headers: { 'content-type': 'application/problem+json' } });
        r = await get(`/api/v1/search/media?object=${OBJECT}&q=hello&from=9&to=2`);
        assert.strictEqual(r.status, 400, r.text);
        assert.strictEqual(r.body.code, 'search.bad_query');
        assert.match(r.body.detail, /to must be greater than from/);

        // Private and missing alike are one 404; Media 401 is 401; Media outages and bad answers are 503.
        responder = async () => new Response('{"code":"resource.not_found"}', { status: 404, headers: { 'content-type': 'application/json' } });
        r = await get(`/api/v1/search/media?object=${OBJECT}&q=hello`);
        assert.strictEqual(r.status, 404, r.text);
        assert.strictEqual(r.body.code, 'search.not_found');
        responder = async () => new Response('{"code":"capability.denied"}', { status: 403 });
        r = await get(`/api/v1/search/media?object=${OBJECT}&q=hello`);
        assert.strictEqual(r.status, 404, r.text);
        responder = async () => new Response('{"code":"token.invalid"}', { status: 401 });
        r = await get(`/api/v1/search/media?object=${OBJECT}&q=hello`);
        assert.strictEqual(r.status, 401, r.text);
        assert.strictEqual(r.body.code, 'token.invalid');
        responder = async () => new Response('{"code":"timeline.unavailable"}', { status: 503 });
        r = await get(`/api/v1/search/media?object=${OBJECT}&q=hello`);
        assert.strictEqual(r.status, 503, r.text);
        assert.strictEqual(r.body.code, 'search.media_unavailable');
        responder = async () => { throw new Error('ETIMEDOUT'); };
        r = await get(`/api/v1/search/media?object=${OBJECT}&q=hello`);
        assert.strictEqual(r.status, 503, r.text);
        assert.strictEqual(r.body.code, 'search.media_unavailable');
        responder = async () => new Response('not json', { status: 200 });
        r = await get(`/api/v1/search/media?object=${OBJECT}&q=hello`);
        assert.strictEqual(r.status, 503, r.text);
        responder = async () => new Response(JSON.stringify({ object_id: OBJECT }), { status: 200 });
        r = await get(`/api/v1/search/media?object=${OBJECT}&q=hello`);
        assert.strictEqual(r.status, 503, r.text, 'a 200 without matches is refused');
        responder = async () => new Response('x'.repeat(600 * 1024), { status: 200 });
        r = await get(`/api/v1/search/media?object=${OBJECT}&q=hello`);
        assert.strictEqual(r.status, 503, r.text);
        assert.strictEqual(r.body.code, 'search.media_unavailable');

        console.log('media-search: allow-listed forwarding, credential passthrough incl. delegated viewer, local validation, Media 400/401/403/404/503 mapping, network/timeout/oversized/malformed 503, private no-store');
    } finally {
        await new Promise((r) => server.close(r));
    }
})().catch((e) => { console.error(e); process.exit(1); });
