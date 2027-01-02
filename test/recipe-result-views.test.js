'use strict';
// Food indexes by slug, so a recipe result needs the same explicit ref as its own page.
// Only synthetic public result metadata, with the real projection and results renderer. The
// mounted visual fixture replays the printed result cards with a dummy filled count;
// it never loads the app, tracks a view, or calls another site.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { projection } = require('../server/api/query');
const { resultsHtml } = require('../server/web/page');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { dir: shared } = require('openvibe-shared/files');

const ref = 'food:recipe:lib_0123456789abcdef';
const nextRef = 'food:recipe:lib_123456789abcdef0';
const longTitle = 'A fictional rice recipe: affordable ingredients for a long weekday lunch';
const common = { owner: 'food', type: 'recipe', visibility: 'public', revision: 1, updated_at: '2026-12-01T00:00:00Z' };
const item = (id, title, extra = {}) => projection({ ...common, id, title, canonical_url: 'https://fixture.invalid/recipes/library/' + id,
    summary: 'Fictional recipe metadata', ...extra }, { index_decision: 'index' });
const rows = html => [...html.matchAll(/<li(?:\s[^>]*)?>[\s\S]*?<\/li>/g)].map(m => m[0]);
const marked = (row, expected) => {
    assert.ok(row.includes('data-ov-view="' + expected + '"'), 'canonical ref ' + expected);
    assert.equal((row.match(/<span class="r-views" data-ov-view-count><\/span>/g) || []).length, 1);
};
const bare = row => assert.ok(!/data-ov-view(?:=|-count)/.test(row), 'no guessed ref or count place');

async function resultPage() {
    let results = [
        item('cheap-rice-bowl', longTitle, { facets: { view_ref: ref } }),
        item('second-recipe', 'Second fictional recipe', { facets: { view_ref: nextRef } }),
        item('lib_0123456789abcdef', 'Legacy document without explicit ref', { facets: { kind: 'recipe' } }),
        item('slug-only', 'Slug is not the canonical id', { facets: { view_ref: 'food:recipe:slug-only' } }),
        item('missing-id', 'Missing canonical id', { facets: { view_ref: 'food:recipe:lib_' } }),
        item('wrong-service', 'Wrong ref kind', { facets: { view_ref: 'wiki:page:lib_0123456789abcdef' } }),
        item('array', 'Ambiguous facet', { facets: { view_ref: [ref, nextRef] } }),
        item('long', 'Overlength id', { facets: { view_ref: 'food:recipe:lib_' + 'a'.repeat(197) } }),
        item('blank', 'Ref with stray whitespace', { facets: { view_ref: ref + '\n' } }),
        item('not-recipe', 'Nonrecipe metadata', { type: 'place', facets: { view_ref: ref } }),
        item('other', 'Different site metadata', { owner: 'blog', facets: { view_ref: ref } }),
        item('restricted-label', 'Nonpublic presentation label', { visibility: 'unlisted', facets: { view_ref: ref } }),
        item('pg_test', 'Wiki still counts its own id', { owner: 'wiki', type: 'page' }),
    ];
    const get = () => resultsHtml(results);
    const html = await get();
    const all = rows(html);
    const row = title => { const r = all.find(r => r.includes(title)); assert.ok(r, title); return r; };
    marked(row(longTitle), ref);
    assert.ok(!row(longTitle).includes('food:recipe:cheap-rice-bowl'), 'the slug is not the count key');
    marked(row('Second fictional recipe'), nextRef);
    for (const result of results.slice(2, -1)) bare(row(result.title));
    marked(row('Wiki still counts its own id'), 'wiki:page:pg_test');
    // Each new projection is authoritative: a replacement (same slug) changes the ref,
    // and an older document with no explicit field renders no marker rather than reusing it.
    results = [item('cheap-rice-bowl', longTitle, { revision: 2, facets: { view_ref: nextRef } })];
    const newer = rows(await get()).find(r => r.includes(longTitle));
    marked(newer, nextRef);
    assert.ok(!newer.includes(ref), 'no stale marker from a previous result');
    results = [item('cheap-rice-bowl', longTitle, { facets: { kind: 'recipe' } })];
    bare(rows(await get()).find(r => r.includes(longTitle)));
    // Match Shared's 200-character id ceiling on the explicit recipe ref, including lib_.
    for (const length of [199, 200, 201]) {
        const value = 'food:recipe:lib_' + 'a'.repeat(length - 4);
        const card = resultsHtml([item('limit', 'ID bound', {facets:{view_ref:value}})]);
        if(length<=200) marked(card,value); else bare(card);
    }
    bare(resultsHtml([item('no-facets', 'Older recipe without facets')]));
    console.log('recipe-result-views: explicit canonical refs, replacement/absent controls, ten bare results, Wiki control');
    return html;
}

