//! Relocate colliding memory IDs on the disposable database before a skip import.
//! The caller already applied character routing. A local edit for the same
//! character wins, but an unrelated character's integer ID is not a duplicate.

use super::{import_table_exists, CharacterMerge};
use crate::error::KokoroError;
use sqlx::SqliteConnection;

/// Fingerprint the original record, not the archive. The same record can
/// occur in a manual export, an automatic backup and a later incremental copy.
fn source_identity(owner: &str, id: i64, created_at: i64, content_hash: &[u8]) -> Vec<u8> {
    use sha2::{Digest, Sha256};
    Sha256::new()
        .chain_update(b"kokoro-memory-import-v1")
        .chain_update(id.to_le_bytes())
        .chain_update(created_at.to_le_bytes())
        .chain_update(content_hash)
        .chain_update(owner.as_bytes())
        .finalize()
        .to_vec()
}

/// The same source row can be present in manual and scheduled archives.
/// Hash the original coordinates and exact text once, before changing owners.
pub(super) async fn identify_sources(db: &mut SqliteConnection) -> Result<(), KokoroError> {
    sqlx::query(
        "CREATE TEMP TABLE backup_source_keys (
             id INTEGER PRIMARY KEY, identity BLOB NOT NULL, digest BLOB NOT NULL
         )",
    )
    .execute(&mut *db)
    .await?;
    collect_keys(
        db,
        "SELECT id, character_id, created_at, content, original_content_hash
         FROM import_db.memories
         WHERE id > ? AND import_identity IS NULL AND content IS NOT NULL
           AND character_id IS NOT NULL AND created_at IS NOT NULL
         ORDER BY id LIMIT 128",
    )
    .await?;
    sqlx::query(
        "UPDATE import_db.memories AS m
         SET import_identity = k.identity, original_content_hash = k.digest
         FROM temp.backup_source_keys k WHERE k.id = m.id",
    )
    .execute(&mut *db)
    .await?;
    Ok(())
}

// Keep batches below SQLite's legacy bind limit. Only the two hashes and
// the row number are kept beyond the current batch.
async fn collect_keys(db: &mut SqliteConnection, select: &str) -> Result<(), KokoroError> {
    use sqlx::Row;
    sqlx::query("DELETE FROM temp.backup_source_keys")
        .execute(&mut *db)
        .await?;
    let mut last = i64::MIN;
    loop {
        let rows = sqlx::query(select).bind(last).fetch_all(&mut *db).await?;
        if rows.is_empty() {
            break;
        }
        let mut batch = Vec::with_capacity(rows.len());
        for row in rows {
            let id = row.try_get::<i64, _>("id")?;
            let digest = match row.try_get::<Option<Vec<u8>>, _>("original_content_hash")? {
                Some(digest) if digest.len() == 32 => digest,
                _ => crate::ai::memory::original_content_hash(row.try_get("content")?),
            };
            let key = source_identity(
                row.try_get("character_id")?,
                id,
                row.try_get("created_at")?,
                &digest,
            );
            batch.push((id, key, digest));
            last = id;
        }
        let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "INSERT INTO temp.backup_source_keys (id,identity,digest) ",
        );
        query.push_values(batch, |mut values, (id, key, digest)| {
            values.push_bind(id).push_bind(key).push_bind(digest);
        });
        query.build().execute(&mut *db).await?;
    }
    Ok(())
}

