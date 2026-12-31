//! Apply a staged SQLite database to the live schema on a single connection.
//! The caller publishes the file and bot changes as soon as this commit returns.

use super::{
    apply_character_rows, apply_import_character_merges, import_table_exists,
    insert_skip_conversation_messages, insert_skip_memory_relations,
    prepare_skip_conversation_scope, purge_orphaned_memories, remove_imported_character,
    resolve_skip_memory_conflicts, restore_committed_runtime, restore_conversation_summaries,
    restore_memory_aux_tables_overwrite, restore_optional_backup_tables, table_columns,
    validate_character_selection, ConflictStrategy, ImportOptions, ImportResult,
    PreparedCharacterRow, MEMORY_INSERT_SKIP_SQL,
};
use crate::error::KokoroError;
use sqlx::{pool::PoolConnection, Acquire, Row, Sqlite, SqliteConnection, SqlitePool, Transaction};
use std::{collections::HashSet, path::Path};

pub(super) async fn restore_database(
    import_pool: &SqlitePool,
    tmp_db: &Path,
    options: &ImportOptions,
    import_has_characters: bool,
    mut prepared_characters: Vec<PreparedCharacterRow>,
    result: &mut ImportResult,
) -> Result<PoolConnection<Sqlite>, KokoroError> {
    let mut conn = import_pool
        .acquire()
        .await
        .map_err(|e| KokoroError::Database(format!("Failed to acquire DB connection: {}", e)))?;
    // ATTACH and the skip-mode temp tables belong to this connection. A failed
    // validation, transaction or cancelled future must not leak them to the pool.
    conn.close_on_drop();
    let attach_path = tmp_db.to_string_lossy().replace('\\', "/");
    tracing::info!(target: "backup", "[Backup] Attaching import DB from: {}", attach_path);
    // 使用参数绑定防止 SQL 注入
    sqlx::query("ATTACH DATABASE ? AS import_db")
        .bind(&attach_path)
        .execute(&mut *conn)
        .await
        .map_err(|e| KokoroError::Database(format!("ATTACH failed: {}", e)))?;

    // The archive must actually contain a Kokoro database before any live row
    // is touched; an unrelated SQLite file would otherwise fail deep inside
    // the column normalization below.
    if !import_table_exists(&mut conn, "memories").await? {
        return Err(KokoroError::Validation(
            "backup database does not contain a memories table".to_string(),
        ));
    }

    // 验证 ATTACH 成功，能读到数据
    let import_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM import_db.memories")
        .fetch_one(&mut *conn)
        .await
        .map_err(|e| KokoroError::Database(format!("Failed to count import_db.memories: {}", e)))?;
    tracing::info!(target: "backup", "[Backup] import_db.memories count: {}", import_count);
    result
        .debug_log
        .push(format!("import_db.memories count: {}", import_count));
    normalize_memory_schema(&mut conn).await?;
    // 打印备份里实际的 character_id 分布
    let char_ids: Vec<String> =
        sqlx::query_scalar("SELECT DISTINCT character_id FROM import_db.memories")
            .fetch_all(&mut *conn)
            .await
            .unwrap_or_default();
    tracing::info!(target: "backup", "[Backup] import_db.memories character_ids: {:?}", char_ids);
    result
        .debug_log
        .push(format!("import_db character_ids: {:?}", char_ids));
    result.debug_log.push(format!(
        "character merges: {:?}",
        options
            .character_merges
            .iter()
            .map(|merge| format!("{}->{}", merge.imported_id, merge.target_id))
            .collect::<Vec<_>>()
    ));

    // Validate the character selection before opening the transaction so an
    // invalid choice fails without touching the live database.
    validate_character_selection(
        &mut conn,
        import_has_characters,
        &options.character_merges,
        &options.ignored_characters,
    )
    .await?;

    // Every live-table mutation below shares this connection transaction. DDL for
    // the FTS triggers is transactional in SQLite, so any error restores both data
    // and trigger state before the connection is released.
    let mut transaction = conn.begin().await?;
    recover_imported_work(&mut transaction).await?;
    prepare_character_routes(&mut transaction, options, &mut prepared_characters, result).await?;
    let overwrite = options.conflict_strategy == ConflictStrategy::Overwrite;
    match options.conflict_strategy {
        ConflictStrategy::Overwrite => overwrite_history(&mut transaction, result).await?,
        ConflictStrategy::Skip => merge_history(&mut transaction, result).await?,
    }

    restore_optional_backup_tables(&mut transaction, overwrite).await?;
    restore_conversation_summaries(&mut transaction, overwrite).await?;
    result.imported_characters = apply_character_rows(
        &mut transaction,
        prepared_characters,
        options.conflict_strategy.as_str(),
    )
    .await?;
    restore_committed_runtime(&mut transaction, options).await?;

    // Characters are restored above, so this is the first point where an
    // imported memory can be attributed to an owner. Anything still without
    // one is unreachable and is removed quietly.
    let purged_memories = purge_orphaned_memories(&mut transaction).await?;
    if purged_memories > 0 {
        tracing::info!(
            target: "backup",
            "[Backup] Purged {} memory row(s) without a local character owner",
            purged_memories
        );
        result
            .debug_log
            .push(format!("purged orphaned memories: {purged_memories}"));
    }
    transaction.commit().await?;
    Ok(conn)
}

