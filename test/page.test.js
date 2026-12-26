'use strict';
/**
 * The public HTML search page (server/web/page.js): works without JavaScript, shows only what an
 * anonymous query may see, escapes everything, never caches, and keeps result pages out of
 * search engines. Non-HTML clients still get the text route index.
 */
const assert = require('assert');
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { boot, request, userToken, doc, suite } = require('./helpers');

const t = suite('page');
let svc;
const html = (p, headers = {}) => request(svc.base, 'GET', p, { headers: { Accept: 'text/html,application/xhtml+xml', ...headers } });
const alice = ids.newId('user');

t('boot', async () => {
    svc = await boot();
    await svc.store.apply(doc({ id: 'pub', title: 'Kestrel <script>alert(1)</script> nesting', summary: 'Kestrel "boxes" & more', body: 'kestrel kestrel', canonical_url: 'https://openvibe.wiki/p/kestrel?a=1&b=2' }));
    await svc.store.apply(doc({ id: 'prv', visibility: 'private', acl: { subjects: [alice] }, title: 'Kestrel private diary', body: 'kestrel' }));
    await svc.store.apply(doc({ id: 'drf', visibility: 'draft', title: 'Kestrel draft', body: 'kestrel' }));
    for (let i = 0; i < 25; i++) await svc.store.apply(doc({ id: `many${i}`, title: `Heron sighting ${i}`, body: 'heron' }));
    for (let i = 0; i < 21; i++) await svc.store.apply(doc({ id: `egret${i}`, title: `Egret count ${i}`, body: 'egret' }));
    await svc.store.apply(doc({ id: 'osp', title: 'Osprey notes', summary: 'Field notes', body: 'An osprey dives for fish at dawn near the kestrel boxes on the river', canonical_url: 'https://openvibe.wiki/p/osprey' }));
});

