'use strict';
// Search's public pages described once with openvibe-shared/seo-types (plan-seo-agents §1 adoption): the front
// page is a WebSite with a SearchAction plus Organization, the update log is a CollectionPage, each answer is
// plain and under 160 characters with reading ease 60+, the Markdown twins and Link headers name the public
// pages, and the sitemap comes from the same descriptions.
//   node test/seo-types-conformance.test.js
const assert = require('assert');
const { describe, readingEase } = require('openvibe-shared/seo-types');
const seoPages = require('../server/seo-pages');
const { boot } = require('./helpers');

const jsonLdTypes = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .map((m) => JSON.parse(m[1])['@type']);

(async () => {
    for (const mode of ['home', 'updates']) {
        const page = seoPages.pageOf(mode);
        assert.ok(page, `${mode} is described`);
        assert.deepStrictEqual(page.problems, [], `${mode}: ${JSON.stringify(page.problems)}`);
        assert.deepStrictEqual(describe(seoPages.INPUTS[mode]).problems, [], `${mode} is deterministic`);
        assert.ok(page.answer.length <= 160, `${mode} answer length`);
        assert.ok(readingEase(page.answer) >= 60, `${mode} answer reading ease ${readingEase(page.answer)}`);
        assert.match(page.url, /^https:\/\/search\.openvibe\.network\//, `${mode} canonical`);
        assert.ok(page.head.includes('rel="canonical"'), `${mode} head canonical`);
        assert.ok(page.linkHeader.includes('rel="alternate"; type="text/markdown"'), `${mode} link header twin`);
        assert.ok(page.sitemap && page.sitemap.loc === page.url, `${mode} sitemap entry`);
    }
    assert.strictEqual(seoPages.pageOf('results'), null, 'a noindex results page has no public description');
    const sitemap = seoPages.sitemapEntries({ indexLastmod: '2026-09-10', releasedAt: '2026-09-12' });
    assert.deepStrictEqual(sitemap.map((x) => [x.loc, x.lastmod]), [
        ['https://search.openvibe.network/', '2026-09-10'],
        ['https://search.openvibe.network/updates', '2026-09-12'],
    ]);

    const svc = await boot();
    try {
        for (const [path, mode, types] of [
            ['/', 'home', ['WebSite', 'Organization', 'SearchAction']],
            ['/updates', 'updates', ['CollectionPage']],
        ]) {
            const page = seoPages.pageOf(mode);
            const r = await fetch(`${svc.base}${path}`, { headers: { Accept: 'text/html,application/xhtml+xml' } });
            assert.strictEqual(r.status, 200, path);
            const html = await r.text();
            assert.strictEqual((html.match(/<title>/g) || []).length, 1, `${path}: one title`);
            assert.ok(html.includes(`<title>${page.title}</title>`), `${path}: described title`);
            assert.ok(html.includes(`<meta name="description" content="${page.answer}">`), `${path}: answer is the description`);
            assert.ok(html.includes(`<link rel="canonical" href="${page.url}">`), `${path}: described canonical`);
            assert.strictEqual((html.match(/<link rel="canonical"/g) || []).length, 1, `${path}: one canonical`);
            assert.ok(html.includes(`<meta name="robots" content="${page.robots}">`), `${path}: described robots`);
            const typesSeen = jsonLdTypes(html);
            for (const type of types) {
                if (type === 'SearchAction') assert.ok(html.includes('"@type":"SearchAction"'), `${path}: SearchAction JSON-LD`);
                else assert.ok(typesSeen.includes(type), `${path}: ${type} JSON-LD`);
            }
            const link = r.headers.get('link') || '';
            assert.ok(link.includes(page.linkHeader), `${path}: Link header from the description`);
            const twinPath = path === '/' ? '/index.md' : `${path}.md`;
            const twin = await fetch(`${svc.base}${twinPath}`);
            assert.strictEqual(twin.status, 200, `${path}: Markdown twin`);
            assert.match(twin.headers.get('content-type') || '', /^text\/markdown/);
            const md = await twin.text();
            assert.ok(md.startsWith('---\n') && md.includes(`canonical: "${page.url}"`), `${path}: twin front matter`);
        }

        // A result page stays noindex and names no public description in the sitemap; the sitemap uses the
        // described URLs with the data dates.
        const results = await fetch(`${svc.base}/?q=heron`, { headers: { Accept: 'text/html,application/xhtml+xml' } });
        assert.strictEqual(results.status, 200);
        assert.strictEqual(results.headers.get('x-robots-tag'), 'noindex, nofollow');
        const sm = await fetch(`${svc.base}/sitemap.xml`);
        assert.strictEqual(sm.status, 200);
        const xml = await sm.text();
        assert.ok(xml.includes('<loc>https://search.openvibe.network/</loc>') && xml.includes('<loc>https://search.openvibe.network/updates</loc>'), 'sitemap uses the described URLs');
        console.log('seo-types conformance: Search front page and update log described once: passed');
    } finally { await svc.stop(); }
})().catch((e) => { console.error(e); process.exit(1); });
