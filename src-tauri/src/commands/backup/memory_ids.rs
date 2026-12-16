//! Relocate colliding memory IDs on the disposable database before a skip import.
//! The caller already applied character routing. A local edit for the same
//! character wins, but an unrelated character's integer ID is not a duplicate.

use super::{import_table_exists, CharacterMerge};
use crate::error::KokoroError;
use sqlx::SqliteConnection;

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
            old_id INTEGER PRIMARY KEY, new_id INTEGER NOT NULL UNIQUE, reused INTEGER NOT NULL
         )",
    )
    .execute(&mut *db)
    .await?;

    // A previous import may have moved #1 to #2. In a newer backup #2
    // can itself be a new memory. Reserve exact matches before allocating IDs.
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS import_db.backup_owner_time ON memories(character_id, created_at)",
    )
    .execute(&mut *db)
    .await?;
    let reused = sqlx::query(
        "INSERT OR IGNORE INTO temp.backup_relocated_memories (old_id, new_id, reused)
         SELECT incoming.id, previous.id, 1
         FROM main.memories previous
         JOIN import_db.memories incoming
           ON previous.character_id = incoming.character_id
          AND previous.created_at = incoming.created_at
          AND previous.content = incoming.content
          AND previous.id > incoming.id
         WHERE NOT EXISTS (
             SELECT 1 FROM main.memories original WHERE original.id = incoming.id
               AND original.character_id = incoming.character_id
               AND original.content = incoming.content
         ) AND NOT EXISTS (
             SELECT 1 FROM import_db.memories same WHERE same.id = previous.id
               AND same.character_id = previous.character_id AND same.content = previous.content
               AND same.created_at = previous.created_at
         )
         ORDER BY incoming.id, previous.id",
    )
    .execute(&mut *db)
    .await?
    .rows_affected();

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