/// Older installations may hold unmarked originals or a relocated copy.
/// An insertion log can supply the original text after a pre-upgrade edit.
async fn recover_unmarked(db: &mut SqliteConnection) -> Result<u64, KokoroError> {
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS import_db.backup_owner_time ON memories(character_id, created_at)",
    ).execute(&mut *db).await?;
    collect_keys(db,
        "SELECT m.id, m.character_id, m.created_at, m.original_content_hash,
                COALESCE((
                    SELECT CASE WHEN json_valid(op.after_json) THEN json_extract(op.after_json, '$.content') END
                    FROM memory_operations op
                    WHERE m.original_content_hash IS NULL AND op.character_id = m.character_id
                      AND op.memory_id = m.id AND op.created_at = m.created_at
                      AND op.operation_type = 'insert_active' AND op.actor = 'memory_pipeline'
                    ORDER BY op.id LIMIT 1
                ), m.content) AS content
         FROM main.memories m
         WHERE m.id > ? AND m.import_identity IS NULL AND EXISTS (
             SELECT 1 FROM import_db.memories incoming
             WHERE incoming.character_id = m.character_id AND incoming.created_at = m.created_at
         )
         ORDER BY m.id LIMIT 128",
    ).await?;

    // Exact keys also cover a copy exported from another machine back to its
    // original, lower row number. Legacy relocations only moved IDs upwards.
    let recovered = sqlx::query(
        "INSERT OR IGNORE INTO temp.backup_relocated_memories (old_id, new_id, reused, stale)
         SELECT incoming.id, previous.id, 1,
                previous.content IS NOT incoming.content OR previous.status IS NOT incoming.status
         FROM temp.backup_source_keys k
         JOIN main.memories previous ON previous.id = k.id
         JOIN import_db.memories incoming
           ON previous.character_id = incoming.character_id AND previous.created_at = incoming.created_at
          AND (k.identity = incoming.import_identity
               OR (previous.id >= incoming.id AND k.digest = incoming.original_content_hash))
         ORDER BY k.identity = incoming.import_identity DESC, previous.id = incoming.id DESC, incoming.id, previous.id",
    ).execute(&mut *db).await?.rows_affected();

    if recovered > 0 {
        sqlx::query(
            "UPDATE main.memories AS previous
             SET import_identity = incoming.import_identity, original_content_hash = incoming.original_content_hash
             FROM temp.backup_relocated_memories matched
             JOIN import_db.memories incoming ON matched.old_id = incoming.id
             WHERE previous.id = matched.new_id AND previous.import_identity IS NULL",
        ).execute(&mut *db).await?;
    }
    Ok(recovered)
}

/// Preserve the source distinction before character routing changes the owner.
pub(super) async fn remember_merge_sources(
    db: &mut SqliteConnection,
    merges: &[CharacterMerge],
) -> Result<(), KokoroError> {
    sqlx::query("CREATE TEMP TABLE backup_merged_memories (id INTEGER PRIMARY KEY)")
        .execute(&mut *db)
        .await?;
    if !merges.is_empty() {
        let ids: Vec<_> = merges
            .iter()
            .map(|merge| merge.imported_id.trim())
            .collect();
        sqlx::query(
            "INSERT INTO temp.backup_merged_memories SELECT id FROM import_db.memories
             WHERE character_id IN (SELECT value FROM json_each(?))",
        )
        .bind(serde_json::to_string(&ids)?)
        .execute(&mut *db)
        .await?;
    }
    Ok(())
}