// A database snapshot may have been made while its source process was
// summarizing or dreaming. Those workers do not migrate with the database.
// Normalize only the source rows, before Overwrite or Skip copies them.
async fn recover_imported_work(connection: &mut SqliteConnection) -> Result<(), KokoroError> {
    use crate::ai::memory::MemoryManager;
    if import_table_exists(connection, "conversation_summaries").await? {
        MemoryManager::recover_imported_summary_tasks(connection).await?;
    }
    if import_table_exists(connection, "memory_dream_jobs").await? {
        MemoryManager::recover_imported_dream_jobs(connection).await?;
    }
    Ok(())
}

async fn normalize_memory_schema(conn: &mut SqliteConnection) -> Result<(), KokoroError> {
    let import_memory_columns = table_columns(conn, Some("import_db"), "memories").await?;
    let memory_column_defaults = [
        ("updated_at", "INTEGER NOT NULL DEFAULT 0"),
        ("character_id", "TEXT NOT NULL DEFAULT 'default'"),
        ("tier", "TEXT NOT NULL DEFAULT 'ephemeral'"),
        ("consolidated_from", "TEXT"),
        ("memory_type", "TEXT NOT NULL DEFAULT 'legacy_fact'"),
        ("entity_key", "TEXT"),
        ("status", "TEXT NOT NULL DEFAULT 'active'"),
        ("confidence", "REAL NOT NULL DEFAULT 0.6"),
        ("first_seen_at", "INTEGER NOT NULL DEFAULT 0"),
        ("last_seen_at", "INTEGER NOT NULL DEFAULT 0"),
        ("evidence_count", "INTEGER NOT NULL DEFAULT 1"),
        ("source_kind", "TEXT NOT NULL DEFAULT 'legacy'"),
        ("source_refs", "TEXT NOT NULL DEFAULT '[]'"),
        ("supersedes", "TEXT"),
        ("canonical_hash", "TEXT"),
        ("last_dreamed_at", "INTEGER"),
        ("import_identity", "BLOB"),
        ("original_content_hash", "BLOB"),
    ];
    for (column, definition) in memory_column_defaults {
        if !import_memory_columns.contains(column) {
            let sql = format!("ALTER TABLE import_db.memories ADD COLUMN {column} {definition}");
            sqlx::query(&sql).execute(&mut *conn).await.map_err(|e| {
                KokoroError::Database(format!(
                    "Failed to normalize import memory column {column}: {e}"
                ))
            })?;
        }
    }
    sqlx::query(
            "UPDATE import_db.memories \
             SET first_seen_at = CASE WHEN first_seen_at = 0 THEN created_at ELSE first_seen_at END, \
                 last_seen_at = CASE \
                    WHEN last_seen_at = 0 AND updated_at > created_at THEN updated_at \
                    WHEN last_seen_at = 0 THEN created_at \
                    ELSE last_seen_at \
                 END, \
                 canonical_hash = CASE \
                    WHEN canonical_hash IS NULL OR canonical_hash = '' THEN lower(trim(content)) \
                    ELSE canonical_hash \
                 END",
        )
        .execute(&mut *conn)
        .await?;
    sqlx::query(
            "UPDATE import_db.memories \
             SET memory_type = CASE \
                    WHEN substr(content, 1, 6) = '[type:' AND instr(content, ']') > 0 THEN \
                        CASE \
                            WHEN instr(content, '|') > 0 AND instr(content, '|') < instr(content, ']') THEN substr(content, 7, instr(content, '|') - 7) \
                            ELSE substr(content, 7, instr(content, ']') - 7) \
                        END \
                    ELSE memory_type \
                 END, \
                 entity_key = CASE \
                    WHEN instr(content, '|key:') > 0 AND instr(content, ']') > instr(content, '|key:') THEN \
                        substr(content, instr(content, '|key:') + 5, instr(content, ']') - (instr(content, '|key:') + 5)) \
                    ELSE entity_key \
                 END \
             WHERE substr(content, 1, 6) = '[type:'",
        )
        .execute(&mut *conn)
        .await?;

    // Normalize the additive proposal revision column before copying any
    // dream tables. Older backups do not have it; such proposals retain
    // the empty default and are rejected safely by the approval path.
    let import_proposal_exists: Option<String> = sqlx::query_scalar(
            "SELECT name FROM import_db.sqlite_master WHERE type = 'table' AND name = 'memory_dream_proposals'",
        )
        .fetch_optional(&mut *conn)
        .await?;
    if import_proposal_exists.is_some() {
        let proposal_columns =
            table_columns(conn, Some("import_db"), "memory_dream_proposals").await?;
        if !proposal_columns.contains("source_memory_versions") {
            sqlx::query(
                "ALTER TABLE import_db.memory_dream_proposals \
                     ADD COLUMN source_memory_versions TEXT NOT NULL DEFAULT '[]'",
            )
            .execute(&mut *conn)
            .await
            .map_err(|error| {
                KokoroError::Database(format!(
                    "Failed to normalize import proposal revision column: {error}"
                ))
            })?;
        }
    }
    Ok(())
}

