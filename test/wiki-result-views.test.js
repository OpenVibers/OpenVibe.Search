'use strict';
// The index document's own page id, not its title/URL, identifies a public Wiki count.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
const { pageRouter } = require('../server/web/page');
const { boot, doc } = require('./helpers');

const htmlHeaders = { Accept: 'text/html' };
const rows = (html) => [...html.matchAll(/<li(?:\s[^>]*)?>[\s\S]*?<\/li>/g)].map(m => m[0]);
const marker = (row) => /data-ov-view=/.test(row);
const place = (row) => /data-ov-view-count(?:[\s=>])/.test(row);
const bare = (row) => { assert.strictEqual(marker(row), false); assert.strictEqual(place(row), false); };

(async () => {
    // The real page router still renders an older/missing-id projection safely; a valid stored index
    // document always has an id, so this fixture injects only the search result projection.
    const fake = express();
    const common = { owner: 'wiki', type: 'page', visibility: 'public', updated_at: '2026-12-01T00:00:00Z' };
    fake.use(pageRouter({ auth: { viewer: async () => null }, searcher: { run: async () => ({ results: [
        { ...common, id: 'pg_real_page_identity', title: 'Public page', canonical_url: 'https://openvibe.wiki/w/demo/not-the-id' },
        { ...common, title: 'Missing id page', canonical_url: 'https://openvibe.wiki/w/demo/not-an-id' },
        { ...common, owner: 'blog', type: 'post', id: 'pg_real_page_identity', title: 'Another site', canonical_url: 'https://openvibe.blog/p/demo' },
        { ...common, id: 'pg_hidden_fixture', visibility: 'private', title: 'Restricted page', canonical_url: 'https://openvibe.wiki/w/demo/restricted' },
    ], next_cursor: null }) } }));
    const server = fake.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/?q=page`, { headers: htmlHeaders });
        assert.strictEqual(res.status, 200);
        const items = rows(await res.text());
        const row = title => items.find(r => r.includes(`>${title}</a>`));
        for (const title of ['Public page', 'Missing id page', 'Another site', 'Restricted page']) assert.ok(row(title), title);
        assert.match(row('Public page'), /data-ov-view="wiki:page:pg_real_page_identity"/);
        assert.strictEqual(place(row('Public page')), true);
        bare(row('Missing id page'));
        bare(row('Another site'));
        bare(row('Restricted page'));
    } finally { await new Promise(resolve => server.close(resolve)); }

    // Real stored documents through the actual page entry point, with no external services.
    const svc = await boot({ fetchImpl: async () => { throw new Error('external fetch forbidden in this test'); } });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-result-views-'));
    let browser;
    try {
        for (let i = 0; i < 20; i++) await svc.store.apply(doc({
            id: `pg_views_${i}`, title: `Harbor guide ${i}: ${'Long words about the waterfront '.repeat(3)}`,
            body: 'Harbor visitor information', canonical_url: `https://openvibe.wiki/w/demo/harbor-${i}`,
        }));
        const url = `${svc.base}/?q=harbor&owner=wiki`;
        const res = await fetch(url, { headers: htmlHeaders });
        assert.strictEqual(res.status, 200);
        const items = rows(await res.text()).filter(r => marker(r));
        assert.strictEqual(items.length, 20);
        assert.strictEqual(items.filter(place).length, 20);
        for (let i = 0; i < 20; i++) assert.ok(items.some(r => r.includes(`data-ov-view="wiki:page:pg_views_${i}"`)));
        assert.ok(h.findChrome(), 'Chrome is required for the 390px layout check');
        browser = await h.launch({ tmpDir: tmp });
        for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
            const page = await h.openPage(browser, await browser.newContext(), { width, height: 900, block: ['https://*', 'http://openvibe.*'] });
            try {
                await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
                await page.goto(url);
                assert.strictEqual(page.state.doc.status, 200);
                const result = await page.evaluate(`(() => {
                    const root = document.documentElement;
                    const cells = [...document.querySelectorAll('ol.res > li [data-ov-view-count]')];
                    const before = root.scrollWidth;
                    // A synthetic wide count exercises layout after Shared has filled the empty place.
                    for (const cell of cells) cell.textContent = '1,234,567 views';
                    return { count: cells.length, before, after: root.scrollWidth, viewport: root.clientWidth, window: innerWidth };
                })()`);
                assert.strictEqual(result.count, 20);
                assert.strictEqual(result.window, width);
                assert.ok(result.before <= result.viewport, `${width}px ${theme} empty counts: ${JSON.stringify(result)}`);
                assert.ok(result.after <= result.viewport, `${width}px ${theme} populated counts: ${JSON.stringify(result)}`);
                console.log(`wiki-result-views: ${width}px ${theme} ${result.before}/${result.after}, ${result.count} places`);
            } finally { await page.close(); }
        }
    } finally { if (browser) await browser.close(); await svc.stop(); fs.rmSync(tmp, { recursive: true, force: true }); }
    console.log('wiki-result-views: ok');
})().catch(e => { console.error(e); process.exit(1); });
