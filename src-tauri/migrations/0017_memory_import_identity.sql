-- Keep import identity on the owning memory so deletes, rollback and
-- SQLite backup snapshots carry it through the same transaction.
ALTER TABLE memories ADD COLUMN import_identity BLOB;
ALTER TABLE memories ADD COLUMN original_content_hash BLOB;

CREATE INDEX idx_memories_import_identity
    ON memories(character_id, import_identity)
    WHERE import_identity IS NOT NULL;
