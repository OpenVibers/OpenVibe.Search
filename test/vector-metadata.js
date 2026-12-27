'use strict';
// PGlite/ordinary PG test databases do not have pgvector. Seed the metadata shape as the
// database owner, just as production's migration does; the service role is DML-only.
async function seedVectorMetadata(db) {
    await db.prepare(`CREATE TABLE search_embeddings (
        owner text COLLATE "C" NOT NULL, type text COLLATE "C" NOT NULL, key text COLLATE "C" NOT NULL,
        model text COLLATE "C" NOT NULL, dim integer NOT NULL, content_hash text COLLATE "C" NOT NULL,
        PRIMARY KEY(owner,type,key))`).run();
}

async function putMetadata(db, r, model, dim) {
    await db.prepare(`INSERT INTO search_embeddings(owner,type,key,model,dim,content_hash) VALUES (?,?,?,?,?,?)
        ON CONFLICT(owner,type,key) DO UPDATE SET model=EXCLUDED.model, dim=EXCLUDED.dim, content_hash=EXCLUDED.content_hash`)
        .run(r.owner, r.type, r.key, model, dim, r.contentHash);
}

module.exports = { seedVectorMetadata, putMetadata };