pub(super) async fn relocate_foreign_ids(db: &mut SqliteConnection) -> Result<u64, KokoroError> {
    sqlx::query(
        "CREATE TEMP TABLE backup_relocated_memories (
            old_id INTEGER PRIMARY KEY, new_id INTEGER NOT NULL UNIQUE, reused INTEGER NOT NULL,
            stale INTEGER NOT NULL DEFAULT 0
         )",
    )
    .execute(&mut *db)
    .await?;

    // Claim known origins first, including a merged row that kept its old ID.
    // The target owner is part of the lookup: an explicit import into another
    // character remains an independent copy.
    let known = sqlx::query(
        "INSERT OR IGNORE INTO temp.backup_relocated_memories (old_id, new_id, reused, stale)
         SELECT incoming.id, previous.id, 1,
                previous.content IS NOT incoming.content OR previous.status IS NOT incoming.status
         FROM import_db.memories incoming
         JOIN main.memories previous
           ON previous.character_id = incoming.character_id
          AND previous.import_identity = incoming.import_identity
          AND previous.created_at = incoming.created_at
         ORDER BY incoming.id, previous.id",
    )
    .execute(&mut *db)
    .await?
    .rows_affected();

    let reused = known + recover_unmarked(db).await?;

    // Allocate above both ranges. Same-owner edits keep their original ID
    // unless that ID was already claimed by a different, relocated memory.
    let moved = sqlx::query(
        "WITH high_water(id) AS (
            SELECT MAX(COALESCE((SELECT MAX(id) FROM main.memories), 0),
                       COALESCE((SELECT MAX(id) FROM import_db.memories), 0),
                       COALESCE((SELECT seq FROM main.sqlite_sequence WHERE name='memories'), 0))
         )
         INSERT INTO temp.backup_relocated_memories (old_id, new_id, reused)
         SELECT incoming.id, high_water.id + ROW_NUMBER() OVER (ORDER BY incoming.id), 0
         FROM import_db.memories incoming
         JOIN main.memories occupied ON occupied.id = incoming.id
         CROSS JOIN high_water
         WHERE incoming.id NOT IN (SELECT old_id FROM temp.backup_relocated_memories)
           AND (occupied.character_id <> incoming.character_id
                OR (incoming.id IN (SELECT id FROM temp.backup_merged_memories)
                    AND (occupied.content IS NOT incoming.content OR occupied.created_at <> incoming.created_at))
                OR occupied.id IN (SELECT new_id FROM temp.backup_relocated_memories))",
    )
    .execute(&mut *db)
    .await?
    .rows_affected();
    if moved == 0 && reused == 0 {
        return Ok(0);
    }

    // Only the staged copy changes. Removing already-restored rows first
    // avoids a primary-key collision when both ends of a mapping are present.
    if reused > 0 {
        sqlx::query(
            "DELETE FROM import_db.memories
             WHERE id IN (SELECT old_id FROM temp.backup_relocated_memories WHERE reused = 1)",
        )
        .execute(&mut *db)
        .await?;
    }

    let highest: i64 = sqlx::query_scalar("SELECT MAX(new_id) FROM temp.backup_relocated_memories")
        .fetch_one(&mut *db)
        .await?;
    crate::ipc::wire::validate_json(&serde_json::json!(highest))
        .map_err(|message| KokoroError::Validation(message.into()))?;

    for (table, column) in [
        ("memories", "id"),
        ("memory_candidates", "applied_memory_id"),
        ("memory_evidence", "memory_id"),
        ("memory_operations", "memory_id"),
        ("memory_dream_proposals", "target_memory_id"),
    ] {
        if import_table_exists(db, table).await? {
            sqlx::query(&format!(
                "UPDATE import_db.{table} AS source SET {column} = moved.new_id
                 FROM temp.backup_relocated_memories moved WHERE source.{column} = moved.old_id"
            ))
            .execute(&mut *db)
            .await?;
        }
    }

    remap_links(db, "memories", "supersedes").await?;
    remap_links(db, "memories", "consolidated_from").await?;
    if import_table_exists(db, "memory_dream_proposals").await? {
        remap_links(db, "memory_dream_proposals", "source_memory_ids").await?;
        // Revision snapshots are JSON objects keyed by memory ID. Leave the
        // recorded content hashes and timestamps intact for approval checks.
        sqlx::query(
            "UPDATE import_db.memory_dream_proposals AS p
             SET source_memory_versions = (
                 SELECT json_group_object(COALESCE(m.new_id, v.key), json_extract(p.source_memory_versions, '$.' || json_quote(v.key)))
                 FROM json_each(p.source_memory_versions) v
                 LEFT JOIN temp.backup_relocated_memories m ON m.old_id = v.key
             )
             WHERE CASE WHEN json_valid(p.source_memory_versions) THEN
                 json_type(p.source_memory_versions) = 'object' AND EXISTS (
                     SELECT 1 FROM json_each(p.source_memory_versions) v
                     JOIN temp.backup_relocated_memories m ON m.old_id = v.key
                 ) ELSE 0 END"
        ).execute(&mut *db).await?;
    }
    Ok(moved)
}

async fn remap_links(
    db: &mut SqliteConnection,
    table: &str,
    column: &str,
) -> Result<(), KokoroError> {
    sqlx::query(&format!(
        "UPDATE import_db.{table} AS source SET {column} = (
            SELECT json_group_array(COALESCE(m.new_id, link.value) ORDER BY link.key)
            FROM json_each(source.{column}) link
            LEFT JOIN temp.backup_relocated_memories m ON m.old_id = link.value
         )
         WHERE CASE WHEN json_valid(source.{column}) THEN
             json_type(source.{column}) = 'array' AND EXISTS (
                 SELECT 1 FROM json_each(source.{column}) link
                 JOIN temp.backup_relocated_memories m ON m.old_id = link.value
             ) ELSE 0 END"
    ))
    .execute(&mut *db)
    .await?;
    Ok(())
}