async fn prepare_character_routes(
    transaction: &mut Transaction<'_, Sqlite>,
    options: &ImportOptions,
    prepared_characters: &mut Vec<PreparedCharacterRow>,
    result: &mut ImportResult,
) -> Result<(), KokoroError> {
    // Ignored characters contribute nothing: their rows leave the backup
    // database before any copy statement runs, and their instance is not
    // imported either. Dropping first also keeps the routing step below from
    // ever moving rows out of a character the user chose to leave out.
    let ignored_ids: HashSet<&str> = options
        .ignored_characters
        .iter()
        .map(|id| id.trim())
        .collect();
    for ignored_id in &ignored_ids {
        let dropped = remove_imported_character(transaction, ignored_id).await?;
        tracing::info!(
            target: "backup",
            "[Backup] Ignored character '{ignored_id}' ({dropped} row(s) dropped)"
        );
        result
            .debug_log
            .push(format!("ignored {ignored_id}: {dropped} row(s) dropped"));
    }
    result.ignored_characters = prepared_characters
        .iter()
        .filter(|row| ignored_ids.contains(row.id.as_str()))
        .count() as i64;
    prepared_characters.retain(|row| !ignored_ids.contains(row.id.as_str()));

    // Identity uses the source character and row number, before either is remapped.
    super::memory_ids::identify_sources(transaction).await?;
    if options.conflict_strategy == ConflictStrategy::Skip {
        super::memory_ids::remember_merge_sources(transaction, &options.character_merges).await?;
    }

    // Merging rewrites the remaining imported rows before they are copied, so
    // memories and conversations land on the local character the user picked.
    for (table, count) in
        apply_import_character_merges(transaction, &options.character_merges).await?
    {
        tracing::info!(target: "backup", "[Backup] Merged {count} row(s) of {table}");
        result
            .debug_log
            .push(format!("merged {table} rows: {count}"));
    }

    // A merged character keeps its local instance row; only the others are
    // inserted as new characters.
    let merged_ids: HashSet<&str> = options
        .character_merges
        .iter()
        .map(|merge| merge.imported_id.trim())
        .collect();
    result.merged_characters = prepared_characters
        .iter()
        .filter(|row| merged_ids.contains(row.id.as_str()))
        .count() as i64;
    prepared_characters.retain(|row| !merged_ids.contains(row.id.as_str()));
    Ok(())
}

