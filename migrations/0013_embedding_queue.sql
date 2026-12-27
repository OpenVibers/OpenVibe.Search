-- phase: expand
-- Keep only a document identity waiting for semantic indexing, never another copy of its text.
-- The trigger is on the canonical write table, so older releases during rollback and bulk repairs
-- also queue changes in the same transaction. Existing documents are compared by the embedder
-- on its first tick (then only when the model/dimension changes or its periodic repair is due).
CREATE TABLE search_embed_queue (
    rid bigint PRIMARY KEY REFERENCES documents(rid) ON DELETE CASCADE
);

CREATE TABLE search_embed_state (
    singleton boolean PRIMARY KEY CHECK (singleton),
    model text COLLATE "C",
    dim integer,
    scanned_at bigint
);
INSERT INTO search_embed_state(singleton) VALUES (true);

CREATE FUNCTION search_queue_embedding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.deleted <> 0 OR NEW.visibility IS DISTINCT FROM 'public'
        OR NEW.publication_state IS DISTINCT FROM 'published' THEN
        DELETE FROM search_embed_queue WHERE rid = NEW.rid;
    ELSIF TG_OP = 'INSERT' THEN
        INSERT INTO search_embed_queue(rid) VALUES (NEW.rid) ON CONFLICT DO NOTHING;
    ELSIF OLD.deleted <> 0 OR OLD.visibility IS DISTINCT FROM 'public'
        OR OLD.publication_state IS DISTINCT FROM 'published' OR OLD.hash IS DISTINCT FROM NEW.hash THEN
        INSERT INTO search_embed_queue(rid) VALUES (NEW.rid) ON CONFLICT DO NOTHING;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER search_queue_embedding
AFTER INSERT OR UPDATE OF hash, deleted, visibility, publication_state ON documents
FOR EACH ROW EXECUTE FUNCTION search_queue_embedding();