t('the front page is a search form, indexable, no-store, with a strict CSP', async () => {
    const r = await html('/');
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/html/);
    assert.match(r.text, /<form method="get" action="\/" role="search">/);
    assert.ok(!/noindex/.test(r.text));
    assert.strictEqual(r.headers.get('x-robots-tag'), null);
    // One canonical URL (the browser check found none): the configured origin's front page.
    const canon = r.text.match(/<link rel="canonical" href="([^"]+)">/g) || [];
    assert.strictEqual(canon.length, 1);
    assert.match(canon[0], /href="https?:\/\/[^"/]+\/">$/);
    assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
    assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
    // Scripts come from this site or openvibe.network; the only inline JavaScript is openvibe-shared/shell's
    // navbar/runtime boot and the footer init, each allowed by its own sha256 (never 'unsafe-inline').
    const csp = r.headers.get('content-security-policy');
    // Plus Cloudflare Web Analytics, which Cloudflare injects at the edge (the privacy text discloses it).
    assert.match(csp, /script-src 'self' https:\/\/openvibe\.network https:\/\/static\.cloudflareinsights\.com 'sha256-[^']+'/);
    // And the Events realtime stream, for release notifications (release-watch, openvibe-shared 1.17).
    // The Events realtime stream, for release notifications (release-watch, openvibe-shared 1.17), and OpenVibe.Chat
    // for the navbar's Messages count (openvibe-shared 4.130.0).
    assert.match(csp, /connect-src 'self' https:\/\/openvibe\.network https:\/\/openvibe\.media https:\/\/cloudflareinsights\.com https:\/\/openvibe\.events https:\/\/openvibe\.chat;/);
    assert.match(csp, /manifest-src 'self';/, 'its own web manifest loads (default-src none refused it)');
    assert.ok(!/script-src[^;]*unsafe-inline/.test(csp), 'no inline script allowed by default');
    const allowed = [...(/script-src ([^;]*)/.exec(csp)[1]).matchAll(/'sha256-([^']+)'/g)].map((m) => m[1]);
    const scripts = [...r.text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    let inline = 0;
    for (const [, attrs, body] of scripts) {
        if (/type="application\/(json|ld\+json)"/.test(attrs)) continue;
        const src = (/src="([^"]+)"/.exec(attrs) || [])[1];
        if (src) {
            assert.strictEqual(body.trim(), '', 'a script with src has no body');
            assert.ok(src.startsWith('/') || src.startsWith('https://openvibe.network/'), `script from this site or openvibe.network: ${src}`);
            continue;
        }
        inline++;
        assert.ok(allowed.includes(crypto.createHash('sha256').update(body, 'utf8').digest('base64')), `inline script allowed by its hash: ${body.slice(0, 60)}`);
    }
    assert.strictEqual(inline, 2, 'the shell boot and the footer init');
    // The front page opens with the showcase kit (openvibe-shared/showcase): its hero is the one h1, its sheet is
    // same-origin (style-src 'self'), and the sources to browse link their filtered searches.
    assert.ok(r.text.includes('class="sc-hero') && r.text.includes('<section class="sc-sec" id="sources"'), 'hero and sources');
    assert.match(r.text, /<link rel="stylesheet" href="\/shared\/showcase\.css\?v=[^"]+">/);
    assert.match(csp, /style-src 'self' 'unsafe-inline' https:\/\/openvibe\.network;/);
    assert.strictEqual((r.text.match(/<h1[\s>]/g) || []).length, 1, 'one h1');
    assert.ok(r.text.includes('href="/?owner=wiki"'), 'browse the wiki');
    assert.ok(r.text.indexOf('class="sc-hero') < r.text.indexOf('role="search"'), 'the search form follows the hero');
    assert.match(r.text, /OpenVibeNavbar\.init\(\{"service":"search"/, 'the shell boots the navbar');
    assert.match(r.text, /OpenVibeFooter\.init\(\{"service":"search"[^)]*"mount":"#ov-footer"/, 'the footer is upgraded in place');
    // The rendered head (openvibe-shared/shell): one title, the canonical, robots, the AI summary and JSON-LD.
    const head = r.text.slice(0, r.text.indexOf('</head>'));
    assert.strictEqual((head.match(/<title>/g) || []).length, 1);
    assert.match(head, /<title>OpenVibe\.Search: search every OpenVibe site at once<\/title>/);
    assert.match(head, /<link rel="canonical" href="https?:\/\/[^"/]+\/">/);
    assert.match(head, /<meta name="robots" content="index, follow[^"]*">/);
    assert.match(head, /<meta name="description" content="Search jobs, streams, clips, blog posts, hosting plans, coupons, reviews, tools and help from every OpenVibe site in one place\.">/);
    assert.match(head, /<meta name="ai-summary" content="[^"]+">/);
    assert.match(head, /<script type="application\/ld\+json">/);
    assert.ok(head.includes('data-ov-icon="network"') && head.includes('<link rel="apple-touch-icon" href="https://openvibe.network/assets/'), 'the network app icons');
    assert.ok(head.includes('<meta name="color-scheme" content="light dark">') && head.includes('<style>'), 'the page\'s own head');
    // JSON-LD on the front page only: the WebSite (with its SearchAction), the search application, what the index holds
    // (an ItemList of the sources the page links) and the questions it shows (FAQPage).
    const ld = [...r.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
    // (and the WebPage of the AI summary).
    assert.deepStrictEqual(ld.map((o) => o['@type']), ['WebSite', 'Organization', 'WebApplication', 'ItemList', 'FAQPage', 'WebPage']);
    assert.strictEqual(ld[0].potentialAction.target.urlTemplate.endsWith('/?q={search_term_string}'), true);
    assert.strictEqual(ld[0].url, 'https://search.openvibe.network');
    assert.ok(ld[2].url.endsWith('/'));
    assert.ok(r.text.includes('<div id="navbar-mount"') && r.text.includes('id="ov-footer"'), 'the OpenVibe Frame (4.190.0: the mount wraps the server-rendered nav, with the site name\u2019s dropdown inside)');
    assert.ok(r.text.includes('data-ov-shipped="latest" data-service="search" href="/updates"'), 'what shipped');
    // Boost (openvibe-shared 2.2.0): every page carries the release marker and the swap script, and <main id="main">
    // is the element that changes, so a same-release move happens in place (any doubt is a normal load).
    assert.match(r.text, /<meta name="ov-boost" content="search@[^"]+">/);
    assert.match(r.text, /<script src="\/shared\/boost\.js\?v=[^"]+" data-main="#main" defer><\/script>/);
    assert.ok(r.text.includes('<main id="main" class="front">'), 'the changing part');
});

t('/updates is the shared log; the old Frame init script is gone', async () => {
    assert.strictEqual((await fetch(`${svc.base}/frame-init.js`)).status, 404);
    const r = await html('/updates');
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('What shipped on OpenVibe.Search') && r.text.includes('data-ov-shipped="log" data-service="search"'));
    assert.match(r.text, /<link rel="canonical" href="https?:\/\/[^"/]+\/updates">/);
    assert.strictEqual((r.text.match(/<h1[\s>]/g) || []).length, 1, 'one heading: the log\'s own');
    assert.match(r.text, /<meta name="ov-boost" content="search@[^"]+">/);
    assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
});

t('results show public documents only, escaped, linked to their canonical URL, noindex', async () => {
    const r = await html('/?q=kestrel');
    assert.ok(!r.text.includes('sc-hero') && !r.text.includes('showcase.css'), 'a result page has no showcase');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.match(r.text, /<meta name="robots" content="noindex, nofollow">/);
    assert.ok(!/rel="canonical"/.test(r.text), 'a result page is noindex: no canonical');
    assert.ok(!/application\/ld\+json|ai-summary/.test(r.text), 'no JSON-LD or AI summary on a result page');
    assert.ok(r.text.includes('Kestrel &lt;script&gt;alert(1)&lt;/script&gt; nesting'));
    assert.ok(!r.text.includes('<script>alert(1)'));
    assert.ok(r.text.includes('href="https://openvibe.wiki/p/kestrel?a=1&amp;b=2"'));
    assert.match(r.text, /<mark>Kestrel<\/mark>|<mark>kestrel<\/mark>/);
    assert.ok(!/private diary|Kestrel draft/.test(r.text));
});

t('a result says where it comes from, and a passage that only repeats the title gives way to the summary', async () => {
    const r = await html('/?q=kestrel');
    // The source row: the site's monogram, its name, the kind of document and the day.
    assert.match(r.text, /<div class="r-src"><span class="r-ic r-ic--ov" aria-hidden="true"><svg viewBox="0 0 48 48"[^]*?<\/svg><\/span><span class="r-site">OpenVibe\.Wiki<\/span><span class="r-kind">Wiki page<\/span><span class="r-views" data-ov-view-count><\/span><time datetime="[^"]+">[A-Z][a-z]{2} \d{1,2}(, \d{4})?<\/time><\/div>/);
    assert.ok(r.text.includes('.r-ic--ov .ovi-comet, .r-ic--ov .ovi-prog { display: none; }'), 'the ring icon stays still: nothing spins');
    // "kestrel kestrel" says nothing the title does not: the summary is shown instead, escaped.
    const pub = r.text.slice(r.text.indexOf('href="https://openvibe.wiki/p/kestrel'));
    assert.match(pub.slice(0, 400), /<p class="snip">Kestrel &quot;boxes&quot; &amp; more<\/p>/);
    // A passage with words of its own keeps its highlight.
    const osp = r.text.slice(r.text.indexOf('href="https://openvibe.wiki/p/osprey"'));
    assert.match(osp.slice(0, 600), /<p class="snip">[^<]*<mark>kestrel<\/mark>/i);
    // A compact heading on a result page; the Alpha note moves to the foot.
    assert.match(r.text, /<h1 class="h-compact"><a href="\/">OpenVibe\.Search<\/a><\/h1>/);
    assert.ok(!r.text.includes('<p class="lede">'));
    assert.match(r.text, /Alpha: the index holds only what the sites have sent so far\./);
});

t('a search narrowed to one site has a row to widen it again', async () => {
    const r = await html('/?q=heron&owner=wiki');
    assert.match(r.text, /<nav class="r-filter" aria-label="Narrow to one site"><a class="chip" href="\/\?q=heron">All sites<\/a><a class="chip on" href="\/\?q=heron&amp;owner=wiki" aria-current="page">Wiki<\/a><\/nav>/);
});

t('a signed-in cookie adds that person\'s documents; a bad cookie searches as anonymous', async () => {
    const mine = await html('/?q=kestrel', { Cookie: `ov_token=${userToken({ subjectId: alice, aud: ['openvibe.search'] })}` });
    assert.match(mine.text, /Kestrel private diary/);
    const bad = await html('/?q=kestrel', { Cookie: 'ov_token=not.a.jwt' });
    assert.strictEqual(bad.status, 200);
    assert.ok(!/private diary/.test(bad.text));
    const badBearer = await html('/?q=kestrel', { Authorization: 'Bearer nope.nope.nope' });
    assert.strictEqual(badBearer.status, 200, 'the page never answers 401');
});

t('paging with More results, filters carried along, and an honest empty state', async () => {
    const p1 = await html('/?q=heron&owner=wiki');
    const more = /<a class="more" href="\/\?([^"]+)">/.exec(p1.text);
    assert.ok(more, 'a next-page link');
    const qs = more[1].replace(/&amp;/g, '&');
    assert.match(qs, /owner=wiki/);
    const p2 = await html(`/?${qs}`);
    const titles = (s) => [...s.matchAll(/Heron sighting (\d+)/g)].map(m => m[1]);
    assert.strictEqual(titles(p1.text).length, 20);
    assert.strictEqual(titles(p2.text).length, 5);
    assert.ok(!titles(p2.text).some(x => titles(p1.text).includes(x)));
    const e1 = await html('/?q=egret&owner=wiki');
    const eMore = /<a class="more" href="\/\?([^"]+)">/.exec(e1.text);
    assert.ok(eMore, 'a next-page link for the exact first page');
    for (let i = 0; i < 21; i++) await svc.store.remove('wiki', 'page', `egret${i}`);
    const ep = await html(`/?${eMore[1].replace(/&amp;/g, '&')}`);
    assert.strictEqual((ep.text.match(/Egret count \d+/g) || []).length, 0, 'the exhausted tail has no results');
    assert.match(ep.text, /No more results\./);
    assert.ok(!/Clear the search/.test(ep.text), 'the exhausted cursor omits the reset');
    const none = await html('/?q=nothingmatcheszzz');
    assert.match(none.text, /Nothing found/);
    assert.match(none.text, /Clear the search/);
    assert.match(none.text, /<a href="\/">Clear the search<\/a>/);
    const bad = await html('/?q=x&owner=Not%20Valid');
    assert.strictEqual(bad.status, 400);
    assert.match(bad.text, /owner is malformed/);
});