async fn restore_conversations(
    transaction: &mut Transaction<'_, Sqlite>,
    strategy: ConflictStrategy,
    result: &mut ImportResult,
) -> Result<(), KokoroError> {
    if !import_table_exists(transaction, "conversations").await? {
        return Ok(());
    }
    let columns: Vec<String> = sqlx::query("PRAGMA import_db.table_info(conversations)")
        .fetch_all(&mut **transaction)
        .await?
        .into_iter()
        .map(|row| row.get("name"))
        .collect();
    result
        .debug_log
        .push(format!("import conversations columns: {columns:?}"));

    // Either field can be absent in older archives.
    let topic = if columns.iter().any(|c| c == "topic") {
        "topic"
    } else {
        "''"
    };
    let pinned_state = if columns.iter().any(|c| c == "pinned_state") {
        "pinned_state"
    } else {
        "'{}'"
    };
    let insert = match strategy {
        ConflictStrategy::Overwrite => "INSERT",
        ConflictStrategy::Skip => "INSERT OR IGNORE",
    };
    let sql = format!(
        "{insert} INTO conversations (id, character_id, title, topic, pinned_state, created_at, updated_at)
         SELECT id, character_id, title, {topic}, {pinned_state}, created_at, updated_at FROM import_db.conversations"
    );
    result.imported_conversations = sqlx::query(&sql)
        .execute(&mut **transaction)
        .await
        .map_err(|error| KokoroError::Database(format!("{insert} conversations failed: {error}")))?
        .rows_affected() as i64;
    Ok(())
}

async fn overwrite_history(
    transaction: &mut Transaction<'_, Sqlite>,
    result: &mut ImportResult,
) -> Result<(), KokoroError> {
    let memory_insert_sql = "INSERT INTO memories \
             (id, content, embedding, created_at, updated_at, importance, character_id, tier, consolidated_from, \
              memory_type, entity_key, status, confidence, first_seen_at, last_seen_at, evidence_count, \
              source_kind, source_refs, supersedes, canonical_hash, last_dreamed_at, import_identity, original_content_hash) \
             SELECT id, content, embedding, created_at, updated_at, importance, character_id, tier, consolidated_from, \
                    memory_type, entity_key, status, confidence, first_seen_at, last_seen_at, evidence_count, \
                    source_kind, source_refs, supersedes, canonical_hash, last_dreamed_at, import_identity, original_content_hash FROM import_db.memories";
    // 先删除 FTS 触发器，避免批量操作时触发器访问损坏的 FTS 索引
    sqlx::query("DROP TRIGGER IF EXISTS memories_ai")
        .execute(&mut **transaction)
        .await?;
    sqlx::query("DROP TRIGGER IF EXISTS memories_ad")
        .execute(&mut **transaction)
        .await?;
    sqlx::query("DROP TRIGGER IF EXISTS memories_au")
        .execute(&mut **transaction)
        .await?;

    sqlx::query("DELETE FROM conversation_messages")
        .execute(&mut **transaction)
        .await
        .map_err(|e| {
            KokoroError::Database(format!("DELETE conversation_messages failed: {}", e))
        })?;
    sqlx::query("DELETE FROM conversations")
        .execute(&mut **transaction)
        .await
        .map_err(|e| KokoroError::Database(format!("DELETE conversations failed: {}", e)))?;
    sqlx::query("DELETE FROM memories")
        .execute(&mut **transaction)
        .await
        .map_err(|e| KokoroError::Database(format!("DELETE memories failed: {}", e)))?;

    let r = sqlx::query(memory_insert_sql)
        .execute(&mut **transaction)
        .await
        .map_err(|e| KokoroError::Database(format!("INSERT memories failed: {}", e)))?;
    result.imported_memories = r.rows_affected() as i64;
    tracing::info!(target: "backup", "[Backup] Inserted {} memories", result.imported_memories);
    result
        .debug_log
        .push(format!("inserted memories: {}", result.imported_memories));

    restore_memory_aux_tables_overwrite(transaction, &mut result.debug_log).await?;

    restore_conversations(transaction, ConflictStrategy::Overwrite, result).await?;
    result.debug_log.push(format!(
        "inserted conversations: {}",
        result.imported_conversations
    ));

    let import_has_messages = import_table_exists(transaction, "conversation_messages").await?;
    if import_has_messages {
        sqlx::query(
                    "INSERT INTO conversation_messages (id, conversation_id, role, content, metadata, created_at)
                     SELECT id, conversation_id, role, content, metadata, created_at FROM import_db.conversation_messages",
                )
                    .execute(&mut **transaction)
                .await
                .map_err(|e| {
                    KokoroError::Database(format!("INSERT conversation_messages failed: {}", e))
                })?;
    }

    // 重建 FTS 索引并恢复触发器
    sqlx::query("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')")
        .execute(&mut **transaction)
        .await?;
    sqlx::query("CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content); END").execute(&mut **transaction).await?;
    sqlx::query("CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', old.id, old.content); END").execute(&mut **transaction).await?;
    sqlx::query("CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', old.id, old.content); INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content); END").execute(&mut **transaction).await?;
    Ok(())
}

