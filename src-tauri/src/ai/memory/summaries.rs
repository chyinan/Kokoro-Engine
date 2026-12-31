//! Session summaries and conversation summary scheduling.

use super::{
    memory_scope_guard, now_ts, review_memory_text, ConversationSummaryRecord,
    ConversationSummaryStatus, ConversationSummaryTask, MemoryManager,
};
use crate::chat::ownership::MemoryWriteScope;
use anyhow::Result;
use sqlx::Row;

const CONVERSATION_SUMMARY_MIN_MESSAGES: usize = 8;
const CONVERSATION_SUMMARY_MAX_MESSAGES: usize = 12;
const CONVERSATION_SUMMARY_FAILURE_THRESHOLD: i64 = 3;
const CONVERSATION_SUMMARY_COOLDOWN_SECS: i64 = 15 * 60;

fn interrupted_summary_sql(table: &str) -> String {
    format!(
        "UPDATE {table}
         SET status = CASE
                WHEN failure_count + 1 >= ? THEN 'circuit_open'
                ELSE 'failed'
             END,
             failure_count = failure_count + 1,
             updated_at = ?
         WHERE status IN ('pending', 'running')"
    )
}

impl MemoryManager {
    /// Recover summary work left behind by a previous process. A pending or
    /// running task cannot still be owned once the application has restarted.
    pub async fn mark_interrupted_conversation_summary_tasks(&self) -> Result<u64> {
        let now = now_ts();
        let sql = interrupted_summary_sql("main.conversation_summaries");
        let result = sqlx::query(&sql)
        .bind(CONVERSATION_SUMMARY_FAILURE_THRESHOLD)
        .bind(now)
        .execute(&self.db)
        .await?;
        Ok(result.rows_affected())
    }

    /// The source database is a disposable copy. Its active summary rows
    /// have no worker in this process, regardless of the restore strategy.
    pub(crate) async fn recover_imported_summary_tasks(
        connection: &mut sqlx::SqliteConnection,
    ) -> Result<u64, sqlx::Error> {
        let sql = interrupted_summary_sql("import_db.conversation_summaries");
        let result = sqlx::query(&sql)
            .bind(CONVERSATION_SUMMARY_FAILURE_THRESHOLD)
            .bind(now_ts())
            .execute(connection)
            .await?;
        Ok(result.rows_affected())
    }

    /// Save a session summary for a character.
    pub async fn save_session_summary(&self, character_id: &str, summary: &str) -> Result<()> {
        self.save_session_summary_with_scope(character_id, summary, None)
            .await
    }

    pub(crate) async fn save_session_summary_with_scope(
        &self,
        character_id: &str,
        summary: &str,
        scope: Option<&MemoryWriteScope>,
    ) -> Result<()> {
        review_memory_text(summary, scope).await?;
        let _commit = memory_scope_guard(scope).await?;
        sqlx::query(
            "INSERT INTO session_summaries (character_id, summary, created_at) VALUES (?, ?, ?)",
        )
        .bind(character_id)
        .bind(summary)
        .bind(chrono::Utc::now().timestamp())
        .execute(&self.db)
        .await?;
        Ok(())
    }

    /// Get the most recent N session summaries for a character.
    pub async fn get_recent_summaries(
        &self,
        character_id: &str,
        limit: usize,
    ) -> Result<Vec<String>> {
        let rows = sqlx::query(
            "SELECT summary FROM session_summaries WHERE character_id = ? ORDER BY created_at DESC LIMIT ?",
        )
        .bind(character_id)
        .bind(limit as i64)
        .fetch_all(&self.db)
        .await?;

        Ok(rows
            .iter()
            .map(|r| r.get::<String, _>("summary"))
            .filter(|text| !crate::moderation::is_blocked(text))
            .collect())
    }

    pub async fn get_latest_conversation_summary(
        &self,
        conversation_id: &str,
    ) -> Result<Option<ConversationSummaryRecord>> {
        self.get_latest_conversation_summary_through(conversation_id, None)
            .await
    }

    pub(crate) async fn get_latest_conversation_summary_through(
        &self,
        conversation_id: &str,
        through_message_id: Option<i64>,
    ) -> Result<Option<ConversationSummaryRecord>> {
        let row = sqlx::query(
            "SELECT conversation_id, version, start_message_id, end_message_id, summary, status, failure_count, updated_at
             FROM conversation_summaries
             WHERE conversation_id = ? AND status = 'ready'
               AND end_message_id <= ?
             ORDER BY version DESC
             LIMIT 1",
        )
        .bind(conversation_id)
        .bind(through_message_id.unwrap_or(i64::MAX))
        .fetch_optional(&self.db)
        .await?;

        Ok(row
            .filter(|r| !crate::moderation::is_blocked(r.get::<&str, _>("summary")))
            .map(|r| ConversationSummaryRecord {
                conversation_id: r.get("conversation_id"),
                version: r.get("version"),
                start_message_id: r.get("start_message_id"),
                end_message_id: r.get("end_message_id"),
                summary: r.get("summary"),
                status: ConversationSummaryStatus::from_db(r.get::<String, _>("status").as_str()),
                failure_count: r.get("failure_count"),
                updated_at: r.get("updated_at"),
            }))
    }

