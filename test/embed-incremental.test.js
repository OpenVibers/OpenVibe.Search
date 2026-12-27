'use strict';
// Exercise the real SQL/queue and tick loop on a filled isolated PostgreSQL/PGlite database.
// Only the vector payload (pgvector extension) and AI are replaced: the identity/metadata
// columns and unique key are identical to the production table.
const assert = require('node:assert/strict');
const { testDb } = require('./db');
const { createEmbedder } = require('../server/fabric/embedder');
const { seedVectorMetadata, putMetadata } = require('./vector-metadata');

const N = 3000;
const start = 1800000000000;
const payload = JSON.stringify({ title: 'Fixture', body: 'a'.repeat(2048) });
function metadataVectors(db) {
    return {
        model: 'old', dim: 2, available: async () => true,
        async existing() {
            const rows = await db.prepare('SELECT owner,type,key,model,dim,content_hash FROM search_embeddings').all();
            return new Map(rows.map(r => [r.owner + '\0' + r.type + '\0' + r.key, r]));
        },
        async put(r) { await putMetadata(db, r, this.model, this.dim); },
    };
}
(async () => {
    const tdb = await testDb({ seed: seedVectorMetadata });
    const db = tdb.db;
    const query = db.query;
    try {
        await db.prepare(`INSERT INTO documents (owner,type,id,revision,visibility,publication_state,
            index_decision,doc,hash,via,indexed_at)
            SELECT 'wiki','page',i::text,1,'public','published','index',@doc,'hash-'||i,'api',0
            FROM generate_series(1,@n) AS i`).run({ doc: payload, n: N });
        await db.prepare(`INSERT INTO search_embeddings(owner,type,key,model,dim,content_hash)
            SELECT owner,type,id,'old',2,hash FROM documents`).run();
        // These represent the already-embedded corpus on the day the new migration is installed.
        const q = await db.prepare("SELECT to_regclass('search_embed_queue') AS name").get();
        if (q.name) await db.prepare('DELETE FROM search_embed_queue').run();
        if (tdb.store === 'pglite') {
            await db.prepare('ANALYZE documents').run();
            await db.prepare('ANALYZE search_embeddings').run();
        }
        let time = start;
        let rowsRead = 0, bytesRead = 0, resultRows = 0, resultBytes = 0, repairs = 0;
        db.query = async (sql, params) => {
            if (/INSERT INTO search_embed_queue\(rid\)\s+SELECT d.rid/.test(sql)) repairs++;
            const answer = await query(sql, params);
            for (const row of answer.rows || []) {
                resultRows++; resultBytes += Buffer.byteLength(JSON.stringify(row));
                if (typeof row.doc === 'string') { rowsRead++; bytesRead += Buffer.byteLength(row.doc); }
                else if ('content_hash' in row && 'key' in row) { rowsRead++; bytesRead += Buffer.byteLength(JSON.stringify(row)); }
            }
            return answer;
        };
        const vectors = metadataVectors(db);
        const calls = [];
        let duringEmbed = null, wrongDimension = false;
        const embeddings = { available: () => ({ configured: true }), async embed(texts) {
            calls.push(texts.length);
            if (duringEmbed) { const callback = duringEmbed; duringEmbed = null; await callback(); }
            return { ok: true, vectors: texts.map(() => Array(vectors.dim + (wrongDimension ? 1 : 0)).fill(0.2)) };
        } };
        const job = createEmbedder({ db, vectors, embeddings, config: { embed: { enabled:true, perMinute: 120 } },
            now: () => time, log: { warn() {} } });
        const reset = () => { rowsRead = bytesRead = resultRows = resultBytes = repairs = 0; calls.length = 0; };
        const explain = async (label, sql, params) => {
            if (process.env.SEARCH_EMBED_EXPLAIN !== '1') return;
            const rows = await db.prepare('EXPLAIN (ANALYZE, BUFFERS) ' + sql).all(...(params ? [params] : []));
            console.log(label + ':\n' + rows.map(r => r['QUERY PLAN']).join('\n'));
        };
        await explain('BEFORE documents', "SELECT rid,owner,type,id,hash,doc FROM documents WHERE deleted=0 AND visibility='public' AND publication_state='published' ORDER BY rid");
        await explain('BEFORE vector identities', 'SELECT owner,type,key,model,dim,content_hash FROM search_embeddings');
        await explain('PLAIN JOIN idle', `SELECT d.rid,d.owner,d.type,d.id,d.hash,d.doc FROM documents d LEFT JOIN search_embeddings e ON e.owner=d.owner AND e.type=d.type AND e.key=d.id WHERE d.deleted=0 AND d.visibility='public' AND d.publication_state='published' AND (e.model IS DISTINCT FROM @model OR e.dim IS DISTINCT FROM @dim OR e.content_hash IS DISTINCT FROM d.hash) ORDER BY d.rid LIMIT 32`, { model: 'old', dim: 2 });
        assert.deepEqual(await job.plan(), { available: true, public: N, embedded: N, pending: 0 });
        reset();
        const idle = await job.tick();
        assert.equal(idle.embedded, 0);
        assert.equal(rowsRead, 0, `idle tick read ${rowsRead} document/vector payload rows (${bytesRead} bytes)`);
        assert.equal(bytesRead, 0);
        assert.deepEqual(calls, []);
        assert.equal(repairs, 1, 'first tick reconciles metadata once');
        console.log(`initial idle: ${rowsRead} payload rows, ${bytesRead} bytes; ${resultRows} control rows, ${resultBytes} JSON bytes (no wire framing)`);
        reset();
        assert.equal((await job.tick()).embedded, 0);
        assert.equal(repairs, 0, 'ordinary idle tick does not compare the corpus');
        assert.equal(rowsRead, 0);
        assert.ok(resultRows <= 2 && resultBytes < 200);
        console.log(`regular idle: ${rowsRead} payload rows, ${bytesRead} bytes; ${resultRows} control rows, ${resultBytes} JSON bytes (no wire framing)`);
        // Import the queue SQL only for the next measurements.
        const { NEXT_SQL, REPAIR_MS } = require('../server/fabric/embed-queue');
        await explain('QUEUE idle', NEXT_SQL, { model: 'old', dim: 2, limit: 32 });
        await db.prepare("UPDATE documents SET hash=hash||'-new', doc=@doc WHERE rid IN (1,2,3)").run({ doc: payload });
        await explain('QUEUE three changes', NEXT_SQL, { model: 'old', dim: 2, limit: 32 });
        reset();
        assert.equal((await job.tick()).embedded, 3);
        assert.equal(repairs, 0);
        assert.equal(rowsRead, 3);
        assert.equal(bytesRead, Buffer.byteLength(payload) * 3);
        assert.deepEqual(calls, [3]);
        console.log(`three changed: ${rowsRead} payload rows, ${bytesRead} bytes`);
        assert.equal((await job.tick()).embedded, 0);
        await db.prepare("UPDATE documents SET hash=hash||'-next' WHERE rid=4").run();
        reset();
        assert.equal((await job.tick()).embedded, 1, 'changed between ticks is picked up');
        assert.equal(rowsRead, 1);
        vectors.model = 'new'; vectors.dim = 3;
        time += 60000;
        reset();
        const firstModel = await job.tick();
        assert.equal(firstModel.embedded, 120);
        assert.equal(repairs, 1, 'new model or dimension rechecks metadata');
        assert.equal(rowsRead, 120);
        assert.deepEqual(calls, [32,32,32,24]);
        assert.equal((await job.plan()).pending, N - 120);
        reset();
        assert.deepEqual(await job.tick(), { embedded: 0, batches: 0, queued_pending: N - 120 }, 'spent minute does not read a batch');
        assert.equal(rowsRead, 0);
        let total = firstModel.embedded;
        while (total < N) {
            time += 60000; reset();
            const step = await job.tick();
            assert.ok(step.embedded > 0 && step.embedded <= 120);
            assert.equal(rowsRead, step.embedded);
            assert.ok(calls.every(n => n <= 32));
            total += step.embedded;
        }
        assert.equal(total, N);
        assert.deepEqual(await job.plan(), { available: true, public: N, embedded: N, pending: 0 });
        reset();
        assert.equal((await job.tick()).embedded, 0);
        assert.equal(rowsRead, 0);
        // Failed writes/visibility changes do not leave phantom or private work.
        time += 60000;
        await assert.rejects(db.tx(async () => {
            await db.prepare("UPDATE documents SET hash=hash||'-rolled-back' WHERE rid=5").run();
            throw new Error('rollback');
        }), /rollback/);
        assert.equal((await job.tick()).embedded, 0);
        await db.prepare("UPDATE documents SET visibility='private',hash=hash||'-hidden' WHERE rid=5").run();
        reset();
        assert.equal((await job.tick()).embedded, 0);
        assert.equal(rowsRead, 0);
        await db.prepare("UPDATE documents SET visibility='public' WHERE rid=5").run();
        assert.equal((await job.tick()).embedded, 1, 'made public again');
        // Account for a vector repaired or removed outside this job. A plan is exact and read-only,
        // unlike the explicitly named queued_pending count between metadata repairs.
        await db.prepare("UPDATE search_embeddings SET dim=1 WHERE key='6'").run();
        const oldState = await db.prepare('SELECT * FROM search_embed_state').get();
        assert.equal((await job.plan()).pending, 1);
        assert.deepEqual(await db.prepare('SELECT * FROM search_embed_state').get(), oldState);
        assert.equal((await job.tick()).queued_pending, 0);
        time += REPAIR_MS;
        reset();
        assert.equal((await job.tick()).embedded, 1, 'periodic scan repairs a wrong-dimension vector');
        assert.equal(repairs, 1);
        assert.equal(rowsRead, 1);
        await db.prepare("DELETE FROM search_embeddings WHERE key='7'").run();
        assert.equal((await job.plan()).pending, 1);
        assert.equal((await job.tick({ repair:true })).embedded, 1, 'explicit backfill repair discovers missing vector');
        // Do not store a wrong-dimension answer or drop its queue entry.
        await db.prepare("UPDATE documents SET hash=hash||'-again' WHERE rid=8").run();
        wrongDimension = true;
        const wrong = await job.tick();
        assert.equal(wrong.error, 'invalid vectors');
        assert.equal(wrong.queued_pending, 1);
        assert.equal((await job.tick()).backoff, true);
        wrongDimension = false;
        time += 60000;
        assert.equal((await job.tick()).embedded, 1);
        // A current public document can change or become private during an in-flight synthetic
        // response. Neither stale result is stored; the new revision stays queued for next minute.
        const narrow = createEmbedder({ db, vectors, embeddings, config: { embed:{enabled:true, perMinute:2} },
            now: () => time, log:{warn(){}} });
        await db.prepare("UPDATE documents SET hash=hash||'-before-ai' WHERE rid IN (9,10)").run();
        const before9 = await db.prepare("SELECT content_hash FROM search_embeddings WHERE key='9'").get();
        const before10 = await db.prepare("SELECT content_hash FROM search_embeddings WHERE key='10'").get();
        duringEmbed = async () => {
            await db.prepare("UPDATE documents SET hash=hash||'-after-ai' WHERE rid=9").run();
            await db.prepare("UPDATE documents SET hash=hash||'-after-ai', visibility='private' WHERE rid=10").run();
        };
        reset();
        assert.deepEqual(await narrow.tick(), { embedded:0, batches:1, queued_pending:1 });
        assert.deepEqual(await db.prepare("SELECT content_hash FROM search_embeddings WHERE key='9'").get(), before9);
        assert.deepEqual(await db.prepare("SELECT content_hash FROM search_embeddings WHERE key='10'").get(), before10);
        time += 60000; reset();
        assert.equal((await narrow.tick()).embedded, 1);
        assert.equal((await narrow.plan()).pending, 0);
        assert.equal((await narrow.plan()).public, N-1);
        console.log('embed-incremental: 3000 docs; idle 0 payload rows, changed 3, next tick 1, model/dim all in bounded batches; repair, rollback, refusal and in-flight change pass');
    } finally { db.query = query; await tdb.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
