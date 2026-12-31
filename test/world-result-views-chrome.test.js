'use strict';
// The real search results renderer, with already-supplied dummy public results, no database or service.
// Chrome mounts the real result markup and style, and Shared's public count painter with inert counts.
// No tracker, credentials, private data or external requests are used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { parseHTML } = createRequire(require.resolve('openvibe-shared/package.json'))('linkedom');
const { resultsHtml } = require('../server/web/page');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');

const world = (id, fields = {}) => ({
    owner: 'games', type: 'world', id, visibility: 'public',
    title: 'A neutral creator world', summary: 'A little town with trees.',
    snippet_html: '', canonical_url: 'https://fixture.invalid/worlds/' + id,
    updated_at: '2026-12-31T10:00:00Z', ...fields,
});
const ids = ['0190e123-4d56-7890-8abc-123456789001', '0190e123-4d56-7890-8abc-123456789002'];
const results = [
    world(ids[0]), world(ids[1]),
    world('w'.repeat(199)), world('w'.repeat(200)),
    world(undefined), world(''), world(' '.repeat(3)), world('w'.repeat(201)),
    world('same-id', { owner: 'wiki', type: 'page' }),
    world('games:example', { owner: 'help', type: 'article' }),
    world('sample', { type: 'game' }),
];
const expected = [`games:world:${ids[0]}`, `games:world:${ids[1]}`, `games:world:${'w'.repeat(199)}`, `games:world:${'w'.repeat(200)}`, null, null, null, null, 'wiki:page:same-id', 'help:question:/a/games/example', null];

const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const source = fs.readFileSync(path.join(shared, 'ov-views.js'), 'utf8');
const fn = (name) => {
    const m = source.match(new RegExp('^    function '+name+'\\([^\\n]*\\) \\{[\\s\\S]*?^    \\}', 'm'));
    assert.ok(m, 'pinned Shared public painter: ' + name);
    return m[0];
};
const painter = ['trim1', 'fmtCount', 'eyeIcon', 'countEl', 'wipe'].map(fn).join('\n');
const countCss = fs.readFileSync(path.join(shared, 'ov-views.css'), 'utf8').replace(/@import[^;]+;/g, '');
// Render the rows directly: no server, shell boot, footer, site calls or tracker.
const markup = '<main class="results">' + resultsHtml(results) + '</main>';
const styles = fs.readFileSync(require.resolve('../server/web/page'), 'utf8')
    .match(/<style>\s*\/\* The network theme[\s\S]*?<\/style>/)[0].slice(7,-8);
function fixture(themeId) {
    const theme = BUILTIN_THEMES.find(t => t.id === themeId);
    const vars = Object.entries(theme.variables).map(([k,v]) => k+':'+v).join(';');
    return `<!doctype html><html data-theme="${theme.id}" data-theme-mode="${theme.mode}" data-ov-motion="off" style="${vars};color-scheme:${theme.mode}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action 'none'; connect-src 'none'">
<style>${styles}\n${countCss}</style></head><body>${markup}<script>
const doc=document,cleanups=new WeakMap(),styles=()=>{}, normRef=(r)=>r;
function showSheet(){throw Error('only public count display in this fixture')}
${painter}
const values=new Map(${JSON.stringify([[expected[0], 1200],[expected[1], 0]])});
for(const row of document.querySelectorAll('ol.res>li[data-ov-view]')){
  const ref=row.dataset.ovView,v=values.get(ref);
  if(v!==undefined){const [service,kind,id]=ref.split(':');countEl(row.querySelector('[data-ov-view-count]'),{service,kind,id},{views:v});}
}
window.activations=[];
document.addEventListener('click',e=>{const a=e.target.closest('ol.res a.t');if(a){e.preventDefault();activations.push(a.getAttribute('href'));}});
</script></body></html>`;
}

(async () => {
    let browser;
    try {
        const { document }=parseHTML(markup);
        const rows=[...document.querySelectorAll('ol.res>li')];
        assert.equal(rows.length,results.length);
        assert.deepEqual(rows.map(r=>r.getAttribute('data-ov-view')),expected,'the world id is the source id; two worlds with the same title stay distinct');
        assert.deepEqual(rows.map(r=>r.querySelectorAll('[data-ov-view-count]').length),expected.map(r=>r?1:0));
        assert.equal(rows[0].querySelector('a.t').getAttribute('href'),results[0].canonical_url);
        assert.equal(rows[1].querySelector('a.t').getAttribute('href'),results[1].canonical_url);
        assert.ok(rows.every(r=>!r.querySelector('[data-ov-view-count]')?.textContent),'the server leaves the count empty until it is known');
        // The HTML assertion above runs even if Chrome is unavailable.
        if (process.env.OV_SKIP_BROWSER==='1'||!h.findChrome()) { console.log('world-result-views-chrome: HTML passed; Chrome skipped'); if(process.env.OV_REQUIRE_BROWSER==='1') throw Error('Chrome required'); return; }
        browser=await h.launch({args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
        for(const width of [390,1280])for(const theme of ['paper','vibe']){
            const context=await browser.newContext();
            try{
                const p=await h.openPage(browser,context,{width,height:900,block:['https://*']});
                if(width===390)await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                await p.goto('data:text/html;base64,'+Buffer.from(fixture(theme)).toString('base64'),{maxMs:6000});
                const m=await p.evaluate(`(()=>{const rows=[...document.querySelectorAll('ol.res>li')].slice(0,2);
                    return {width:document.documentElement.scrollWidth,rows:rows.map(r=>{const c=r.querySelector('[data-ov-view-count]'),a=r.querySelector('a.t'),b=c.getBoundingClientRect(),d=r.getBoundingClientRect(),ar=a.getBoundingClientRect();
                    return {text:c.textContent,label:c.getAttribute('aria-label'),eye:c.querySelectorAll('svg').length,inside:b.width>0&&b.left>=d.left-1&&b.right<=d.right+1,notTarget:!c.matches('button,a,[tabindex],[role=button]'),anchor:ar.width>0&&ar.height>0,point:{x:Math.round(ar.left+ar.width/2),y:Math.round(ar.top+ar.height/2)}};})};})()`);
                assert.ok(m.width<=width+1,'no horizontal overflow');
                assert.ok(await p.evaluate("[...document.querySelectorAll('ol.res>li')].slice(2,4).every(r=>{const c=r.querySelector('[data-ov-view-count]');return c&&c.textContent===''&&getComputedStyle(c).display==='none';})"),'unprovided counts stay unknown and do not say zero');
                assert.deepEqual(m.rows.map(r=>[r.text,r.label,r.eye,r.inside,r.notTarget,r.anchor]),[['1.2k','1.2k views',1,true,true,true],['0','0 views',1,true,true,true]],'known count, zero, and no new tab stop');
                if(width===390){
                    const point=m.rows[0].point;
                    assert.ok(await p.evaluate(`document.elementFromPoint(${point.x},${point.y}).closest('ol.res a.t')!==null`),'touch reaches the title');
                    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
                    await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                }else{
                    await p.evaluate("document.querySelector('ol.res a.t').focus()");
                    assert.ok(await p.evaluate("document.activeElement===document.querySelector('ol.res a.t')"));
                    await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});
                    await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                }
                assert.deepEqual(await p.evaluate('window.activations'),[results[0].canonical_url],'title activation kept; no external navigation');
                console.log(`world-result-views: ${width} ${theme} count, geometry and title activation passed`);
            }finally{await context.dispose();}
        }
    }finally{if(browser)await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
