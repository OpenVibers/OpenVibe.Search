'use strict';
/**
 * The public search page at search.openvibe.network: server-rendered, works without JavaScript,
 * same searcher and visibility rules as GET /api/v1/search (anonymous = public, published,
 * indexable documents only; an ov_token cookie for this host adds its person's ACL matches).
 *
 *   GET /             search form; ?q= results, ?owner= / ?type= filters, ?cursor= next page
 *   GET /robots.txt   the front page and /updates may be crawled, result pages and the API not
 *   GET /llms.txt     what this site is, its public pages and its public endpoints (openvibe-shared/seo)
 *   GET /llms-full.txt the public routes and public JSON endpoints, one line of text each
 *   GET /sitemap.xml  the public pages, with lastmod from the newest public document (never the clock)
 *
 * Search answers are no-store (a document that leaves the index leaves this page at once) and result
 * pages are noindex. Clients that do not ask for HTML get the plain-text route index at /.
 */
const { AsyncLocalStorage } = require('async_hooks');
const express = require('express');
const ovServe = require('openvibe-shared/serve');
const seo = require('openvibe-shared/seo');
const cache = require('openvibe-shared/cache-policy');
const { AuthError, ANONYMOUS } = require('../auth');
const { QueryError, one } = require('../api/query');
const seoPages = require('../seo-pages');
const { PUBLIC_PATH_RE: TWINNED_PATH_RE } = require('./agent-pages');

const SITE_NAME = 'OpenVibe.Search';
const SITE_DESCRIPTION = 'Search jobs, streams, clips, blog posts, hosting plans, coupons, reviews, tools and help from every OpenVibe site in one place.';
const FRONT_TITLE = 'OpenVibe.Search: search every OpenVibe site at once';

// The deployed release (app.js sets it from openvibe-shared/release): openvibe-shared/boost swaps a page in
// place only between pages of the same release, and does a normal load across a deploy.
let RELEASE = 'dev';
function setRelease(id) { if (id) RELEASE = String(id); }

// The OpenVibe Frame (navbar, footer, "shipped" views, themes) comes from openvibe.network; openvibe-shared/shell
// renders the document and boots the navbar from one inline script, and FOOTER_INIT upgrades the footer.
const NETWORK = 'https://openvibe.network';
// Cloudflare Web Analytics: Cloudflare injects its beacon at the edge and the privacy text says it may measure
// performance; script-src loads the beacon, connect-src is where it reports.
const CF_BEACON = 'https://static.cloudflareinsights.com', CF_REPORT = 'https://cloudflareinsights.com';
// The Events realtime stream: release notifications (release-watch's EventSource, openvibe-shared 1.17).
const EVENTS = 'https://openvibe.events';
// The navbar's Messages count (OpenVibe.Chat /api/dm/unread, openvibe-shared 4.130.0).
const CHAT = 'https://openvibe.chat';
const shell = require('openvibe-shared/shell');
const showcase = require('openvibe-shared/showcase');
const { DEFAULT_EVENT_OWNERS } = require('../config');
const frame = require('openvibe-shared/frame');
// One place: the search itself. What shipped is the footer's Updates link on every site (Shared 4.22), and the
// OpenVibe menu by the logo lists every site.
const LINKS = [{ label: 'Search', href: '/', icon: 'search' }];
// The shell options every page shares: the navbar it boots and the noscript nav and footer it renders.
const FRAME = {
    name: SITE_NAME, lang: 'en', navLinks: LINKS,
    navbar: { service: 'search', apiBase: NETWORK, sessionUrl: '/auth/me', loginUrl: '/auth/login?next={path}', logoutUrl: '/auth/logout?next={url}', silentLogin: '/auth/login?silent=1&next={url}', links: LINKS },
    footer: { service: 'search', variant: 'compact', updates: '/updates' },
};
const FOOTER = { service: 'search', variant: 'compact', mount: '#ov-footer', brandName: SITE_NAME, updates: '/updates' };
const FOOTER_INIT = `window.addEventListener('DOMContentLoaded', function () { try { OpenVibeFooter.init(${JSON.stringify(FOOTER).replace(/</g, '\\u003c')}); } catch (e) { /* the Frame is optional */ } });`;
// manifest-src 'self': the page links its own web manifest (/shared/manifest/search.webmanifest), which default-src 'none'
// refused in every visitor's console (2026-10-24).
// The two inline scripts are constant (the shell's boot depends only on FRAME), so script-src allows exactly
// them by hash and still has no 'unsafe-inline'.
const sha256 = (js) => `'sha256-${require('crypto').createHash('sha256').update(js, 'utf8').digest('base64')}'`;
const INLINE = [...shell.scripts(FRAME).matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).concat(FOOTER_INIT);
const CSP = `default-src 'none'; script-src 'self' ${NETWORK} ${CF_BEACON} ${INLINE.map(sha256).join(' ')} 'inline-speculation-rules'; connect-src 'self' ${NETWORK} https://openvibe.media ${CF_REPORT} ${EVENTS} ${CHAT}; style-src 'self' 'unsafe-inline' ${NETWORK}; img-src 'self' data: https:; font-src 'self' ${NETWORK}; manifest-src 'self'; media-src 'self' blob: https:; frame-src ${NETWORK} ${CHAT}; form-action 'self' ${NETWORK}; base-uri 'none'; frame-ancestors 'none'`;
const ICON_LINKS = require('openvibe-shared/app-icon').headTags({ site: 'network', iconBase: `${NETWORK}/assets` }).split('\n').filter((l) => l.startsWith('<link') && !/rel="manifest"/.test(l)).join('\n');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Only http(s) links are rendered as links; anything else is shown as text. */
function safeHref(url) {
    try {
        const u = new URL(url);
        return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
    } catch { return null; }
}

function dateOf(iso) {
    const t = Date.parse(iso || '');
    return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : '';
}

const TEXT_INDEX = [
    'OpenVibe.Search: permission-aware search over documents the network\'s services index.',
    '',
    'GET    /?q=                                                   search page (HTML)',
    'GET    /api/v1/search?q=&owner=&type=&facet.<key>=&cursor=   query (anonymous: public only)',
    'GET    /api/v1/suggest?q=                                     title suggestions',
    'GET    /api/v1/search/code?q=&lang=&repo=&licence=&limit=     code search (GitHub, Sourcegraph, our forge)',
    'POST   /api/v1/search/code/deep                               cited code answer (signed in, metered AI)',
    'GET    /api/v1/documents/:owner/:type/:id                     one document the caller may see',
    'GET    /api/v1/saved-searches, POST, GET/DELETE /:id, GET /:id/results   saved searches (signed in)',
    'PUT    /api/v1/documents/:owner/:type/:id                     index (owner, search.document.write)',
    'DELETE /api/v1/documents/:owner/:type/:id?revision=           tombstone (owner)',
    'GET    /api/v1/owners/:owner/documents                        reconciliation (owner)',
    'POST   /api/v1/owners/:owner/reconcile                        retire what the owner no longer lists (owner)',
    'GET    /api/v1/owners/:owner/removals?after=                  removal feed for caches and sitemaps (owner)',
    'POST   /internal/events                                       OpenVibe.Events delivery (signed, host-local)',
    'GET    /api/health, /api/ready, /release.json',
    '',
    'Source: https://github.com/OpenVibers/OpenVibe.Search',
    '',
].join('\n');

/**
 * The home page's JSON-LD: the WebSite (with the sitelinks SearchAction that is this site's whole
 * purpose) and OpenVibe.Search as the web application it is. Nothing private: both nodes describe
 * the public front page only.
 */
function homeJsonLd(origin, data = null) {
    const described = seoPages.pageOf('home');
    return [
        ...described.jsonLd,
        seo.jsonLd.softwareApp({ name: SITE_NAME, url: `${origin}/`, description: described.answer, category: 'SearchApplication' }),
        // What the index holds, as a list of the filtered searches the page links (only when the page shows them).
        data && data.coverage.length ? seo.jsonLd.itemList('What OpenVibe.Search holds', sourcesOf(data).map((r) => ({ name: (SOURCES[r.owner] || [r.owner])[0], url: `${origin}/?owner=${encodeURIComponent(r.owner)}` })), { url: `${origin}/` }) : null,
        seo.jsonLd.faq(FAQ.map(([q, a]) => ({ q, a }))),
    ].filter(Boolean);
}

/** robots.txt: the same Disallows this site already had, plus the sitemap and the AI/search bots by name. */
function robotsTxt(origin) {
    return [
        '# openvibe.search automated-consumer policy: search engines and AI crawlers may read the front',
        '# page and the update log. Result pages carry their own X-Robots-Tag: noindex, and the API, the',
        '# Events webhook and owner writes are not for crawling.',
        seo.robotsTxt({ sitemaps: [`${origin}/sitemap.xml`], allow: ['/$', '/updates'], disallow: ['/?', '/api/', '/internal/', '/console'], costly: ['/?'] }),   // a query runs the engines (quota)
        `# Agent manifest: ${origin}/.well-known/agent.json`,
    ].join('\n');
}