t('a browser that asks for a missing page gets the site 404 page; an API client the problem document', async () => {
    const r = await html('/no-such-page-xyz');
    assert.strictEqual(r.status, 404);
    assert.match(r.headers.get('content-type'), /^text\/html/);
    assert.ok(r.text.includes('<h1 id="ovk-gone-h" class="ovk-gone-title">Page not found</h1>'), r.text.slice(0, 300));
    assert.match(r.text, /<section class="ovk-gone[^"]*" aria-labelledby="ovk-gone-h">/, 'the shared not-found card (12-13)');
    assert.match(r.text, /kit[^"]*\.css/, 'the kit\'s stylesheet');
    assert.match(r.text, /There is no page at this address on [^<]+\. The link may be old or mistyped\./);
    assert.ok(r.text.includes('id="navbar-mount"'), 'the page is in the site Frame');
    assert.ok(r.text.includes('<meta name="robots" content="noindex, nofollow">'));
    assert.strictEqual(r.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.match(r.text, /class="ovk-btn ovk-btn--primary"[^>]*href="\/"|href="\/"[^>]*class="ovk-btn ovk-btn--primary"/, 'home is the first way back');
    for (const href of ['/saved', '/updates']) assert.ok(r.text.includes(`href="${href}"`), `a way on to ${href}`);
    assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
    const api = await request(svc.base, 'GET', '/api/no-such', { headers: { Accept: 'text/html' } });
    assert.strictEqual(api.status, 404);
    assert.match(api.headers.get('content-type'), /problem\+json/);
    const notHtml = await request(svc.base, 'GET', '/no-such-page-xyz', { headers: { Accept: 'application/json' } });
    assert.strictEqual(notHtml.status, 404);
    assert.match(notHtml.headers.get('content-type'), /problem\+json/);
});

t('a client that asks for text/plain gets the text route index; robots.txt keeps result pages out', async () => {
    const r = await request(svc.base, 'GET', '/', { headers: { accept: 'text/plain' } });
    assert.match(r.headers.get('content-type'), /text\/plain/);
    assert.match(r.text, /GET {4}\/api\/v1\/search/);
    assert.match(r.text, /saved-searches/);
    const robots = await request(svc.base, 'GET', '/robots.txt');
    assert.match(robots.text, /Disallow: \/\?/);
    assert.match(robots.text, /Disallow: \/api\//);
});

t('the filter chips are a finger\'s target on a touch screen (UI note #848)', async () => {
    const r = await html('/?q=kestrel');
    const css = r.text;
    const base = css.indexOf('.chip { flex: none;');
    const touch = css.indexOf('@media (pointer: coarse) { .chip { min-height: 44px; } }');
    assert.ok(base >= 0 && touch > base, 'a 44 px chip on a touch screen, after the 36 px base rule so it wins');
});

// The review of #511: a page whose results were all shown before said "No more results." above its More link.
t('an empty page that still has a next cursor says more results follow, not that they ended', async () => {
    const express = require('express');
    const { pageRouter } = require('../server/web/page');
    const answers = [{ results: [], next_cursor: 'more' }, { results: [], next_cursor: null }];
    const app = express();
    app.use(pageRouter({ searcher: { run: async () => ({ ...answers.shift(), explain: { ranking: 'hybrid' } }) }, auth: { viewer: async () => null } }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const get = (p) => request(base, 'GET', p, { headers: { Accept: 'text/html' } });
        const middle = await get('/?q=kite&cursor=abc');
        assert.strictEqual(middle.status, 200, middle.text);
        assert.ok(!/No more results/.test(middle.text), 'not the end');
        assert.match(middle.text, /More results follow\./);
        assert.match(middle.text, /<a class="more" href="\/\?q=kite&amp;cursor=more">More results<\/a>/);
        const end = await get('/?q=kite&cursor=more');
        assert.match(end.text, /No more results\./);
        assert.ok(!/class="more"/.test(end.text));
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

t('shutdown', async () => { await svc.stop(); });

t.run();
