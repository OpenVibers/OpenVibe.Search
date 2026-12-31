'use strict';
// A Help article's result card names the question's own view ref, help:question:/a/<site>/<slug> from its
// <site>:<slug> id, and holds one count place, so one question shows one number here and on Help's own pages.
// A card that is not a public Help article with an id of that shape names nothing.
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
    // document always has an id, so this fixture injects only the search result projection (seen by an anon).
    const fake = express();
    const help = { owner: 'help', type: 'article', visibility: 'public', updated_at: '2026-12-01T00:00:00Z' };
    fake.use(pageRouter({ auth: { viewer: async () => null }, searcher: { run: async () => ({ results: [
        { ...help, id: 'openvibe.live:how-do-i-go-live', title: 'How do I go live?', canonical_url: 'https://openvibe.help/a/openvibe.live/how-do-i-go-live' },
        { ...help, id: 'openvibe.live:the-stored-slug', title: 'The id decides', canonical_url: 'https://openvibe.help/a/openvibe.live/not-the-id' },
        { ...help, title: 'Missing id', canonical_url: 'https://openvibe.help/a/openvibe.live/missing-id' },
        { ...help, id: 'help-obs', title: 'No site and slug', canonical_url: 'https://openvibe.help/a/openvibe.live/no-site-and-slug' },
        { ...help, id: 'openvibe.live:a/b', title: 'A path in the id', canonical_url: 'https://openvibe.help/a/openvibe.live/a-b' },
        { ...help, id: 'openvibe.live:one:two', title: 'A second colon', canonical_url: 'https://openvibe.help/a/openvibe.live/one-two' },
        { ...help, owner: 'blog', type: 'post', id: 'openvibe.live:how-do-i-go-live', title: 'Another site', canonical_url: 'https://openvibe.blog/p/demo' },
        { ...help, type: 'site', id: 'openvibe.live:how-do-i-go-live', title: 'Another kind', canonical_url: 'https://openvibe.help/sites/openvibe.live' },
        { ...help, id: 'openvibe.live:restricted', visibility: 'private', title: 'Restricted question', canonical_url: 'https://openvibe.help/a/openvibe.live/restricted' },
        { owner: 'wiki', type: 'page', visibility: 'public', updated_at: '2026-12-01T00:00:00Z', id: 'pg_still_a_page', title: 'A wiki page', canonical_url: 'https://openvibe.wiki/w/demo/still-a-page' },
    ], next_cursor: null }) } }));
    const server = fake.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/?q=question`, { headers: htmlHeaders });
        assert.strictEqual(res.status, 200);
        const items = rows(await res.text());
        const row = title => items.find(r => r.includes(`>${title}</a>`));
        for (const title of ['How do I go live?', 'The id decides', 'Missing id', 'No site and slug', 'A path in the id', 'A second colon', 'Another site', 'Another kind', 'Restricted question', 'A wiki page']) assert.ok(row(title), title);
        assert.match(row('How do I go live?'), /data-ov-view="help:question:\/a\/openvibe\.live\/how-do-i-go-live"/);
        assert.strictEqual(place(row('How do I go live?')), true);
        // The id names the question, not the address the card happens to link to.
        assert.match(row('The id decides'), /data-ov-view="help:question:\/a\/openvibe\.live\/the-stored-slug"/);
        assert.strictEqual(place(row('The id decides')), true);
        for (const title of ['Missing id', 'No site and slug', 'A path in the id', 'A second colon', 'Another site', 'Another kind', 'Restricted question']) bare(row(title));
        // Wiki keeps the ref it already had.
        assert.match(row('A wiki page'), /data-ov-view="wiki:page:pg_still_a_page"/);
        assert.strictEqual(place(row('A wiki page')), true);
    } finally { await new Promise(resolve => server.close(resolve)); }

    // Real stored documents through the actual page entry point, with no external services.
    const svc = await boot({ fetchImpl: async () => { throw new Error('external fetch forbidden in this test'); } });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'help-question-result-ref-'));
    let browser;
    try {
        for (let i = 0; i < 20; i++) await svc.store.apply(doc({
            owner: 'help', type: 'article', id: `openvibe.live:harbor-guide-${i}`,
            title: `Harbor guide ${i}: ${'Long words about the waterfront '.repeat(3)}`,
            body: 'Harbor visitor information',
            canonical_url: `https://openvibe.help/a/openvibe.live/harbor-guide-${i}`,
        }));
        const url = `${svc.base}/?q=harbor&owner=help`;
        const res = await fetch(url, { headers: htmlHeaders });
        assert.strictEqual(res.status, 200);
        const items = rows(await res.text()).filter(r => marker(r));
        assert.strictEqual(items.length, 20);
        assert.strictEqual(items.filter(place).length, 20);
        for (let i = 0; i < 20; i++) assert.ok(items.some(r => r.includes(`data-ov-view="help:question:/a/openvibe.live/harbor-guide-${i}"`)), `question ${i}`);
        // The place is empty in the page Search sends: Shared's ov-views fills it, Search writes no words of its own.
        assert.ok(items.every(r => r.includes('<span class="r-views" data-ov-view-count></span>')));

        assert.ok(h.findChrome(), 'Chrome is required for the 390px layout check');
        browser = await h.launch({ tmpDir: tmp });
        for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
            const page = await h.openPage(browser, await browser.newContext(), { width, height: 900, block: ['https://*', 'http://openvibe.*'] });
            try {
                await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
                await page.goto(url);
                assert.strictEqual(page.state.doc.status, 200);
                const before = await page.evaluate(`(() => {
                    const root = document.documentElement;
                    const cells = [...document.querySelectorAll('ol.res > li [data-ov-view-count]')];
                    const box = (el) => { const cs = getComputedStyle(el); const side = (s) => parseFloat(cs['border' + s + 'Width']) || 0; return { sides: [side('Top'), side('Right'), side('Bottom'), side('Left')], animation: cs.animationName }; };
                    const first = cells[0];
                    return {
                        count: cells.length,
                        before: root.scrollWidth,
                        viewport: root.clientWidth,
                        window: innerWidth,
                        empty: getComputedStyle(first).display,
                        card: box(first.closest('li')),
                        src: box(first.parentElement),
                        place: box(first),
                    };
                })()`);
                assert.strictEqual(before.count, 20);
                assert.strictEqual(before.window, width);
                assert.strictEqual(before.empty, 'none', `${width}px ${theme}: an empty place takes no room`);
                // No border inside a border: the card is a rule above the result (top only), and nothing inside it draws one.
                assert.deepStrictEqual(before.card.sides, [1, 0, 0, 0], `${width}px ${theme}: the only line on a card is the rule above it`);
                for (const part of ['src', 'place']) assert.deepStrictEqual(before[part].sides, [0, 0, 0, 0], `${width}px ${theme}: no border on the ${part}`);
                for (const part of ['card', 'src', 'place']) assert.strictEqual(before[part].animation, 'none', `${width}px ${theme}: nothing moves on the ${part}`);
                // A synthetic wide count exercises layout after Shared has filled the empty place.
                const after = await page.evaluate(`(() => {
                    const root = document.documentElement;
                    for (const cell of document.querySelectorAll('ol.res > li [data-ov-view-count]')) cell.textContent = '1,234,567 views';
                    return { after: root.scrollWidth, viewport: root.clientWidth };
                })()`);
                assert.ok(before.before <= before.viewport, `${width}px ${theme} empty counts: ${JSON.stringify(before)}`);
                assert.ok(after.after <= after.viewport, `${width}px ${theme} populated counts: ${JSON.stringify(after)}`);

                // Keyboard: Tab reaches a result's link and Enter opens it.
                await page.evaluate(`(() => {
                    window.__opened = [];
                    document.addEventListener('click', (e) => { const a = e.target.closest && e.target.closest('ol.res a.t'); if (a) { e.preventDefault(); window.__opened.push(a.getAttribute('href')); } }, true);
                })()`);
                let focused = null;
                for (let i = 0; i < 40 && !focused; i++) {
                    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
                    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
                    focused = await page.evaluate(`(() => { const a = document.activeElement; return a && a.matches && a.matches('ol.res a.t') ? { href: a.getAttribute('href'), outline: getComputedStyle(a).outlineStyle } : null; })()`);
                }
                assert.ok(focused, `${width}px ${theme}: Tab reaches a result`);
                assert.notStrictEqual(focused.outline, 'none', `${width}px ${theme}: a focused result shows a focus ring`);
                await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
                await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
                const opened = await page.evaluate('window.__opened');
                assert.strictEqual(opened.length, 1, `${width}px ${theme}: Enter opens one result`);
                assert.strictEqual(opened[0].split('?')[0], focused.href.split('?')[0], `${width}px ${theme}: Enter opens the focused result (${opened[0]})`);

                // Touch (the harness gives a phone width a touch screen): a tap opens the result under the finger.
                if (width < 700) {
                    const target = await page.evaluate(`(() => {
                        const a = document.querySelector('ol.res a.t');
                        a.scrollIntoView({ block: 'center' });
                        const r = a.getBoundingClientRect();
                        window.__opened = [];
                        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), href: a.getAttribute('href') };
                    })()`);
                    await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: target.x, y: target.y }] });
                    await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                    const tapped = await page.evaluate('window.__opened');
                    assert.strictEqual(tapped.length, 1, `${width}px ${theme}: a tap opens one result`);
                    assert.strictEqual(tapped[0].split('?')[0], target.href.split('?')[0], `${width}px ${theme}: a tap opens the result under the finger (${tapped[0]})`);
                }
                console.log(`help-question-result-ref: ${width}px ${theme} ${before.before}/${after.after}, ${before.count} places`);
            } finally { await page.close(); }
        }
    } finally { if (browser) await browser.close(); await svc.stop(); fs.rmSync(tmp, { recursive: true, force: true }); }
    console.log('help-question-result-ref: ok');
})().catch(e => { console.error(e); process.exit(1); });