async function visual(html) {
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
        if (process.env.OV_REQUIRE_CHROME === '1') throw Error('recipe-result-views: Chrome required');
        // Match Shared's 200-character id ceiling on the explicit recipe ref, including lib_.
    for (const length of [199, 200, 201]) {
        const value = 'food:recipe:lib_' + 'a'.repeat(length - 4);
        const card = resultsHtml([item('limit', 'ID bound', {facets:{view_ref:value}})]);
        if(length<=200) marked(card,value); else bare(card);
    }
    bare(resultsHtml([item('no-facets', 'Older recipe without facets')]));
    console.log('recipe-result-views: visual unavailable (no Chrome); SSR checks ran');
        return;
    }
    // The exact inline stylesheet printed by the result page, not its external shell.
    const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'page.js'), 'utf8');
    const css = [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(m => m[0]).find(s => s.includes('.r-views:empty'));
    const list = html;
    const viewsCss = fs.readFileSync(path.join(shared, 'ov-views.css'), 'utf8').replace(/@import[^;]+;/g, '');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-result-views-'));
    let browser;
    try {
        browser = await h.launch({ tmpDir: tmp, args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const width of [390,1280]) for(const theme of ['paper','vibe']) {
            const page = await h.openPage(browser, await browser.newContext(), {width, height:900});
            try {
                if (width === 390) await page.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                const tokens = BUILTIN_THEMES.find(t=>t.id===theme).variables;
                const vars = Object.entries(tokens).map(([k,v])=>k+':'+v).join(';');
                const doc = `<!doctype html><html data-theme-mode="${theme === 'paper' ? 'light' : 'dark'}" data-ov-motion="off" style="${vars}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">${css}<style>${viewsCss}</style></head><body><main>${list}</main></body></html>`;
                await page.goto('data:text/html;base64,'+Buffer.from(doc).toString('base64'));
                const result = await page.evaluate(`(() => {
                    const root = document.documentElement;
                    const cells = [...document.querySelectorAll('ol.res > li[data-ov-view^="food:recipe:"] [data-ov-view-count]')];
                    const empty = cells.every(c=>getComputedStyle(c).display==='none');
                    const before=root.scrollWidth;
                    for(const cell of cells) {
                        cell.classList.add('ov-view-count');
                        cell.innerHTML='<svg class="ov-view-eye" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/></svg><span class="ov-view-num">1,234,567</span>';
                    }
                    const contained = cells.every(c=>{const b=c.closest('li').getBoundingClientRect(), p=c.getBoundingClientRect();return p.width>0&&p.left>=b.left&&p.right<=b.right&&p.bottom<=b.bottom});
                    return {count:cells.length,empty,before,after:root.scrollWidth,viewport:root.clientWidth,contained};
                })()`);
                assert.equal(result.count,2); assert.ok(result.empty && result.contained);
                assert.ok(result.before<=result.viewport && result.after<=result.viewport, 'no horizontal overflow');
                // Actual keyboard Tab reaches both result links.
                for(const label of ['cheap-rice-bowl','second-recipe']) {
                    for(const type of ['keyDown','keyUp']) await page.send('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                    assert.ok(await page.evaluate(`document.activeElement.href.endsWith('/${label}')`), 'keyboard reaches '+label);
                }
                // Count painting adds no nested controls. A real touch on the first title
                // can be observed without following its URL (all external requests blocked).
                if(width===390) {
                    const point=await page.evaluate(`(() => {const a=document.querySelector('ol.res a.t');a.scrollIntoView({block:'center'});a.addEventListener('click',e=>{e.preventDefault();window.tapped=true},{once:true});const b=a.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()`);
                    await page.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
                    await page.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                    await h.eventually(async()=>assert.equal(await page.evaluate('window.tapped'),true));
                }
                console.log(width,theme,JSON.stringify(result));
            } finally { await page.close(); }
        }
    } finally { if(browser)await browser.close(); fs.rmSync(tmp,{recursive:true,force:true}); }
}

(async()=>{ await visual(await resultPage()); })().catch(e=>{console.error(e);process.exitCode=1;});
