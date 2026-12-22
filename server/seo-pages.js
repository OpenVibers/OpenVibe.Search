'use strict';
/**
 * One description per public Search page (openvibe-shared/seo-types): the head, JSON-LD, Markdown twin links,
 * llms.txt line and sitemap entry all come from the same object. The front page and the update log are the
 * indexable pages; search result pages are noindex and keep their compact head in web/page.js. Tests assert
 * `problems` is empty (plain answer, reading ease, absolute https canonical).
 */
const { describe } = require('openvibe-shared/seo-types');

const SITE = 'search';
const DESCRIPTION = 'Search jobs, streams, clips, blog posts, hosting plans, coupons, reviews, tools and help from every OpenVibe site in one place.';
const ROBOTS = 'index, follow, max-image-preview:large, max-snippet:-1';

const INPUTS = Object.freeze({
    home: Object.freeze({
        type: 'home',
        site: SITE,
        path: '/',
        title: 'OpenVibe.Search: search every OpenVibe site at once',
        titleSuffix: '',
        answer: DESCRIPTION,
        searchUrl: 'https://search.openvibe.network/?q={q}',
        robots: ROBOTS,
    }),
    updates: Object.freeze({
        type: 'listing',
        site: SITE,
        path: '/updates',
        title: 'What shipped on OpenVibe.Search',
        titleSuffix: '',
        answer: 'Every change shipped to OpenVibe.Search, newest first, with the date it went live.',
        robots: ROBOTS,
    }),
});

/** Describe one input with its robots rule kept beside the described page's head, JSON-LD and sitemap entry. */
function build(input) {
    const robots = input.robots || ROBOTS;
    const page = describe({ ...input, robots });
    return { ...page, robots };
}

const PAGES = Object.freeze(Object.fromEntries(
    Object.entries(INPUTS).map(([mode, input]) => [mode, build(input)]),
));

/** The described public page for a mode ('home', 'updates'). */
function pageOf(mode) {
    return Object.prototype.hasOwnProperty.call(PAGES, mode) ? PAGES[mode] : null;
}

/**
 * Sitemap entries built from the same descriptions. `indexLastmod` and `releasedAt` are data dates (not the
 * clock) supplied by the caller; the front page carries the newest public document's day and /updates the
 * deployed release's day.
 */
function sitemapEntries({ indexLastmod = null, releasedAt = null } = {}) {
    const home = PAGES.home.sitemap;
    const updates = PAGES.updates.sitemap;
    return [
        { ...home, ...(indexLastmod ? { lastmod: indexLastmod } : {}), changefreq: 'hourly', priority: 1.0 },
        { ...updates, ...(releasedAt ? { lastmod: releasedAt } : {}), changefreq: 'weekly', priority: 0.5 },
    ];
}

module.exports = { SITE, DESCRIPTION, ROBOTS, INPUTS, PAGES, pageOf, sitemapEntries };
