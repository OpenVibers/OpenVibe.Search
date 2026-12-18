'use strict';
// Task BJ: Search MCP discovery, command-line recipes executed on fixtures, and llms agent links.
const assert = require('assert');
const { execFileSync } = require('child_process');
const { boot, request, doc, suite } = require('./helpers');

const jq = (selector, body) => JSON.parse(execFileSync('jq', ['-c', selector], { input: body, encoding: 'utf8' }).trim());
const SITE = 'https://search.openvibe.network';
const t = suite('llms-cli');
let svc, origin;

t('boot fixtures', async () => {
    svc = await boot();
    origin = svc.config.baseUrl;
    await svc.store.apply(doc({
        id: 'cli-pub', owner: 'wiki', type: 'page', title: 'Search CLI fixture', summary: 'A fixture for command line recipes.',
        body: 'Search CLI fixture body text.', canonical_url: 'https://openvibe.wiki/p/cli-fixture', updated_at: '2026-09-10T08:30:00Z',
    }));
});

t('MCP card and agent descriptor advertise Search and the network MCP servers', async () => {
    const agent = await request(svc.base, 'GET', '/.well-known/agent.json');
    assert.strictEqual(agent.status, 200);
    const manifest = JSON.parse(agent.text);
    assert.strictEqual(manifest.id, 'search');
    assert.deepStrictEqual(manifest.mcp, { transport: 'streamable-http', url: `${SITE}/mcp` });

    for (const path of ['/.well-known/mcp.json', '/.well-known/mcp']) {
        const mcp = await request(svc.base, 'GET', path);
        assert.strictEqual(mcp.status, 200, path);
        assert.match(mcp.headers.get('content-type') || '', /^application\/json/);
        assert.strictEqual(mcp.headers.get('cache-control'), 'public, max-age=3600');
        const card = JSON.parse(mcp.text);
        assert.strictEqual(card.site, 'search.openvibe.network');
        assert.ok(card.servers.some((s) => s.url === `${SITE}/mcp` && s.transport === 'streamable-http'), 'Search own MCP server');
        assert.ok(card.servers.some((s) => s.url === 'https://openvibe.services/mcp' && s.transport === 'streamable-http'), 'network MCP server');
        assert.strictEqual(card.agentCard, `${SITE}/.well-known/agent.json`);
        assert.strictEqual(card.llms, `${SITE}/llms.txt`);
        assert.strictEqual(card.network_map, 'https://openvibe.network/llms.txt');
    }
});

t('documented CLI recipes run on search, OpenAPI, release fixtures plus home Markdown', async () => {
    const searchRes = await request(svc.base, 'GET', '/api/v1/search?q=fixture');
    assert.strictEqual(searchRes.status, 200, searchRes.text.slice(0, 300));
    const searchBody = JSON.parse(searchRes.text);
    const results = jq('.results | map({title, canonical_url})', searchRes.text);
    assert.deepStrictEqual(results, searchBody.results.map(({ title, canonical_url }) => ({ title, canonical_url })), 'search selector matches fixture');
    assert.ok(results.some((r) => r.title === 'Search CLI fixture'));

    const open = await request(svc.base, 'GET', '/openapi.json');
    assert.strictEqual(open.status, 200);
    const pathCount = jq('.paths | keys | length', open.text);
    assert.strictEqual(pathCount, Object.keys(JSON.parse(open.text).paths || {}).length, 'OpenAPI selector matches fixture');
    assert.ok(pathCount > 0);

    const release = await request(svc.base, 'GET', '/release.json');
    assert.strictEqual(release.status, 200);
    const releaseBody = JSON.parse(release.text);
    assert.deepStrictEqual(jq('{service, release}', release.text), { service: releaseBody.service, release: releaseBody.release }, 'release selector matches fixture');
    assert.strictEqual(releaseBody.service, 'search');

    const md = await request(svc.base, 'GET', '/', { headers: { accept: 'text/markdown' } });
    assert.strictEqual(md.status, 200);
    assert.match(md.headers.get('content-type') || '', /^text\/markdown/);
    assert.ok(md.text.includes(`canonical: "${SITE}/"`), 'home Markdown twin names its canonical');
    assert.ok(md.text.includes('OpenVibe.Search'), 'home Markdown twin answers with the public page');
    const html = await request(svc.base, 'GET', '/', { headers: { accept: 'text/html' } });
    assert.strictEqual(html.status, 200);
    assert.match(html.headers.get('content-type') || '', /^text\/html/);
});

t('llms.txt has one Command line block, agent links and Optional last; llms-full keeps recipes first', async () => {
    const r = await request(svc.base, 'GET', '/llms.txt');
    assert.strictEqual(r.status, 200);
    const text = r.text;
    assert.strictEqual((text.match(/## Command line/g) || []).length, 1, 'one Command line section');
    assert.ok(text.includes(`curl -fsS "${origin}/api/v1/search?q=fixture" | jq '.results | map({title, canonical_url})'`), 'search recipe');
    assert.ok(text.includes(`curl -fsS "${origin}/openapi.json" | jq '.paths | keys | length'`), 'OpenAPI recipe');
    assert.ok(text.includes(`curl -fsS "${origin}/release.json" | jq '{service, release}'`), 'release recipe');
    assert.ok(text.includes(`curl -fsS -H "Accept: text/markdown" "${origin}/" | head -20`), 'Markdown recipe');
    assert.ok(text.includes(`${origin}/.well-known/agent.json`), 'agent descriptor linked');
    assert.ok(text.includes(`${origin}/.well-known/mcp.json`), 'MCP card linked');
    assert.ok(text.includes(`${origin}/openapi.json`), 'OpenAPI linked');
    assert.ok(text.includes('https://openvibe.network/agents'), 'network front door linked');
    assert.ok(text.includes('```\n\n## Optional\n'), 'Command line ends before Optional');
    assert.ok(text.includes('\n## Optional\n') && text.lastIndexOf('\n## ') === text.indexOf('\n## Optional\n'), 'Optional remains last');
    for (const p of [`${origin}/saved`, `${origin}/console`, `${origin}/api/v1/owners`, `${origin}/internal/events`]) {
        assert.ok(!text.includes(p), `private path absent: ${p}`);
    }

    const full = await request(svc.base, 'GET', '/llms-full.txt');
    assert.strictEqual(full.status, 200);
    assert.ok(Buffer.byteLength(full.text, 'utf8') <= 512 * 1024, 'within maxBytes');
    assert.strictEqual((full.text.match(/## Command line/g) || []).length, 1, 'one Command line section in full text');
    assert.ok(full.text.indexOf('## Command line') < full.text.indexOf('## Public routes'), 'recipes come before page content');
    assert.ok(full.text.includes(`curl -fsS "${origin}/api/v1/search?q=fixture" | jq '.results | map({title, canonical_url})'`), 'full text carries recipes');
    assert.ok(full.text.includes('/api/v1/search?q='), 'public endpoints remain in full text');
});

t('shutdown', async () => { await svc.stop(); });

t.run();