async fn merge_history(
    transaction: &mut Transaction<'_, Sqlite>,
    result: &mut ImportResult,
) -> Result<(), KokoroError> {
    // Skip preserves local integer IDs and local conversations. Relations
    // that would follow a skipped ID into a *different* local row are
    // dropped instead of being attached; messages are only copied for
    // conversations that are new locally and are re-numbered above every
    // local message id so they cannot collide either.
    // Repair the local index before binding previously unmarked memories.
    sqlx::query("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')")
        .execute(&mut **transaction)
        .await?;
    let relocated = super::memory_ids::relocate_foreign_ids(transaction).await?;
    let memory_conflicts = resolve_skip_memory_conflicts(transaction).await?;
    // A reused local edit keeps its history; stale imported proposals and
    // supersession decisions cannot be applied to the corrected content.
    sqlx::query(
        "INSERT OR IGNORE INTO temp.backup_skip_memory_ids
         SELECT new_id FROM temp.backup_relocated_memories WHERE stale = 1",
    )
    .execute(&mut **transaction)
    .await?;
    let new_conversations = prepare_skip_conversation_scope(transaction).await?;
    result.debug_log.push(format!(
                "skip scope: {relocated} relocated memory id(s), {} conflicting memory id(s), {} dropped relation row(s), {} new conversation(s)",
                memory_conflicts.conflicting_ids,
                memory_conflicts.dropped_relations,
                new_conversations
            ));

    let r = sqlx::query(MEMORY_INSERT_SKIP_SQL)
        .execute(&mut **transaction)
        .await
        .map_err(|e| KokoroError::Database(format!("INSERT OR IGNORE memories failed: {}", e)))?;
    result.imported_memories = r.rows_affected() as i64;
    // After the insert, every accepted or previously existing ID already
    // exists locally. Only missing IDs were rejected by a schema constraint.
    result.skipped_memories = sqlx::query_scalar(
        "SELECT COUNT(*) FROM import_db.memories imported \
         WHERE NOT EXISTS (SELECT 1 FROM memories local WHERE local.id = imported.id)",
    )
    .fetch_one(&mut **transaction)
    .await?;
    if result.skipped_memories > 0 {
        tracing::warn!(
            target: "backup",
            "[Backup] Skip import dropped {} memory row(s) that violate the local schema",
            result.skipped_memories
        );
        result.debug_log.push(format!(
            "dropped memories that violate the local schema: {}",
            result.skipped_memories
        ));
    }
    tracing::info!(
        target: "backup",
        "[Backup] Inserted {} memories (skip mode)",
        result.imported_memories
    );
    result.debug_log.push(format!(
        "inserted memories (skip): {}",
        result.imported_memories
    ));

    insert_skip_memory_relations(transaction).await?;

    restore_conversations(transaction, ConflictStrategy::Skip, result).await?;
    result.debug_log.push(format!(
        "inserted conversations (skip): {}",
        result.imported_conversations
    ));

    let restored_messages = insert_skip_conversation_messages(transaction).await?;
    result.debug_log.push(format!(
        "inserted conversation messages (skip): {restored_messages}"
    ));

    sqlx::query("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')")
        .execute(&mut **transaction)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn imported_unfinished_work_is_recovered_without_touching_local_work() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        let mut conn = pool.acquire().await.unwrap();
        sqlx::query("ATTACH DATABASE ':memory:' AS import_db")
            .execute(&mut *conn).await.unwrap();
        sqlx::query("CREATE TABLE import_db.conversation_summaries AS SELECT * FROM main.conversation_summaries")
            .execute(&mut *conn).await.unwrap();
        sqlx::query("CREATE TABLE import_db.memory_dream_jobs AS SELECT * FROM main.memory_dream_jobs")
            .execute(&mut *conn).await.unwrap();
        sqlx::query("INSERT INTO conversations (id, character_id, created_at, updated_at) VALUES ('local','alice','now','now')")
            .execute(&mut *conn).await.unwrap();
        sqlx::query("INSERT INTO main.conversation_summaries (conversation_id,character_id,version,start_message_id,end_message_id,status,created_at,updated_at)
                     VALUES ('local','alice',1,1,12,'running',1,1)")
            .execute(&mut *conn).await.unwrap();
        sqlx::query("INSERT INTO main.memory_dream_jobs (character_id,phase,status,trigger,started_at)
                     VALUES ('alice','full','running','manual',1)")
            .execute(&mut *conn).await.unwrap();
        sqlx::query("INSERT INTO import_db.conversation_summaries (id,conversation_id,character_id,version,start_message_id,end_message_id,status,failure_count,created_at,updated_at)
                     VALUES (1,'a','bob',1,1,12,'running',0,1,1),
                            (2,'b','bob',1,1,12,'pending',2,1,1),
                            (3,'c','bob',1,1,12,'ready',0,1,1)")
            .execute(&mut *conn).await.unwrap();
        sqlx::query("INSERT INTO import_db.memory_dream_jobs (id,character_id,phase,status,trigger,started_at)
                     VALUES (1,'bob','full','running','manual',1),
                            (2,'bob','full','ready','manual',1)")
            .execute(&mut *conn).await.unwrap();

        recover_imported_work(&mut conn).await.unwrap();
        recover_imported_work(&mut conn).await.unwrap();
        let summaries = sqlx::query_as::<_, (String, i64)>(
            "SELECT status, failure_count FROM import_db.conversation_summaries ORDER BY id",
        ).fetch_all(&mut *conn).await.unwrap();
        assert_eq!(summaries, vec![("failed".to_string(),1),("circuit_open".to_string(),3),("ready".to_string(),0)]);
        let jobs = sqlx::query_scalar::<_, String>("SELECT status FROM import_db.memory_dream_jobs ORDER BY id")
            .fetch_all(&mut *conn).await.unwrap();
        assert_eq!(jobs, vec!["interrupted", "ready"]);
        let local_summary = sqlx::query_scalar::<_, String>("SELECT status FROM main.conversation_summaries")
            .fetch_one(&mut *conn).await.unwrap();
        let local_job = sqlx::query_scalar::<_, String>("SELECT status FROM main.memory_dream_jobs")
            .fetch_one(&mut *conn).await.unwrap();
        assert_eq!(local_summary, "running");
        assert_eq!(local_job, "running");
    }
}