    pub async fn get_conversation_summary_task(
        &self,
        conversation_id: &str,
        character_id: &str,
    ) -> Result<Option<ConversationSummaryTask>> {
        let now = chrono::Utc::now().timestamp();
        // Snapshot rows and register their summary task atomically. An edit or
        // branch replacement can then invalidate even a not-yet-started task.
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;

        if let Some(circuit_row) = sqlx::query(
            "SELECT updated_at, failure_count FROM conversation_summaries
             WHERE conversation_id = ? AND status = 'circuit_open'
             ORDER BY version DESC
             LIMIT 1",
        )
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?
        {
            let updated_at: i64 = circuit_row.get("updated_at");
            let failure_count: i64 = circuit_row.get("failure_count");
            if now - updated_at < CONVERSATION_SUMMARY_COOLDOWN_SECS {
                tx.commit().await?;
                return Ok(None);
            }

            sqlx::query(
                "UPDATE conversation_summaries
                 SET status = 'failed', updated_at = ?
                 WHERE conversation_id = ? AND status = 'circuit_open'",
            )
            .bind(now)
            .bind(conversation_id)
            .execute(&mut *tx)
            .await?;

            tracing::info!(
                target: "context",
                "[Context] Reopening conversation summary circuit for '{}' after cooldown (failure_count={})",
                conversation_id, failure_count
            );
        }

        if sqlx::query(
            "SELECT id FROM conversation_summaries
             WHERE conversation_id = ? AND status IN ('pending', 'running')
             LIMIT 1",
        )
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?
        .is_some()
        {
            tx.commit().await?;
            return Ok(None);
        }

        let inherited_failure_count: i64 = sqlx::query(
            "SELECT status, failure_count FROM conversation_summaries
             WHERE conversation_id = ? ORDER BY version DESC LIMIT 1",
        )
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?
        .filter(|row| {
            matches!(
                row.get::<String, _>("status").as_str(),
                "failed" | "circuit_open"
            )
        })
        .map(|row| row.get::<i64, _>("failure_count"))
        .unwrap_or(0);

        let latest_ready_end: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(end_message_id), 0)
             FROM conversation_summaries
             WHERE conversation_id = ? AND status = 'ready'",
        )
        .bind(conversation_id)
        .fetch_one(&mut *tx)
        .await?;

        let message_rows = sqlx::query(
            "SELECT id, role, content, metadata
             FROM conversation_messages
             WHERE conversation_id = ? AND id > ?
             ORDER BY id ASC",
        )
        .bind(conversation_id)
        .bind(latest_ready_end)
        .fetch_all(&mut *tx)
        .await?;

        let mut visible = Vec::with_capacity(CONVERSATION_SUMMARY_MAX_MESSAGES);
        for row in message_rows {
            let metadata_raw: Option<String> = row.get("metadata");
            let metadata_json = metadata_raw
                .as_deref()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok());
            if metadata_json
                .as_ref()
                .and_then(|metadata| metadata.get("streaming_draft"))
                .and_then(serde_json::Value::as_bool)
                == Some(true)
            {
                continue;
            }
            let technical_type = metadata_json
                .as_ref()
                .and_then(|meta| meta.get("type"))
                .and_then(|value| value.as_str());
            if matches!(
                technical_type,
                Some("assistant_tool_calls")
                    | Some("tool_result")
                    | Some("translation_instruction")
                    | Some("vision_observation")
                    | Some("invalid_failure_event")
            ) {
                continue;
            }
            let role: String = row.get("role");
            if role == "context" || crate::moderation::is_blocked(&role) {
                continue;
            }

            let content: String = row.get("content");
            if !crate::moderation::is_blocked(&content) {
                visible.push((row.get::<i64, _>("id"), role, content));
                if visible.len() == CONVERSATION_SUMMARY_MAX_MESSAGES {
                    break;
                }
            }
        }

        if visible.len() < CONVERSATION_SUMMARY_MIN_MESSAGES {
            tx.commit().await?;
            return Ok(None);
        }

        let start_message_id = visible.first().map(|(id, _, _)| *id).unwrap_or(0);
        let end_message_id = visible.last().map(|(id, _, _)| *id).unwrap_or(0);
        if start_message_id == 0 || end_message_id == 0 {
            tx.commit().await?;
            return Ok(None);
        }

        let version: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(version), 0) + 1 FROM conversation_summaries WHERE conversation_id = ?",
        )
        .bind(conversation_id)
        .fetch_one(&mut *tx)
        .await?;

        let record_id = sqlx::query(
            "INSERT INTO conversation_summaries
             (conversation_id, character_id, version, start_message_id, end_message_id, summary, status, failure_count, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, '', 'pending', ?, ?, ?)",
        )
        .bind(conversation_id)
        .bind(character_id)
        .bind(version)
        .bind(start_message_id)
        .bind(end_message_id)
        .bind(inherited_failure_count)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await?
        .last_insert_rowid();

        let transcript = visible
            .iter()
            .map(|(_, role, content)| format!("{}: {}", role, content))
            .collect::<Vec<_>>()
            .join("\n");

        tx.commit().await?;
        Ok(Some(ConversationSummaryTask {
            record_id,
            conversation_id: conversation_id.to_string(),
            character_id: character_id.to_string(),
            version,
            start_message_id,
            end_message_id,
            transcript,
        }))
    }

    pub async fn mark_conversation_summary_running(&self, record_id: i64) -> Result<bool> {
        let updated = sqlx::query(
            "UPDATE conversation_summaries
             SET status = 'running', updated_at = ?
             WHERE id = ? AND status = 'pending'",
        )
        .bind(chrono::Utc::now().timestamp())
        .bind(record_id)
        .execute(&self.db)
        .await?;
        Ok(updated.rows_affected() == 1)
    }

    pub async fn complete_conversation_summary(&self, record_id: i64, summary: &str) -> Result<()> {
        self.finish_conversation_summary(record_id, Ok(summary), None)
            .await
    }

    pub(crate) async fn finish_conversation_summary(
        &self,
        record_id: i64,
        result: Result<&str, String>,
        scope: Option<&MemoryWriteScope>,
    ) -> Result<()> {
        let review = match &result {
            Ok(summary) => review_memory_text(summary, scope).await,
            Err(_) => Ok(()),
        };
        let Ok(_commit) = memory_scope_guard(scope).await else {
            // Revocation during generation or review must not stall later retries.
            sqlx::query("DELETE FROM conversation_summaries WHERE id=? AND status='running'")
                .bind(record_id)
                .execute(&self.db)
                .await?;
            return Ok(());
        };
        let summary = match result {
            Err(error) => return self.fail_conversation_summary(record_id, &error).await,
            Ok(summary) => summary,
        };
        if let Err(error) = review {
            // A rejected generation must release the running slot for later retries.
            self.fail_conversation_summary(record_id, "summary rejected by content policy")
                .await?;
            return Err(error);
        }
        let now = chrono::Utc::now().timestamp();
        sqlx::query(
            "UPDATE conversation_summaries
             SET summary = ?, status = 'ready', failure_count = 0, updated_at = ?
             WHERE id = ? AND status IN ('pending', 'running')",
        )
        .bind(summary)
        .bind(now)
        .bind(record_id)
        .execute(&self.db)
        .await?;
        Ok(())
    }

    pub async fn fail_conversation_summary(&self, record_id: i64, error: &str) -> Result<()> {
        let Some(row) = sqlx::query(
            "SELECT conversation_id, failure_count FROM conversation_summaries WHERE id = ? AND status IN ('pending', 'running')",
        )
        .bind(record_id)
        .fetch_optional(&self.db)
        .await? else {
            // A history rewrite intentionally retired the task.
            return Ok(());
        };

        let conversation_id: String = row.get("conversation_id");
        let previous_failure_count: i64 = row.get("failure_count");
        let failure_count = previous_failure_count + 1;
        let status = if failure_count >= CONVERSATION_SUMMARY_FAILURE_THRESHOLD {
            ConversationSummaryStatus::CircuitOpen
        } else {
            ConversationSummaryStatus::Failed
        };
        let now = chrono::Utc::now().timestamp();

        sqlx::query(
            "UPDATE conversation_summaries
             SET status = ?, failure_count = ?, updated_at = ?
             WHERE id = ? AND status IN ('pending', 'running')",
        )
        .bind(status.as_str())
        .bind(failure_count)
        .bind(now)
        .bind(record_id)
        .execute(&self.db)
        .await?;

        tracing::error!(
            target: "context",
            "[Context] Conversation summary failed for '{}' (record={}, failures={}): {}",
            conversation_id, record_id, failure_count, error
        );
        Ok(())
    }
}
