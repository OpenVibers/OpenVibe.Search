'use strict';
// UI note #2500: at 1280 px the Tours and Work source cards had no visible keyboard focus ring.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { boot, doc } = require('./helpers');
if (!h.findChrome()) throw new Error('Chrome is required for source-card-focus-chrome');
const tab = async (p) => {
    await p.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
    await new Promise((r) => setTimeout(r, 20));
};
(async () => {
    const svc = await boot();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'search-focus-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        await svc.store.apply(doc({ owner: 'work', type: 'job', id: 'job-1', title: 'Robot engineer', canonical_url: 'https://openvibe.work/jobs/job-1', updated_at: '2026-10-21T10:00:00Z' }));
        await svc.store.apply(doc({ owner: 'tours', type: 'place', id: 'place-1', title: 'A plaza', canonical_url: 'https://openvibe.tours/p/place-1', updated_at: '2026-10-21T10:00:00Z' }));
        const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
        await p.goto(svc.base + '/');
        const found = new Map();
        for (let i = 0; i < 90 && found.size < 2; i++) {
            await tab(p);
            const f = JSON.parse(await p.evaluate(`(() => { const e = document.activeElement; const s = getComputedStyle(e); return JSON.stringify({ cls: String(e.className || ''), href: e.getAttribute && e.getAttribute('href'), outline: s.outlineStyle, width: s.outlineWidth, color: s.outlineColor }); })()`));
            if (f.cls.split(/\s+/).includes('sc-card') && /^\/\?owner=(tours|work)$/.test(f.href || '')) found.set(f.href, f);
        }
        for (const href of ['/?owner=tours', '/?owner=work']) assert.ok(found.has(href), `keyboard focus reaches ${href}`);
        for (const [href, f] of found) {
            assert.notStrictEqual(f.outline, 'none', `${href} has an outline`);
            assert.ok(parseFloat(f.width) >= 2, `${href} outline ${f.width}`);
        }
        await p.close();
        console.log('source-card-focus-chrome: ok ' + [...found.keys()].map((x) => `${x} ${found.get(x).width} ${found.get(x).color}`).join(', '));
    } finally { await browser.close(); await svc.stop(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
