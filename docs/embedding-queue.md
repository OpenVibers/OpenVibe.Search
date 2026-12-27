# Meaning index: what one tick reads

The canonical documents table now records a pending document identity in the same transaction
as an eligible insert, hash change, or return to public/published. Hiding, retiring, or deleting
the document removes that identity. The queue stores only the existing numeric document id,
not its text. This expand migration also catches writes from an older release during rollback.

First use, a model/dimension change, and every six hours compare the indexed metadata
in the database and restore missing queue entries. A restart reuses the last completed
comparison. A normal tick takes the next rids from the queue's primary key in rid order,
up to a 32-document batch and the minute's remaining allowance, then probes the existing
documents and vector primary keys. Only a still-public, stale document returns its body.
AI is outside the database transaction; the latest public state, hash and vector generation
are checked again before a vector and its queue removal commit together.

`plan()` is a read-only exact SQL count with the previous public/embedded/pending semantics.
`tick().queued_pending` is the number of waiting queue entries, not a claim about all missing
vectors between repairs. The backfill command forces a comparison and confirms the exact
count before reporting completion. A wrong-dimension or failed answer keeps the queue entry
and the existing back-off. The pre-existing vector column's dimension is not changed.

## Filled synthetic database measurement

`SEARCH_EMBED_EXPLAIN=1 node test/embed-incremental.test.js` reproduces the before/after plans
and executes a 3,000-document test with 2,077-byte synthetic bodies and the production
identity/model/dimension/hash columns and primary key. PGlite is local PostgreSQL; the
pgvector payload and the embedding client are synthetic. These are database plan and
result-set measurements, not timing claims about production PostgreSQL or pgvector.

| Query (3,000 current documents) | Actual result rows | Large-table probes / shared buffers | Execution |
| --- | ---: | --- | ---: |
| Previous documents query | 3,000 | documents primary-key scan, 89 buffers | 10.203 ms |
| Previous identities query | 3,000 | vector metadata sequential scan, 25 buffers | 17.978 ms |
| Plain left join with stale predicate and LIMIT 32 | 0 | 3,000 document rows, 3,000 vector primary-key probes, 9,089 buffers | 45.629 ms |
| Queued lookup, idle | 0 | **neither corpus table executed**, 12 small-table buffers | 0.091 ms |
| Queued lookup, three changed rids | 3 | 3 document and 3 vector primary-key probes, 36 buffers | 0.697 ms |

Observed abbreviated EXPLAIN:
```
BEFORE: Index Scan using documents_pkey (actual rows=3000)
BEFORE: Seq Scan on search_embeddings (actual rows=3000)
PLAIN:  Limit -> Nested Loop Left Join (actual rows=0; Rows Removed by Filter=3000)
          Index Scan documents_pkey (rows=3000 loops=1)
          Index Scan search_embeddings_pkey (rows=1 loops=3000)
AFTER:  Nested Loop Left Join (actual rows=0)
          Limit -> Index Only Scan search_embed_queue_pkey (rows=0; Heap Fetches=0)
          Index Scan documents_pkey (never executed)
          Index Scan search_embeddings_pkey (never executed)
AFTER, 3 changed:
          Index Only Scan search_embed_queue_pkey (rows=3)
          Index Scan documents_pkey (rows=1 loops=3)
          Index Scan search_embeddings_pkey (rows=1 loops=3)
```

Before the fix the fail-first tick returned 6,000 payload rows to JavaScript (6,504,786
serialized bytes). After it, ordinary idle returned zero payload rows/bytes and two small
control rows (57 JSON bytes, excluding wire framing). The first idle boot's one-time
metadata repair returned zero payload rows and three control rows (93 JSON bytes).
Three changed documents returned precisely three bodies (6,231 bytes), and a change
between ticks returned one. The model/dimension change processed all 3,000 in
120-document minutes and 32-document batches; an exhausted allowance read no bodies.
The same test checks exact dry-run counts, six-hour/explicit repair, rollback, a document
made public again, an invalid vector response, and changes or withdrawal of public state
while a synthetic response is pending.

No live document, AI call, external database, production EXPLAIN or provider benchmark
was used. PostgreSQL/pgvector deployment and the production-scale repair plan remain
follow-up measurements; the periodic comparison still scans metadata on purpose.