function commandLine(origin) {
    return `## Command line

Public search results, API paths, release and Markdown with curl and jq:

\`\`\`sh
curl -fsS "${origin}/api/v1/search?q=fixture" | jq '.results | map({title, canonical_url})'
curl -fsS "${origin}/openapi.json" | jq '.paths | keys | length'
curl -fsS "${origin}/release.json" | jq '{service, release}'
curl -fsS -H "Accept: text/markdown" "${origin}/" | head -20
\`\`\``;
}

/** /llms.txt: what this site is, its public pages and its public machine-readable endpoints. */
function llmsTxt(origin) {
    const llms = seo.llmsTxt({
        name: SITE_NAME,
        summary: `The search service of the OpenVibe network: one permission-aware index over what the network's services have published. ${SITE_DESCRIPTION}`,
        details: 'The index holds only what the services have sent so far (Alpha: it is young). Anonymous callers see public, published, indexable documents only; a browser with an ov_token cookie also gets that person\'s own restricted matches. Private, draft and deleted documents are never listed or returned, and a document that is removed or made private leaves the results at once. Result pages are noindex; this file lists pages and public endpoints only, never a person\'s saved searches or the owner API. MCP server: POST https://search.openvibe.network/mcp (JSON-RPC 2.0): agents call openvibe_search and openvibe_search_providers.',
        markdown: true,
        base: origin,
        sections: [
            { title: 'Pages', links: [
                { ...seoPages.pageOf('home').llms, url: `${origin}/` },
            ] },
            // A JSON API is what an agent came for, not something to skip (AGT-5 review).
            { title: 'API', links: [
                { title: 'Search API', url: `${origin}/api/v1/search?q=`, note: 'JSON results; anonymous = public documents only' },
                { title: 'Suggest API', url: `${origin}/api/v1/suggest?q=`, note: 'title suggestions (JSON)' },
                { title: 'OpenAPI 3.1 document', url: `${origin}/openapi.json`, note: 'the public Search API' },
                { title: 'Search for agents', url: `${origin}/.well-known/search?q=`, note: 'Markdown passages from every OpenVibe site and the open web (GET or QUERY)' },
                { title: 'Agent descriptor', url: `${origin}/.well-known/agent.json`, note: 'API, OpenAPI, MCP, search and policy' },
                { title: 'API catalog', url: `${origin}/.well-known/api-catalog`, note: 'RFC 9727: the API and the search endpoint' },
                { title: 'MCP servers', url: `${origin}/.well-known/mcp.json`, note: "Search's MCP server and the OpenVibe network MCP server" },
                { title: 'The OpenVibe network for agents', url: 'https://openvibe.network/agents', note: 'every site and tool, MCP tools and CLI recipes' },
            ] },
        ],
        optional: [
            { ...seoPages.pageOf('updates').llms, url: `${origin}/updates` },
            { title: 'Sitemap', url: `${origin}/sitemap.xml` },
            { title: 'robots.txt', url: `${origin}/robots.txt` },
            { title: 'Release', url: `${origin}/release.json`, note: 'the deployed release manifest (JSON)' },
            { title: 'OpenVibe.Network', url: 'https://openvibe.network/', note: 'accounts and the network directory' },
            { title: 'Source', url: 'https://github.com/OpenVibers/OpenVibe.Search' },
        ],
    });
    return llms.includes('\n## Optional\n')
        ? llms.replace('\n## Optional\n', `\n${commandLine(origin)}\n\n## Optional\n`)
        : `${llms}\n${commandLine(origin)}`;
}

/**
 * /llms-full.txt: the public route index and the public JSON endpoints, one line of text each, so an
 * agent sees what this origin serves without fetching anything. It carries routes only — never a
 * search result, a document or a person's data — and maxBytes caps it like the shared module's other
 * full-text files (the list is fixed, so it sits far under the cap).
 */
