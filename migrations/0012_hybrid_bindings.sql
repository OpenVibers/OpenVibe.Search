-- phase: expand
-- A hybrid answer's vector list, kept for its later pages (server/fabric/bindings.js, server/api/query.js). Each page
-- rebuilds the fused list from the keyword top 100 and the vector top 100; the vector side is read once, on the first
-- page, and every later page uses that same list, so a page never replays or skips a result because the vector side
-- changed, failed or came back in between. A cursor holds at most 512 characters (search.query@1), too few for 100
-- rids, so it carries the token and the list lives here. The token is a hash of the query and the list: no person, no
-- query text, only public listed document rids. Rows go after a day. Additive: one new empty table.
CREATE TABLE IF NOT EXISTS hybrid_bindings (
    token      text COLLATE "C" PRIMARY KEY,
    rids       text NOT NULL,
    created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hybrid_bindings_created ON hybrid_bindings (created_at);