function llmsFullTxt(origin) {
    return seo.llmsFull({
        site: SITE_NAME,
        summary: `The public routes and public JSON endpoints of ${SITE_NAME}, one line each. ${SITE_DESCRIPTION}`,
        base: origin,
        maxBytes: 512 * 1024,
        sections: [
            // Recipes first so the 512 KiB truncation drops pages, never the command line.
            { title: 'Command line', pages: [{ title: 'curl and jq recipes', url: `${origin}/llms.txt`, text: commandLine(origin).replace(/^## Command line\n\n/, '') }] },
            { title: 'Public routes', pages: [
                { title: 'Search page', url: `${origin}/`, text: 'The HTML search page; ?q=, ?owner= and ?type= search. Result pages are noindex.' },
                { title: 'What shipped', url: `${origin}/updates`, text: "This site's update log." },
                { title: 'robots.txt', url: `${origin}/robots.txt`, text: 'Crawl rules: the front page and /updates may be crawled, result pages and the API may not.' },
                { title: 'Sitemap', url: `${origin}/sitemap.xml`, text: 'The public pages, with lastmod from the newest public document.' },
                { title: 'llms.txt', url: `${origin}/llms.txt`, text: "This site's map for language-model crawlers." },
                { title: 'llms-full.txt', url: `${origin}/llms-full.txt`, text: 'This file: the routes above and the JSON endpoints below, one line each.' },
            ] },
            { title: 'Public JSON endpoints', pages: [
                { title: 'Search API', url: `${origin}/api/v1/search?q=`, text: 'JSON results; anonymous callers see public, published, indexable documents only.' },
                { title: 'Suggest API', url: `${origin}/api/v1/suggest?q=`, text: 'JSON title suggestions for the given prefix.' },
                { title: 'Code search API', url: `${origin}/api/v1/search/code?q=`, text: 'Merged, de-duplicated code results from GitHub, Sourcegraph public and OpenVibe Git; public code only.' },
                { title: 'Deep code search API', url: `${origin}/api/v1/search/code/deep`, text: 'A cited answer over code for a signed-in person, using two metered AI runs (POST).' },
                { title: 'Health', url: `${origin}/api/health`, text: 'Liveness: status, service and version (JSON).' },
                { title: 'Readiness', url: `${origin}/api/ready`, text: 'Readiness of the database and the optional dependencies (JSON).' },
                { title: 'Release', url: `${origin}/release.json`, text: 'The deployed release manifest (JSON).' },
            ] },
        ],
    });
}

/**
 * /sitemap.xml over the public pages. lastmod comes from the data, never from the clock: the front
 * page carries the newest content time among the public, indexable documents (so an empty index
 * leaves it off), and /updates carries the deployed release's date.
 */
function sitemapXml(origin, { indexLastmod = null, releasedAt = null } = {}) {
    // The same descriptions as each page's head and twin; the data dates stay the caller's hints.
    const entries = seoPages.sitemapEntries({ indexLastmod, releasedAt });
    return seo.sitemapXml(entries);
}

// The front page's "browse by source" cards: each source the index accepts, with what it sends, linking to its filtered
// search (?owner=, which lists that source's public documents). Names and lines only; nothing here is counted or claimed.
const SOURCES = {
    wiki: ['OpenVibe.Wiki', 'Wiki pages with their sources and history.'],
    blog: ['OpenVibe.Blog', 'Posts from every blog on the network.'],
    news: ['OpenVibe.News', 'Source-backed stories.'],
    reviews: ['OpenVibe.Reviews', 'Reviews and the evidence behind them.'],
    deals: ['OpenVibe.Deals', 'Deals people found.'],
    coupons: ['OpenVibe.Coupons', 'Coupon codes with their restrictions and reports.'],
    trade: ['OpenVibe.Trade', 'Watchlists and sourced market context, with no orders or custody.'],
    community: ['OpenVibe.Community', 'Public pastes and posts.'],
    live: ['OpenVibe.Live', 'Channels, streams and clips.'],
    media: ['OpenVibe.Media', 'Public videos, clips and files.'],
    codes: ['OpenVibe.Codes', 'The developer docs and API reference.'],
    games: ['OpenVibe.Games', 'Browser games and the worlds players build.'],
    tools: ['OpenVibe.Tools', 'Every online tool, by what it does.'],
    sources: ['OpenVibe.Sources', 'The registry of news and data sources.'],
    work: ['OpenVibe.Work', 'Job listings from open boards, each linked to the original.'],
    rent: ['OpenVibe.Rent', 'City pages with what rent costs there and every rental site\'s search for it.'],
    help: ['OpenVibe.Help', 'Answers about every OpenVibe site.'],
    inventory: ['OpenVibe.Inventory', 'Items, badges and effects you can earn and wear.'],
    quest: ['OpenVibe.Quest', 'Quests across the network and the badges they give.'],
    host: ['OpenVibe.Host', 'Hosting plans and offers, compared by price.'],
    'media-hub': ['OpenVibe.Video', 'Videos people upload and record, with AI captions.'],
    food: ['OpenVibe.Food', 'Budget recipes, costed from the food list.'],
    bot: ['OpenVibe.Bot', 'The robots you can drive from a browser, and how to connect each.'],
    shoes: ['OpenVibe.Shoes', 'Shoe models with every store\'s price, the history and the size curve.'],
    tours: ['OpenVibe.Tours', 'Places to see, cities and self-guided walks, from OpenStreetMap and Wikivoyage.'],
    meme: ['OpenVibe.Meme', 'Running jokes, catchphrases and memes, with where each one started.'],
    exchange: ['OpenVibe.Exchange', 'Themes, templates and add-ons people share, with their permissions and licence.'],
    report: ['OpenVibe.Report', 'The Rundown: what streamers talked about, topic by topic.'],
    design: ['OpenVibe.Design', 'Icons and themes for every OpenVibe site, free to download.'],
};
const ICON_OF = { sources: 'docs', 'media-hub': 'video' };
// What a count of each kind is called on the front page ("10,621 job listings"); a kind not named here is "documents".
const KIND_WORDS = {
    'work/job': ['job listing', 'job listings'], 'community/paste': ['paste', 'pastes'], 'community/thread': ['forum thread', 'forum threads'],
    'reviews/entity': ['place or product', 'places and products'], 'rent/city': ['rental city page', 'rental city pages'], 'rent/homes_city': ['homes city page', 'homes city pages'],
    'live/vod': ['recorded stream', 'recorded streams'], 'live/clip': ['clip', 'clips'], 'live/channel': ['channel', 'channels'], 'live/doc': ['guide', 'guides'], 'host/tld': ['domain ending', 'domain endings'],
    'host/plan': ['hosting plan', 'hosting plans'], 'host/provider': ['hosting provider', 'hosting providers'], 'tools/tool': ['tool', 'tools'], 'coupons/coupon': ['coupon', 'coupons'],
    'coupons/merchant': ['store', 'stores'], 'help/article': ['help article', 'help articles'], 'blog/post': ['blog post', 'blog posts'], 'inventory/definition': ['item', 'items'],
    'quest/quest': ['quest', 'quests'], 'bot/model': ['robot model', 'robot models'], 'wiki/page': ['wiki page', 'wiki pages'], 'news/story': ['story', 'stories'],
    'deals/offer': ['deal', 'deals'], 'games/world': ['creator world', 'creator worlds'], 'media-hub/video': ['video', 'videos'], 'food/recipe': ['recipe', 'recipes'],
    'shoes/shoe': ['shoe model', 'shoe models'],
    'tours/place': ['place to see', 'places to see'], 'tours/city': ['travel city', 'travel cities'], 'tours/route': ['self-guided walk', 'self-guided walks'],
    'meme/entry': ['meme', 'memes'], 'exchange/listing': ['shared listing', 'shared listings'],
    'report/topic': ['Rundown topic', 'Rundown topics'], 'design/icon': ['icon', 'icons'], 'design/theme': ['theme', 'themes'],
};
const fmt = (n) => Number(n).toLocaleString('en-US');
const kindWords = (owner, type, n) => { const w = KIND_WORDS[`${owner}/${type}`]; return `${fmt(n)} ${w ? w[n === 1 ? 0 : 1] : n === 1 ? 'document' : 'documents'}`; };
/** The sources with public documents, most first, each with its kinds (most first). */
function sourcesOf(data) {
    const by = new Map();
    for (const r of data.coverage) {
        if (!by.has(r.owner)) by.set(r.owner, { owner: r.owner, n: 0, kinds: [] });
        const o = by.get(r.owner);
        o.n += r.n;
        o.kinds.push(r);
    }
    return [...by.values()].sort((a, b) => b.n - a.n || a.owner.localeCompare(b.owner));
}
// Searches that find something today, one click each (the result pages are noindex; these are links, not claims).
const EXAMPLES = ['raspberry pi', 'remote', 'vps', 'dns', 'austin', 'patch notes', 'pizza', 'python'];
/** Questions people ask first, answered from the README and the code. */
const FAQ = [
    ['What does OpenVibe.Search search?', 'What the OpenVibe sites publish: jobs, streams and clips, blog posts, forum threads, hosting plans, coupons, places and products, rental cities, tools, help articles, quests and more. Each site sends its documents as it publishes them.'],
    ['Does it show anything private?', 'Never to anyone who should not see it. Signed out, you see public, published documents only. Private, draft and deleted documents are never listed, and a document that is removed or made private leaves the results at once.'],
    ['How fresh are the results?', 'A document is indexed when its site publishes or changes it, through OpenVibe.Events, so new jobs, streams and posts show up within moments.'],
    ['Can I be told about new results?', 'Yes. Save a search while signed in (POST /api/v1/saved-searches) and OpenVibe.Network sends you one notification when new matches appear. To watch the whole web instead, save it with "scope": "web" (or ask your agent on OpenVibe.Actor to watch the web for you): once a day it searches the web and tells you only about results it has not shown you before. Your saved searches and watches are at /saved, each with Remove.'],
    ['Can my app use it?', 'Yes. GET /api/v1/search answers JSON with no account for public documents, and openvibe-sdk/search wraps it, with suggestions and filters by site, type and facet.'],
    ['Why is a result missing?', 'The index holds what the sites have sent so far. A site adds its documents as it publishes them, so some older pages are not in it yet.'],
];
// The front page's kit sections sit in this page's 760 px column, which already has its gutter.
const FRONT_CSS = `<style>
main .sc-hero, main .sc-sec { padding-left: 0; padding-right: 0; }
main .sc-hero { padding-top: 16px; }
main .sc-hero h1 { font-size: clamp(30px, 6vw, 44px); }
main .sc-hero + form { margin-top: 20px; }
main .sc-hero .sc-hero-aside .fs-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
/* Keyboard focus on the shared source and feature cards: a real ring, not only the shared border-colour shift. */
main a.sc-card:focus-visible, main a.sc-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
/* On a phone the four numbers are two rows of two, all visible without a sideways rail. */
@media (max-width: 600px) {
  main .sc-hero .sc-hero-aside .fs-stats { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; overflow: visible; margin: 0; padding: 0 0 2px; }
  main .sc-hero .sc-hero-aside .fs-stats li { min-width: 0; padding: 10px 12px; }
  main .sc-hero .sc-hero-aside .fs-stats b { font-size: 22px; }
}
main .sc-hero .sc-part-of, main .sc-part-of { margin-top: 28px; }
main .sc-sec { margin-top: 40px; }
main.front { max-width: 1080px; }
/* The shared hero draws its aura past the right edge (openvibe-shared showcase, .sc-hero-vis at right:-54px), which
   makes a phone page ~44px wider than the screen. Clip the page on this axis only; vertical scrolling is untouched. */
main.front { overflow-x: clip; }
main.front > form { max-width: 760px; }
.sc-eyebrow { color: color-mix(in srgb, var(--accent-light, #60a5fa) 45%, var(--text-primary)); }
.fs-try { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: -6px 0 0; padding: 0; list-style: none; font-size: .9rem; color: var(--muted); }
.fs-try li { padding: 0; border: 0; }
.fs-try a { display: inline-block; padding: 4px 12px; border-radius: 999px; border: 1px solid var(--line); color: var(--fg); text-decoration: none; }
.fs-try a:hover, .fs-try a:focus-visible { border-color: var(--accent); }
.fs-stats { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(min(130px, 100%), 1fr)); }
.fs-stats li { display: grid; gap: 2px; padding: 14px 16px; border: 1px solid var(--line); border-radius: 14px; background: var(--bg-secondary); overflow-wrap: normal; }
.fs-stats b { font-size: 28px; line-height: 1.1; letter-spacing: -.02em; }
.fs-stats span { font-size: .85rem; color: var(--muted); }
/* Positioned: their hidden labels (.sr-only) are absolute and would land past the last off-screen shelf. */
.fs-shelves { position: relative; display: grid; gap: 14px; grid-template-columns: repeat(auto-fill, minmax(min(320px, 100%), 1fr)); }
.fs-shelf { min-width: 0; padding: 14px 16px 6px; border: 1px solid var(--line); border-radius: 16px; background: var(--bg-secondary); }
.fs-shelf-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.fs-shelf-head h3 { margin: 0 0 6px; font-size: 1rem; }
.fs-shelf-head a { font-size: .85rem; font-weight: 600; color: color-mix(in srgb, var(--accent) 65%, var(--fg)); }
.fs-shelf ul { list-style: none; margin: 0; padding: 0; }
.fs-shelf li { padding: 8px 0; border-top: 1px solid var(--line); }
.fs-shelf li a { color: var(--fg); text-decoration: none; font-weight: 600; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.fs-shelf li a:hover, .fs-shelf li a:focus-visible { text-decoration: underline; }
.fs-shelf li span { display: block; font-size: .8rem; color: var(--muted); }
.fs-faq { display: grid; gap: 12px 28px; grid-template-columns: repeat(auto-fill, minmax(min(380px, 100%), 1fr)); }
.fs-qa { padding: 4px 0 14px; border-bottom: 1px solid var(--line); }
.fs-qa h3 { margin: 0 0 6px; font-size: 1rem; }
.fs-qa p { margin: 0; color: var(--muted); line-height: 1.6; }
main.front .sc-code { grid-template-columns: minmax(0, 1fr); }
main.front .sc-steps { grid-template-columns: repeat(auto-fit, minmax(min(280px, 100%), 1fr)); }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
@media (max-width: 520px) { main.front .sc-code pre { white-space: pre-wrap; overflow-wrap: anywhere; } .fs-shelf li:nth-child(n+4) { display: none; } }
/* Phones (2026-10-29): a taste and a door. The shelves are one row that scrolls sideways and the sources two (every one
   is still there); the code folds under its heading; the questions are closed. */
.fs-fold { border: 1px solid var(--line); border-radius: 16px; background: var(--bg-secondary); }
.fs-fold > summary { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 56px; padding: 0 18px; cursor: pointer; list-style: none; }
.fs-fold > summary::-webkit-details-marker { display: none; }
.fs-fold > summary h2 { margin: 0; }
.fs-fold > summary span { color: var(--muted); font-weight: 600; font-size: .86rem; }
.fs-fold > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; border-radius: 16px; }
main .fs-fold .sc-sec { margin: 0; padding: 0 18px 18px; max-width: none; }
.fs-qa > summary { list-style: none; cursor: pointer; }
.fs-qa > summary::-webkit-details-marker { display: none; }
.fs-qa > summary h3::after { content: '+'; float: right; margin-left: 10px; color: var(--muted); font-weight: 400; }
.fs-qa[open] > summary h3::after { content: '\\2212'; }
@media (max-width: 599px) {
  .fs-shelves, #sources .sc-grid { display: grid; grid-auto-flow: column; grid-template-columns: none; overflow-x: auto; scroll-snap-type: x mandatory; scrollbar-width: none; gap: 10px; margin-left: -16px; margin-right: -16px; padding: 0 16px 4px; scroll-padding-inline: 16px; }
  .fs-shelves { grid-auto-columns: 84%; }
  #sources .sc-grid { grid-template-rows: repeat(2, auto); grid-auto-columns: 78%; }
  .fs-shelves::-webkit-scrollbar, #sources .sc-grid::-webkit-scrollbar { display: none; }
  .fs-shelves > *, #sources .sc-grid > * { min-width: 0; scroll-snap-align: start; }
  .fs-fold > summary span { display: none; }
}

/* Touch targets on phones (fleet audit, 2026-10-29): touch pointers only. */
@media (pointer: coarse) {
  .fs-try a { min-height: 44px; display: inline-flex; align-items: center; }
  details.fs-qa > summary, .fs-qa > summary { min-height: 44px; }
  .fs-shelf-head a { position: relative; display: inline-block; }
  .fs-shelf-head a::after { content: ''; position: absolute; left: 0; right: 0; top: -12px; bottom: -12px; }
  .fs-shelf > a { position: relative; display: inline-block; }
  .fs-shelf > a::after { content: ''; position: absolute; left: 0; right: 0; top: -10px; bottom: -10px; }
}
</style>`;
function frontShowcase(owners = DEFAULT_EVENT_OWNERS, data = null) {
    // With the index's numbers: the sources that hold public documents, most first, each with what it holds. Without
    // them (the first read is late, or failed): every source the index accepts, with its line, as before.
    const items = data && data.coverage.length
        ? sourcesOf(data).filter((o) => SOURCES[o.owner]).map((o) => ({ icon: `ov:${ICON_OF[o.owner] || o.owner}`, title: SOURCES[o.owner][0], text: `${o.kinds.slice(0, 3).map((k) => kindWords(o.owner, k.type, k.n)).join(' · ')}. ${SOURCES[o.owner][1]}`, href: `/?owner=${encodeURIComponent(o.owner)}` }))
        : owners.filter((o) => SOURCES[o]).map((o) => ({ icon: `ov:${ICON_OF[o] || o}`, title: SOURCES[o][0], text: SOURCES[o][1], href: `/?owner=${encodeURIComponent(o)}` }));
    return showcase.features({ id: 'sources', title: 'Browse by source', lede: 'Each site sends what it publishes as it publishes it; open one to see its public documents.', items });
}

/** The front page's data sections: the numbers, the shelves of newest documents, the API and the questions. */
function frontSections(data) {
    const stats = data ? [[data.total, 'public documents'], [data.sources, 'sites sending'], [data.kinds, 'kinds of document'], [data.week, 'added or updated this week']].filter(([n]) => n > 0) : [];
    const statList = stats.length ? `<ul class="fs-stats" aria-label="The index in numbers" tabindex="0">${stats.map(([n, label]) => `<li><b>${esc(fmt(n))}</b><span>${esc(label)}</span></li>`).join('')}</ul>` : '';
    const statRow = statList ? `<section class="sc-sec fs-stats-sec">${statList}</section>` : '';
    const shelves = data && data.shelves.length ? `<section class="sc-sec" aria-labelledby="h-new"><h2 id="h-new">New on the network</h2>
<p class="sc-lede">The newest public documents of each kind, as they reached the index.</p>
<div class="fs-shelves">${data.shelves.map((sh) => `<section class="fs-shelf" aria-labelledby="h-${esc(sh.owner)}-${esc(sh.type)}"><div class="fs-shelf-head"><h3 id="h-${esc(sh.owner)}-${esc(sh.type)}">${esc(sh.title)}</h3><a href="/?owner=${encodeURIComponent(sh.owner)}&amp;type=${encodeURIComponent(sh.type)}">More<span class="sr-only"> ${esc(sh.title.toLowerCase())}</span></a></div>
<ul>${sh.items.map((it) => { const href = safeHref(it.url); const d = dateOf(it.date); return `<li>${href ? `<a href="${esc(href)}">${esc(it.title || 'Untitled')}</a>` : esc(it.title || 'Untitled')}${d ? `<span>${esc((SOURCES[sh.owner] || [sh.owner])[0])} · ${d}</span>` : `<span>${esc((SOURCES[sh.owner] || [sh.owner])[0])}</span>`}</li>`; }).join('')}</ul></section>`).join('')}</div></section>` : '';
    const api = '<section class="sc-sec" id="api" aria-labelledby="h-api"><details class="fs-fold"><summary><h2 id="h-api">Search from your own code</h2><span>curl and openvibe-sdk</span></summary>' + showcase.code({
        lede: 'The same index as JSON. Signed out you get public documents; with a person\'s token, also what that person may see.',
        samples: [
            { label: 'Search (curl, no token)', lang: 'sh', code: 'curl "https://search.openvibe.network/api/v1/search?q=raspberry+pi&limit=5"\n\n# One site and kind, newest first\ncurl "https://search.openvibe.network/api/v1/search?owner=work&type=job"' },
            { label: 'JavaScript (openvibe-sdk)', lang: 'js', code: "import { createClient } from 'openvibe-sdk/core';\nimport { createSearchClient } from 'openvibe-sdk/search';\n\nconst search = createSearchClient(createClient());\nconst { results } = await search.query('raspberry pi', { limit: 5 });\nconst { suggestions } = await search.suggest('rasp');" },
        ],
    }) + '</details></section>';
    const faq = `<section class="sc-sec" id="faq" aria-labelledby="h-faq"><h2 id="h-faq">Questions</h2>
<div class="fs-faq">${FAQ.map(([q, a], i) => `<details class="fs-qa"${i === 0 ? ' open' : ''}><summary><h3>${esc(q)}</h3></summary><p>${esc(a)}</p></details>`).join('')}</div></section>`;
    return { statList, statRow, shelves, api, faq };
}

// ownHeading: the body brings its own <h1> (the update log), so the search page's heading and lede stay out.
function layout({ title, q, owner, type, body, noindex, canonical, jsonLd, described = null, front = false, ownHeading = false, after = '', description = SITE_DESCRIPTION, heroAside = '', compact = false }) {
    const url = noindex ? undefined : (described ? described.url : canonical);
    return shell.page({
        ...FRAME,
        title: described ? described.title : title,
        ...(described ? { titleSuffix: '' } : {}),
        description: described ? described.answer : description,
        canonical: url, jsonLd,
        agentLayer: described ? true : !noindex,
        ...(described ? { llms: '/llms.txt' } : {}),
        robots: described ? described.robots : (noindex ? 'noindex, nofollow' : 'index, follow, max-image-preview:large, max-snippet:-1'),
        // The AI summary (and its WebPage JSON-LD) only where the page may be indexed, like the rest of the JSON-LD.
        ...(noindex ? {} : { summary: described ? described.answer : SITE_DESCRIPTION, url }),
        head: [
            '<meta name="color-scheme" content="light dark">',
            ICON_LINKS,
            `<meta name="ov-boost" content="search@${esc(RELEASE)}">`,
            `<script src="${ovServe.url('boost.js')}" data-main="#main" defer></script>`,
            `<script>${FOOTER_INIT}</script>`,
            // The kit's sheet on the front page only (its hero and source cards); result pages stay as light as before.
            ...(front ? [`<link rel="stylesheet" href="${ovServe.url('showcase.css')}">`, FRONT_CSS] : []),
            `<style>
/* The network theme (the Frame's theme loader sets these tokens on <html>) wins; the values here are the
   defaults when it does not load. Search's own names follow them, so the page and the shared widgets
   (shipped.js, the navbar) always agree on background and text. */
:root { --bg-primary: #fff; --bg-secondary: #f3f4f7; --text-primary: #1a1a1a; --text-secondary: #5c5c66; --border: #dcdce3; --accent: #2456d6; --mark: #fff2a8; }
@media (prefers-color-scheme: dark) { :root { --bg-primary: #111317; --bg-secondary: #1a1d23; --text-primary: #e8e8ec; --text-secondary: #a0a0ab; --border: #2c2f36; --accent: #7aa2ff; --mark: #5a4b00; } }
:root { --bg: var(--bg-primary); --fg: var(--text-primary); --muted: var(--text-secondary); --line: var(--border); }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 760px; margin: 0 auto; padding: 24px 16px 48px; }
h1 { font-size: 1.4rem; margin: 0 0 4px; }
.lede { color: var(--muted); margin: 0 0 20px; }
form { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 20px; }
/* The field's edge and its focus ring read at 3:1, light themes too (12-09, UI note #438, Codex's light-theme walk: under
   Cloud the edge, --border, was 1.31:1 and the focus ring 1.60:1 against the page). */
input[type=search] { flex: 1 1 260px; min-width: 0; padding: 10px 12px; font: inherit; color: inherit; background: transparent; border: 1px solid color-mix(in srgb, var(--muted) 70%, var(--bg)); border-radius: 8px; }
input[type=search]:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
button { padding: 10px 16px; font: inherit; border: 0; border-radius: 8px; background: var(--accent-strong, #1d4ed8); color: var(--on-accent-strong, #fff); cursor: pointer; }
ol { list-style: none; padding: 0; margin: 0; }
li { padding: 14px 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
li a.t { color: var(--accent); font-size: 1.05rem; text-decoration: none; }
li a.t:hover { text-decoration: underline; }
.meta { color: var(--muted); font-size: .85rem; }
.snip { margin: 4px 0 0; }
/* Result pages (2026-11-01): a compact heading, a row of sites to narrow to, and results that say where they come from. */
.h-compact { font-size: 1rem; margin: 0 0 12px; }
.h-compact a { color: var(--muted); text-decoration: none; }
.h-compact a:hover { color: var(--fg); }
main.results form { margin-bottom: 12px; }
.r-filter { display: flex; gap: 8px; overflow-x: auto; margin: 0 -16px 4px; padding: 2px 16px 8px; scrollbar-width: none; overscroll-behavior-x: contain; }
.r-filter::-webkit-scrollbar { display: none; }
.chip { flex: none; display: inline-flex; align-items: center; min-height: 36px; padding: 0 14px; border: 1px solid var(--line); border-radius: 999px; color: var(--muted); font-size: .875rem; font-weight: 600; text-decoration: none; white-space: nowrap; }
.chip:hover { color: var(--fg); border-color: var(--accent); }
.chip:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.chip.on { color: var(--fg); border-color: var(--accent); background: color-mix(in srgb, var(--accent) 14%, transparent); }
/* A finger's target (12-13, Codex's UI note #848 at 390 px: All sites, Tours and Work hit 36 px; Search is 46). */
@media (pointer: coarse) { .chip { min-height: 44px; } }
ol.res > li { padding: 18px 0; }
.r-src { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; font-size: .8125rem; line-height: 1.3; color: var(--muted); }
.r-ic { flex: none; display: grid; place-items: center; width: 24px; height: 24px; border-radius: 7px; font-size: .75rem; font-weight: 800; color: color-mix(in srgb, var(--accent) 75%, var(--fg)); background: color-mix(in srgb, var(--accent) 16%, transparent); }
.r-ic--ov { border-radius: 50%; background: none; color: var(--accent); }
.r-ic--ov svg { width: 24px; height: 24px; display: block; }
.r-ic--ov .ovi-bg { fill: currentColor; opacity: .12; }
.r-ic--ov .ovi-ring { fill: none; stroke: currentColor; stroke-width: 3; opacity: .36; }
.r-ic--ov .ovi-comet, .r-ic--ov .ovi-prog { display: none; }
.r-ic--ov .ovi-glyph { fill: none; stroke: var(--fg); stroke-width: 2.3; stroke-linecap: round; stroke-linejoin: round; }
.r-ic--ov .ovi-glyph--solid { fill: var(--fg); stroke: none; }
.r-site { font-weight: 650; color: var(--fg); }
.r-kind::before, .r-vis::before { content: '·'; margin-right: 8px; }
.r-src time { margin-left: auto; font-variant-numeric: tabular-nums; }
.r-views { font-variant-numeric: tabular-nums; white-space: nowrap; }
.r-views:empty { display: none; }
.r-vis { text-transform: capitalize; }
ol.res a.t, ol.res span.t { display: block; margin-top: 8px; font-size: 1.0625rem; font-weight: 600; line-height: 1.35; color: color-mix(in srgb, var(--accent) 80%, var(--fg)); }
ol.res .snip { margin-top: 4px; font-size: .9375rem; line-height: 1.5; color: color-mix(in srgb, var(--fg) 80%, var(--bg)); }
/* The match highlight follows the reader's theme, not the device's dark mode: --mark came from prefers-color-scheme, so
   Daylight on a dark-mode phone drew dark olive behind dark text (2026-11-01). A translucent yellow reads on both. */
mark { background: color-mix(in srgb, #facc15 40%, transparent); color: inherit; border-radius: 2px; }
ol.res mark { background: color-mix(in srgb, var(--accent) 22%, transparent); color: var(--fg); font-weight: 600; padding: 0 1px; }
.empty, .note { color: var(--muted); }
.more { display: inline-block; margin-top: 16px; color: var(--accent); }
.page-note { margin-top: 40px; color: var(--muted); font-size: .85rem; }
.page-note a { color: inherit; }
.saved h1 { margin: 8px 0 6px; font-size: 1.5rem; }
.saved-list { list-style: none; margin: 16px 0 0; padding: 0; display: grid; gap: 10px; }
.saved-row { display: flex; align-items: center; gap: 12px; padding: 12px 14px; border: 1px solid color-mix(in srgb, var(--fg) 14%, transparent); border-radius: 14px; }
.saved-main { display: grid; gap: 2px; min-width: 0; flex: 1; }
.saved-main a { font-weight: 650; color: color-mix(in srgb, var(--accent) 80%, var(--fg)); overflow-wrap: anywhere; }
.saved-meta { color: var(--muted); font-size: .85rem; }
.saved-row form { margin: 0; }
.saved-remove { min-height: 44px; padding: 0 14px; border-radius: 10px; border: 1px solid color-mix(in srgb, var(--fg) 18%, transparent); background: transparent; color: var(--fg); font: inherit; cursor: pointer; }
.saved-remove:hover { border-color: color-mix(in srgb, #ef4444 60%, transparent); color: #ef4444; }
</style>`,
        ].join('\n'),
        body: `<div id="navbar-mount"></div>
<main id="main"${front ? ' class="front"' : compact ? ' class="results"' : ''}>
${front ? showcase.hero({
        eyebrow: 'OpenVibe.Search · part of OpenVibe Services',
        title: 'Search the', accent: 'OpenVibe network',
        lede: 'Jobs, streams, clips, blog posts, hosting plans, coupons, places, tools and help from every OpenVibe site, in one index. Alpha: it holds what the sites have sent so far.',
        // The index's own numbers beside the heading (2026-11-01): the generic aura left a tall empty band between the
        // heading and the search box on a desktop.
        ...(heroAside ? { html: heroAside } : {}),
    }) : ownHeading ? '' : compact ? `<h1 class="h-compact"><a href="/">OpenVibe.Search</a></h1>` : `<h1><a href="/" style="color:inherit;text-decoration:none">OpenVibe.Search</a></h1>
<p class="lede">Search what the OpenVibe network's services have published. Alpha: the index holds only what they have sent so far.</p>`}
<form method="get" action="/" role="search">
<input type="search" name="q" value="${esc(q)}" maxlength="500" placeholder="Search the network" aria-label="Search terms" autocomplete="off">
${owner ? `<input type="hidden" name="owner" value="${esc(owner)}">` : ''}${type ? `<input type="hidden" name="type" value="${esc(type)}">` : ''}<button type="submit">Search</button>
</form>
${front ? `<ul class="fs-try" aria-label="Try a search"><li>Try:</li>${EXAMPLES.map((e) => `<li><a href="/?q=${encodeURIComponent(e).replace(/%20/g, '+')}">${esc(e)}</a></li>`).join('')}</ul>
<section class="sc-sec sc-part-of"><p class="sc-note">Part of <a href="https://openvibe.services/">OpenVibe Services</a>: the building blocks every OpenVibe product runs on, with one console, one account and one SDK.</p></section>` : ''}
${body}
${after}
<section class="page-note">
<p>${compact ? 'Alpha: the index holds only what the sites have sent so far. ' : ''}Private, draft and deleted documents are never shown. A document that is removed or made private leaves these results at once.
JSON API: <a href="/api/v1/search?q=${encodeURIComponent(q || '')}">/api/v1/search</a>.
Source: <a href="https://github.com/OpenVibers/OpenVibe.Search">OpenVibers/OpenVibe.Search</a>.</p>
</section>
</main>`,
        bodyAttributes: { 'data-page': 'search' },
    });
}

// ── A result (2026-11-01 design) ──
// Each result says where it comes from first (the site, as a monogram tile in the theme's accent, its name, the kind of
// document and the day), then the title, then a line that adds something: the matched passage, or the document's own
// summary where the match is only the title (a snippet that repeats the title said nothing new).
const plainText = (h) => String(h || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Oct 24", with the year when it is not this year ("Oct 24, 2025"); UTC, like the rest of the page. */
function shortDate(iso, now = Date.now()) {
    const t = Date.parse(iso || '');
    if (!Number.isFinite(t)) return '';
    const d = new Date(t);
    const y = d.getUTCFullYear();
    return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}${y === new Date(now).getUTCFullYear() ? '' : `, ${y}`}`;
}
const siteName = (owner) => (SOURCES[owner] ? SOURCES[owner][0] : owner);
const siteShort = (owner) => siteName(owner).replace(/^OpenVibe\./, '');
// Each result is marked with its site's own ring icon (openvibe-shared/ov-icons, the icons the network's menus and
// cards use), still: the comet and progress arcs are hidden here. A site the ring set does not know keeps its letter.
const ovIcons = require('openvibe-shared/ov-icons');
const RESULT_ICON = new Map();
function resultIcon(owner) {
    if (!RESULT_ICON.has(owner)) {
        const key = ICON_OF[owner] || owner;
        RESULT_ICON.set(owner, ovIcons.resolve(key) !== 'ov' ? `<span class="r-ic r-ic--ov" aria-hidden="true">${ovIcons.svg(key)}</span>` : null);
    }
    return RESULT_ICON.get(owner) || `<span class="r-ic" aria-hidden="true">${esc(siteShort(owner).charAt(0).toUpperCase())}</span>`;
}
const kindOf = (owner, type) => {
    const w = KIND_WORDS[`${owner}/${type}`];
    const k = w ? w[0] : String(type || '').replace(/[_-]+/g, ' ');
    return k.charAt(0).toUpperCase() + k.slice(1);
};
const words = (s) => plainText(s).toLowerCase().split(/[^\p{L}\p{N}$.]+/u).filter((w) => w.length > 1);
/** The matched passage, unless it mostly repeats the title (then the document's own summary says more). */
function snippetOf(r) {
    const snip = words(r.snippet_html);
    const title = new Set(words(r.title));
    const inTitle = snip.filter((w) => title.has(w)).length;
    const repeatsTitle = !snip.length || inTitle / snip.length >= 0.5;
    if (!repeatsTitle) return r.snippet_html;
    return r.summary ? esc(r.summary) : '';
}
// One place names the item a result card counts views for (openvibe-shared/ov-views fills the card's
// [data-ov-view-count] place), so the same item shows the same number on every site that shows it:
// Wiki and Games index a page or creator world under its own stored id (not its title, slug or URL), and a Help article is
// one question, named by the path its own page lives at (/a/<site>/<slug>, from its <site>:<slug> id). A card
// that is not public, or whose id is not that shape, names nothing: a number belongs to one item, never to a guess.
const HELP_QUESTION_ID = /^([A-Za-z0-9][A-Za-z0-9._-]*):([A-Za-z0-9][A-Za-z0-9._-]*)$/;
function viewRefOf(r) {
    if (r.visibility !== 'public' || typeof r.id !== 'string') return null;
    if (r.owner === 'wiki' && r.type === 'page') return r.id.trim() && r.id.length <= 200 ? `wiki:page:${r.id}` : null;
    if (r.owner === 'games' && r.type === 'world') return r.id.trim() && r.id.length <= 200 ? `games:world:${r.id}` : null;
    if (r.owner === 'help' && r.type === 'article') {
        const m = HELP_QUESTION_ID.exec(r.id);
        if (!m) return null;
        const path = `/a/${m[1]}/${m[2]}`;
        return path.length <= 200 ? `help:question:${path}` : null;
    }
    // Food indexes a library recipe under its slug, but the recipe counts under its library lib_ id. Only Food's
    // explicit view_ref facet names it (never the slug or a guess from the URL); a document without one names nothing.
    if (r.owner === 'food' && r.type === 'recipe') {
        const ref = r.facets && r.facets.view_ref;
        return typeof ref === 'string' && /^food:recipe:lib_[A-Za-z0-9_-]{1,196}$/.test(ref) ? ref : null;
    }
    return null;
}
function resultsHtml(results) {
    return `<ol class="res">${results.map((r) => {
        const href = safeHref(r.canonical_url);
        const title = esc(r.title || `${r.owner}/${r.type}/${r.id}`);
        const iso = r.published_at || r.updated_at || '';
        const date = shortDate(iso);
        const snip = snippetOf(r);
        const view = viewRefOf(r);
        return `<li${view ? ` data-ov-view="${esc(view)}"` : ''}>
<div class="r-src">${resultIcon(r.owner)}<span class="r-site">${esc(siteName(r.owner))}</span><span class="r-kind">${esc(kindOf(r.owner, r.type))}</span>${view ? '<span class="r-views" data-ov-view-count></span>' : ''}${date ? `<time datetime="${esc(iso)}">${date}</time>` : ''}${r.visibility !== 'public' ? `<span class="r-vis">${esc(r.visibility)}</span>` : ''}</div>
${href ? `<a class="t" href="${esc(href)}">${title}</a>` : `<span class="t">${title}</span>`}
${snip ? `<p class="snip">${snip}</p>` : ''}</li>`;
    }).join('\n')}</ol>`;
}

/** The sites in these results, as links that narrow the search to one (and one that widens it again). */
function filterRow({ q, owner, type, results }) {
    const owners = [...new Set([...(owner ? [owner] : []), ...results.map((r) => r.owner)])].filter(Boolean).slice(0, 10);
    if (owners.length < 2 && !owner) return '';
    const link = (o) => { const u = new URLSearchParams(); if (q) u.set('q', q); if (o) u.set('owner', o); if (type) u.set('type', type); return `/?${u.toString()}`; };
    const chip = (o, label) => `<a class="chip${(o || '') === (owner || '') ? ' on' : ''}" href="${esc(link(o))}"${(o || '') === (owner || '') ? ' aria-current="page"' : ''}>${esc(label)}</a>`;
    return `<nav class="r-filter" aria-label="Narrow to one site">${chip('', 'All sites')}${owners.map((o) => chip(o, siteShort(o))).join('')}</nav>`;
}

// The page a browser gets for a path nothing serves: the site's own Frame, a way back, and no clue
// about what was asked for. An API client keeps the problem document (server/app.js).
function renderNotFound({ origin }) {
    const host = String(origin).replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    return shell.page({
        ...FRAME,
        title: `Page not found · ${SITE_NAME}`,
        description: `There is no page at this address on ${host}.`,
        robots: 'noindex, nofollow',
        head: [
            '<meta name="color-scheme" content="light dark">',
            ICON_LINKS,
            `<link rel="stylesheet" href="${ovServe.url(showcase.STYLESHEET)}">`,
            `<link rel="stylesheet" href="${ovServe.url('kit.css')}">`,
            `<script>${FOOTER_INIT}</script>`,
            `<style>
body{margin:0;background:var(--bg-primary,#fff);color:var(--text-primary,#1a1a1a);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{padding:0 16px}
</style>`,
        ].join('\n'),
        // The shared not-found card (12-13, the owner, of a not-found page on a phone: "the button styles are lame, need icons,
        // and the overall layout and design for these kinda pages needs overhaul").
        body: `<div id="navbar-mount"></div>
<main id="main">
${require('openvibe-shared/kit').gone({
        status: 404, title: 'Page not found', icon: 'link-off',
        text: `There is no page at this address on ${host}. The link may be old or mistyped.`,
        actions: [{ href: '/', label: `${SITE_NAME} home`, icon: 'search' }, { href: '/saved', label: 'Saved searches', icon: 'list' }, { href: '/updates', label: 'What shipped', icon: 'clock' }],
        search: { action: '/', name: 'q', placeholder: 'Search OpenVibe', label: 'Search OpenVibe' },
        report: { href: `https://openvibe.help/tickets/new?site=${host}`, label: 'Report a broken link' },
    })}
</main>`,
    });
}

/** baseUrl (config.baseUrl) names the canonical URL of the pages that may be indexed: the front page and /updates.
 *  newestPublic() reads the newest content time among the public indexable documents (the sitemap's real
 *  lastmod); releasedAt is the deployed release's date (/updates' lastmod). */
/** One saved search as a row of the /saved page: what it is, what it watches, when it last ran, and Remove. */
function savedRow(s) {
    const web = s.scope === 'web';
    const when = web ? s.web_checked_at : s.last_run_at;
    const what = web ? 'Watching the web, once a day' : 'OpenVibe pages, new matches';
    const run = web ? `https://openvibe.exchange/search?q=${encodeURIComponent(s.q)}` : `/?q=${encodeURIComponent(s.q || '')}${s.filters && s.filters.owner ? `&owner=${encodeURIComponent(s.filters.owner)}` : ''}`;
    return `<li class="saved-row"><div class="saved-main"><a href="${esc(run)}">${esc(s.name || s.q || 'Saved search')}</a>`
        + `<span class="saved-meta">${esc(what)}${when ? ` · last checked ${esc(String(when).slice(0, 16).replace('T', ' '))} UTC` : ' · not checked yet'}</span></div>`
        + `<form method="post" action="/saved/${esc(s.id)}/delete"><button type="submit" class="saved-remove">Remove</button></form></li>`;
}

/** The search a parsed query string asks for, read the one way the page reads it: a repeated or bracketed key
 *  (q=a&q=b, q[]=a) gives its first value. A cursor alone is a results page too: it pages through a search. */
function searchOf(query) {
    const v = query || {};
    const q = String(one(v.q) || '').slice(0, 500);
    const owner = one(v.owner) ? String(one(v.owner)) : '';
    const type = one(v.type) ? String(one(v.type)) : '';
    const cursor = one(v.cursor);
    const searching = Boolean(q.trim() || owner || type);
    return { q, owner, type, cursor, searching, results: searching || Boolean(cursor) };
}

// A result twin is never kept, by a shared cache or the reader's own: a withdrawn document's snippet must be gone from
// the next answer, and the CDN purge of a removal (server/purge.js) reaches the document's own address, not a search
// of it. The agent layer sets its own Cache-Control for a twin (public or private, max-age=300), so every value set on
// this response from here on becomes no-store. The front page's and /updates' twins keep theirs.
// A result twin is also kept out of search engines, as the results page is: noindex, nofollow, on the twin and on a
// refusal (400/503) of one. The front page's and /updates' twins carry no such header.
// While SEARCH_NAMED_RESULT_TWINS is off, /index.md?q=… is only a 302 to /?q=…&format=markdown, so a results page and its
// twin name that address as their Markdown alternate: a reader that follows the Link header lands on the twin itself, not
// on a redirect (plan card 37, 12-24). The front page's /index.md has no query and answers 200, so it keeps its name.
const NAMED_RESULT_ALTERNATE_RE = /<((?:https?:\/\/[^/>]+)?)\/index\.md\?([^>]+)>(; rel="alternate"; type="text\/markdown")/g;
function answeringResultTwin(link) {
    return String(link).replace(NAMED_RESULT_ALTERNATE_RE, (_m, host, search, rest) => `<${host}/?${search}&format=markdown>${rest}`);
}

function resultTwin(res, { namedResultTwins = false } = {}) {
    const set = res.setHeader.bind(res);
    res.setHeader = (name, value) => {
        if (/^cache-control$/i.test(String(name))) return set(name, 'no-store');
        // The agent layer writes the twin's Link header after this router: the alternate it names is rewritten here.
        if (!namedResultTwins && /^link$/i.test(String(name)) && value != null) return set(name, answeringResultTwin(value));
        return set(name, value);
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
}

// A named result twin (/index.md?q=…) is answered by the agent layer, which renders the search page in-process; the
// page records how many results it found here, so the twin's one log line can say so (see namedTwinLog below).
const twinSearch = new AsyncLocalStorage();

/** One line for each /index.md?q= answered, so an operator can check after SEARCH_NAMED_RESULT_TWINS=1 that it searches
 *  (`ov-debug logs search --grep index.md`): its status and result count, never the words searched or who asked. */
function namedTwinLog(req, res, log) {
    const found = { results: null, more: false };
    let logged = false;
    const line = (what) => {
        if (logged) return;
        logged = true;
        log.log(`[twin] ${req.method} /index.md?q= ${what}`);
    };
    res.once('finish', () => {
        const what = res.statusCode === 302 ? `to ${String(res.getHeader('Location') || '').split('?')[0]}?… (SEARCH_NAMED_RESULT_TWINS is off)`
            : res.statusCode === 400 ? 'refused' : res.statusCode >= 500 ? 'not answered'
                : found.results === null ? 'no search' : `${found.results} result${found.results === 1 ? '' : 's'}${found.more ? ', more follow' : ''}`;
        line(`${res.statusCode}: ${what}`);
    });
    // A reader that leaves before the answer (a slow search, its own timeout) never gets 'finish': without this line such a
    // twin left no trace at all, and the operator's check read as if nothing had asked.
    res.once('close', () => { if (!res.writableFinished) line('closed: the reader left before the answer'); });
    return found;
}

function pageRouter({ searcher, auth, baseUrl = 'https://search.openvibe.network', newestPublic = null, releasedAt = null, owners = DEFAULT_EVENT_OWNERS, frontData = null, saved = null, namedResultTwins = false, log = console }) {
    const origin = String(baseUrl).replace(/\/+$/, '');
    const router = express.Router();
    // Markdown twin requests and the agent manifest/MCP card go to openvibe-shared/agent-layer, mounted after this
    // router: .md paths, ?format=markdown, the manifest/MCP paths (any other /.well-known/ file stays this router's,
    // exactly as security.txt does on Chat), and a text/markdown preference on a page that has a twin. Every other
    // path stays this router's whatever Accept says: an agent that prefers Markdown got a 404 for /robots.txt,
    // /llms.txt and /sitemap.xml, and a signed-in /saved lost its own page (12-21).
    router.use((req, res, next) => {
        const p = String(req.path || '');
        const agentPath = p === '/.well-known/agent.json' || p === '/.well-known/mcp.json' || p === '/.well-known/mcp';
        const twinned = TWINNED_PATH_RE.test(p.replace(/\/+$/, '') || '/');
        const read = req.method === 'GET' || req.method === 'HEAD';
        const at = req.originalUrl.indexOf('?');
        const raw = at < 0 ? '' : req.originalUrl.slice(at + 1);
        // One address per page: /updates/ answered a second twin naming /updates/ as its page.
        if (twinned && p !== '/' && p.endsWith('/') && read) return res.redirect(301, `/updates${raw ? `?${raw}` : ''}`);
        // The selector is read as the agent layer reads it, the first format= value: the extended parser made
        // ?format=markdown&format=markdown an array, so this router answered HTML to a twin request (12-22).
        const named = p.endsWith('.md') || new URLSearchParams(raw).get('format') === 'markdown';
        if (!agentPath && !named && !(twinned && req.accepts(['html', 'text/markdown']) === 'text/markdown')) return next();
        const page = p === '/index.md' ? '/' : p.endsWith('.md') ? p.slice(0, -3) : p;
        if (read && page === '/' && searchOf(req.query).results) {
            // /index.md?q= searches only once the vhost gives the .md location the page's limit (deploy/nginx,
            // SEARCH_NAMED_RESULT_TWINS=1); until then it is the same twin at the address nginx already limits.
            const found = p === '/index.md' ? namedTwinLog(req, res, log) : null;
            if (p === '/index.md' && !namedResultTwins) {
                const u = new URLSearchParams(raw);
                u.delete('format');
                u.append('format', 'markdown');
                res.setHeader('Cache-Control', 'no-store');
                res.setHeader('X-Robots-Tag', 'noindex, nofollow');
                return res.redirect(302, `/?${u.toString()}`);
            }
            resultTwin(res, { namedResultTwins });
            if (found) return twinSearch.run(found, () => next('router'));
        }
        return next('router');
    });

    // What shipped on OpenVibe.Search: the shared update log every OpenVibe site has.
    router.get('/updates', (_req, res) => {
        const described = seoPages.pageOf('updates');
        // The same address answers its Markdown twin to a reader that prefers it: a cache must not hand one to the other.
        res.setHeader('Vary', 'Accept');
        res.setHeader('Content-Security-Policy', CSP);
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Cache-Control', cache.htmlHeaders({ maxAge: 60 }));
        // This page has a Markdown twin (/updates.md), so its header names it, as the head tags do.
        res.setHeader('Link', described.linkHeader);
        res.type('html').send(layout({ title: described.title, q: '', owner: '', type: '', ownHeading: true, body: frame.updatesBody({ service: 'search', siteName: 'OpenVibe.Search' }) + `<script src="${ovServe.url('shipped.js')}" defer></script>`, canonical: described.url, jsonLd: described.jsonLd, described }));
    });

    // Crawl files (openvibe-shared/seo): the existing robots rules kept, plus /llms.txt and /sitemap.xml.
    router.get('/robots.txt', (_req, res) => {
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(robotsTxt(origin));
    });

    router.get('/llms.txt', (_req, res) => {
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(llmsTxt(origin));
    });

    router.get('/llms-full.txt', (_req, res) => {
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(llmsFullTxt(origin));
    });

    router.get('/sitemap.xml', async (_req, res, next) => {
        let indexLastmod = null;
        try {
            indexLastmod = newestPublic ? await newestPublic() : null;
        } catch (err) {
            return next(err); // a sitemap that cannot read the index is not a sitemap of this site
        }
        res.type('application/xml').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(sitemapXml(origin, { indexLastmod, releasedAt }));
    });

    // Your saved searches and web watches (plan AD.34 item 6): what each watches, when it last ran, and Remove. Saved by
    // the API, an agent's watch_web or the Exchange's "Watch for new results"; this is where a person sees and ends them.
    async function personOf(req) {
        try { const v = await auth.viewer(req); return v && v.subject && String(v.subject).startsWith('usr_') ? v.subject : null; } catch { return null; }
    }
    router.get('/saved', async (req, res, next) => {
        try {
            res.setHeader('Content-Security-Policy', CSP);
            res.setHeader('X-Frame-Options', 'DENY');
            res.setHeader('Cache-Control', cache.htmlHeaders({ private: true }));
            res.setHeader('X-Robots-Tag', 'noindex, nofollow');
            const subject = await personOf(req);
            let body;
            if (!subject || !saved) {
                body = `<section class="saved"><h1>Your saved searches</h1><p class="note">Sign in to see your saved searches and the searches that watch the web for you.</p><p><a class="more" href="/auth/login?next=%2Fsaved">Sign in</a></p></section>`;
            } else {
                const list = await saved.list(subject);
                const watches = list.filter((s) => s.scope === 'web').length;
                body = `<section class="saved"><h1>Your saved searches</h1>`
                    + `<p class="note">${list.length ? `${list.length} saved${watches ? `, ${watches} watching the web (at most ${saved.maxWebPerSubject})` : ''}. A web watch searches once a day and tells you only about results it has not shown you before.` : 'Nothing saved yet. Ask your agent on OpenVibe.Actor to watch the web for something, or use Watch for new results on OpenVibe.Exchange\'s search.'}</p>`
                    + (list.length ? `<ul class="saved-list">${list.map(savedRow).join('')}</ul>` : '')
                    + (req.query.removed === '1' ? '<p class="note" role="status">Removed.</p>' : '')
                    + '</section>';
            }
            res.type('html').send(layout({ title: 'Your saved searches · OpenVibe.Search', q: '', owner: '', type: '', ownHeading: true, body, noindex: true, canonical: `${origin}/saved` }));
        } catch (err) { next(err); }
    });
    router.post('/saved/:id/delete', async (req, res, next) => {
        try {
            // A cookie-authenticated change must come from this site.
            if (req.get('origin') !== origin) return res.status(403).type('text/plain').send('A change must come from this site.');
            const subject = await personOf(req);
            if (!subject || !saved) return res.redirect(303, '/auth/login?next=%2Fsaved');
            await saved.remove(subject, req.params.id);
            res.redirect(303, '/saved?removed=1');
        } catch (err) { next(err); }
    });

    router.get('/', async (req, res, next) => {
        // The text index is for a client that asks for plain text. bingbot and GPTBot say "*/*" and get the page (2026-12-06).
        const accept = String(req.get('accept') || '');
        const wantsHtml = /\btext\/html\b/.test(accept) || !/\btext\/plain\b/.test(accept);
        res.setHeader('Cache-Control', cache.htmlHeaders({ private: true }));
        res.setHeader('Vary', 'Accept, Cookie');
        if (!wantsHtml) return res.type('text/plain').send(TEXT_INDEX);

        // One predicate for the page, its twins and the agent layer's gate: a cursor alone is a results page too (it pages
        // a browse, or is refused as search.bad_cursor), never the front page.
        const { q, owner, type, cursor, results: searching } = searchOf(req.query);
        res.setHeader('Content-Security-Policy', CSP);
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
        if (searching) res.setHeader('X-Robots-Tag', 'noindex, nofollow');

        let viewer;
        try {
            viewer = await auth.viewer(req);
        } catch (err) {
            if (!(err instanceof AuthError)) return next(err);
            viewer = null; // a browser page never 401s: an unverifiable credential searches as anonymous
        }
        // The plain front page opens with what Search is (openvibe-shared/showcase) and its sources to browse.
        // With the index's numbers and shelves (server/web/front-data.js), read only for the plain front page.
        const data = !searching && frontData ? await frontData.read() : null;
        const front = frontSections(data);
        let body = front.shelves + frontShowcase(owners, data) + '<p class="note">Filters: <code>?owner=wiki</code>, <code>?type=page</code>.</p>';
        const after = front.api + front.faq + frame.shipped({ service: 'search', title: 'Recently shipped on OpenVibe.Search' });
        let status = 200;
        if (searching) {
            try {
                const out = await searcher.run({ text: q, query: { ...(owner ? { owner } : {}), ...(type ? { type } : {}) }, viewer: viewer || ANONYMOUS, cursor });
                const found = twinSearch.getStore();
                if (found) { found.results = out.results.length; found.more = Boolean(out.next_cursor); }
                // An empty page is the end only without a next cursor: with one, more matches follow behind the link.
                const empty = out.next_cursor ? 'Nothing new on this page. More results follow.'
                    : cursor ? 'No more results.'
                        : 'Nothing found. The index is young: services add documents as they publish them. <a href="/">Clear the search</a> and try fewer words.';
                body = out.results.length
                    ? filterRow({ q, owner, type, results: out.results }) + resultsHtml(out.results)
                    : `<p class="empty">${empty}</p>`;
                if (out.next_cursor) {
                    const u = new URLSearchParams();
                    if (q) u.set('q', q);
                    if (owner) u.set('owner', owner);
                    if (type) u.set('type', type);
                    u.set('cursor', out.next_cursor);
                    body += `<a class="more" href="/?${esc(u.toString())}">More results</a>`;
                }
            } catch (err) {
                if (!(err instanceof QueryError)) return next(err);
                status = 400;
                // The Markdown twin answers a refused search as a 400 of its own (server/web/agent-pages.js).
                if (res.locals) res.locals.queryError = { code: err.code, detail: err.message };
                body = `<p class="empty">${esc(err.message)}.</p>`;
            }
        }
        // JSON-LD only where the page may be indexed: the plain front page, never a result page.
        const isFront = !searching && status === 200;
        const described = isFront ? seoPages.pageOf('home') : null;
        const jsonLd = isFront ? homeJsonLd(origin, data) : null;
        const twinParams = new URLSearchParams();
        if (q) twinParams.set('q', q);
        if (owner) twinParams.set('owner', owner);
        if (type) twinParams.set('type', type);
        if (cursor) twinParams.set('cursor', cursor);
        const twinCanonical = `${origin}/${twinParams.toString() ? `?${twinParams.toString()}` : ''}`;
        const resultLinks = seo.linkHeaderTags(twinCanonical, `${origin}/llms.txt`).header;
        res.setHeader('Link', described ? described.linkHeader : namedResultTwins ? resultLinks : answeringResultTwin(resultLinks));
        res.status(status).type('html').send(layout({ title: q ? `${q} · OpenVibe.Search` : isFront ? described.title : 'OpenVibe.Search', q, owner, type, body, noindex: searching, canonical: described ? described.url : `${origin}/`, jsonLd, described, front: isFront, compact: searching, after: isFront ? after : '', heroAside: isFront ? front.statList : '' }));
    });

    // A browser asking for a page nothing serves gets the site's own 404 page; an API path, another
    // method or a client that does not accept HTML keeps the problem document (server/app.js).
    router.use((req, res, next) => {
        if (req.path.startsWith('/api/') || req.path.startsWith('/internal/')) return next();
        if (req.method !== 'GET' || req.accepts(['application/json', 'text/html']) !== 'text/html') return next();
        res.status(404);
        res.setHeader('Content-Security-Policy', CSP);
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        return res.type('html').send(renderNotFound({ origin }));
    });

    return router;
}

module.exports = { pageRouter, setRelease, TEXT_INDEX, robotsTxt, llmsTxt, llmsFullTxt, sitemapXml, homeJsonLd, kindOf, resultsHtml };
