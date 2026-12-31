//! Message persistence and the bounded desktop projection maintained after commit.
use super::{
    history::load_history_window, is_memory_candidate_message, AIOrchestrator, IntoHistoryMessage,
    Message, MAX_IN_MEMORY_HISTORY_MESSAGES,
};
use crate::chat::persistence::{
    self, ConversationTarget, HistoryReplacement, MessageWrite, SaveCondition, SavedMessage,
};
use crate::error::KokoroError;
use crate::llm::provider::LlmProvider;
use std::sync::Arc;
use std::time::Instant;

#[derive(Clone, Copy)]
enum ChatMessageOrigin {
    Desktop,
    External,
}

impl AIOrchestrator {
    pub(crate) async fn memory_history_for(
        &self,
        target: &ConversationTarget,
        n: usize,
    ) -> Vec<Message> {
        self.memory_history_through(target, n, None).await
    }

    pub(crate) async fn memory_history_through(
        &self,
        target: &ConversationTarget,
        n: usize,
        through_message_id: Option<i64>,
    ) -> Vec<Message> {
        let (_, first) = self.memory_progress_for(target).await;
        let Some(first) = first else {
            return Vec::new();
        };
        let mut history = match self
            .saved_history_range(
                target,
                first,
                through_message_id.unwrap_or(i64::MAX),
                Some(ChatMessageOrigin::Desktop),
            )
            .await
        {
            Ok(history) => history,
            Err(error) => {
                tracing::warn!(target: "memory", "Failed to read memory history: {error}");
                return Vec::new();
            }
        };
        history.retain(is_memory_candidate_message);
        history.drain(..history.len().saturating_sub(n));
        history
    }

    pub async fn add_message(
        &self,
        role: String,
        content: String,
        character_id: &str,
    ) -> Result<(String, i64), KokoroError> {
        self.add_message_with_metadata_for_conversation(
            role,
            content,
            None,
            character_id,
            None,
            None,
        )
        .await
    }

    #[cfg(test)]
    pub(super) async fn add_message_with_metadata(
        &self,
        role: String,
        content: String,
        metadata: Option<String>,
        character_id: &str,
        summary_provider: Option<Arc<dyn LlmProvider>>,
    ) -> Result<(String, i64), KokoroError> {
        self.add_message_with_metadata_for_conversation(
            role,
            content,
            metadata,
            character_id,
            None,
            summary_provider,
        )
        .await
    }

    pub async fn add_message_with_metadata_for_conversation(
        &self,
        role: String,
        content: String,
        metadata: Option<String>,
        character_id: &str,
        target_conversation_id: Option<&str>,
        summary_provider: Option<Arc<dyn LlmProvider>>,
    ) -> Result<(String, i64), KokoroError> {
        let _selection = self.selection.conversation_switch_lock.lock().await;
        let selected = self.selection.current_conversation_id.lock().await.clone();
        let existing = target_conversation_id.or(selected.as_deref());
        let target = ConversationTarget {
            require_character: false,
            character_id: character_id.to_owned(),
            conversation_id: existing
                .map(str::to_owned)
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            create: existing.is_none(),
        };
        let messages = [MessageWrite::new(role, content, metadata)];
        let saved = self
            .save_messages_locked(&target, &messages, target.create, summary_provider)
            .await?;
        Ok((target.conversation_id, saved[0].id))
    }

    /// Keep selection and the committed in-memory history in step with SQLite.
    /// The caller holds the conversation switch lock.
    pub(crate) async fn save_messages_locked(
        &self,
        target: &ConversationTarget,
        messages: &[MessageWrite],
        select_on_commit: bool,
        summary_provider: Option<Arc<dyn LlmProvider>>,
    ) -> Result<Vec<SavedMessage>, KokoroError> {
        self.save_messages_expected_locked(
            target,
            messages,
            select_on_commit,
            summary_provider,
            None,
        )
        .await
    }

    pub(crate) async fn save_messages_expected_locked(
        &self,
        target: &ConversationTarget,
        messages: &[MessageWrite],
        select_on_commit: bool,
        summary_provider: Option<Arc<dyn LlmProvider>>,
        expected_revision: Option<i64>,
    ) -> Result<Vec<SavedMessage>, KokoroError> {
        self.save_messages_for_origin_locked(
            target,
            messages,
            select_on_commit,
            summary_provider,
            SaveCondition::revision(expected_revision),
            ChatMessageOrigin::Desktop,
        )
        .await
    }

    /// Atomically replace a confirmed history suffix. The supplied cancellation
    /// receiver is checked again at the transaction's commit boundary.
    pub(crate) async fn save_messages_replacing_locked(
        &self,
        target: &ConversationTarget,
        messages: &[MessageWrite],
        replacement: HistoryReplacement,
        cancellation: Option<&tokio::sync::watch::Receiver<bool>>,
    ) -> Result<Vec<SavedMessage>, KokoroError> {
        self.save_messages_for_origin_locked(
            target,
            messages,
            false,
            None,
            SaveCondition::replacement(replacement, cancellation),
            ChatMessageOrigin::Desktop,
        )
        .await
    }

    /// External turns own their cadence even when Telegram shares the selected
    /// conversation. They still update the selected chat context after commit.
    pub(crate) async fn save_external_messages_locked(
        &self,
        target: &ConversationTarget,
        messages: &[MessageWrite],
        select_on_commit: bool,
        expected_revision: Option<i64>,
    ) -> Result<Vec<SavedMessage>, KokoroError> {
        self.save_messages_for_origin_locked(
            target,
            messages,
            select_on_commit,
            None,
            SaveCondition::revision(expected_revision),
            ChatMessageOrigin::External,
        )
        .await
    }

    async fn save_messages_for_origin_locked(
        &self,
        target: &ConversationTarget,
        messages: &[MessageWrite],
        select_on_commit: bool,
        summary_provider: Option<Arc<dyn LlmProvider>>,
        condition: SaveCondition<'_>,
        origin: ChatMessageOrigin,
    ) -> Result<Vec<SavedMessage>, KokoroError> {
        for message in messages.iter().filter(|message| message.role == "user") {
            persistence::validate_user_input(&message.content)?;
        }
        // Read the retained prefix before committing. The transaction's
        // revision guard prevents publishing a prefix sampled from changed rows.
        // No fallible database read is needed after a successful commit.
        let replacement_prefix = if let Some(replacement) = condition.replacement {
            let mut rows: Vec<(String, String, Option<String>)> = sqlx::query_as(
                "SELECT role, content, metadata FROM conversation_messages
                 WHERE conversation_id = ? AND id <= ? ORDER BY id DESC LIMIT ?",
            )
            .bind(&target.conversation_id)
            .bind(replacement.keep_through_message_id)
            .bind(MAX_IN_MEMORY_HISTORY_MESSAGES as i64)
            .fetch_all(&self.db)
            .await
            .map_err(KokoroError::chat_persistence)?;
            rows.reverse();
            Some(rows)
        } else {
            None
        };
        let saved = persistence::save_guarded(&self.db, target, messages, condition).await?;
        let mut committed_users = messages
            .iter()
            .zip(&saved)
            .filter(|(message, row)| message.role == "user" && row.changed);
        if let Some((first_message, first_row)) = committed_users.next() {
            let first = first_row.id;
            let (count, latest) =
                committed_users.fold((1_u64, first_message), |(n, _), (msg, _)| (n + 1, msg));
            if matches!(origin, ChatMessageOrigin::Desktop) {
                let progress = self
                    .owners
                    .conversation(&target.character_id, &target.conversation_id);
                let mut progress = progress.lock().await;
                progress.message_count += count;
                if self.is_memory_enabled() {
                    let epoch = self.external_memory.epoch();
                    if progress.memory_epoch != epoch {
                        progress.memory_epoch = epoch;
                        progress.memory_count = 0;
                        progress.first_memory_message = None;
                    }
                    progress.memory_count += count;
                    progress.first_memory_message.get_or_insert(first);
                }
            }
            let owner = self.owners.character(&target.character_id);
            let mut behavior = owner.lock().await;
            if matches!(origin, ChatMessageOrigin::Desktop) {
                behavior.initiative.user_spoke(&latest.content);
            }
            behavior.last_activity = Instant::now();
        }
        if select_on_commit {
            *self.selection.current_conversation_id.lock().await =
                Some(target.conversation_id.clone());
            self.bump_conversation_generation();
            if self.selection.persist_conversation_selection {
                Self::persist_conversation_id(Some(&target.conversation_id));
            }
        }
        if self
            .selection
            .current_conversation_id
            .lock()
            .await
            .as_deref()
            == Some(&target.conversation_id)
        {
            if let Some(prefix) = replacement_prefix {
                let max_chars = *self.max_message_chars.lock().await;
                let mut history = self.selection.history.lock().await;
                let mut boundary = self.selection.memory_history_boundary.lock().await;
                *boundary = super::sync_history_window(&mut history, prefix, max_chars);
            }
            let committed = messages
                .iter()
                .zip(&saved)
                .filter(|(_, row)| row.changed)
                .map(|(message, _)| Message {
                    role: message.role.clone(),
                    content: message.content.clone(),
                    metadata: message
                        .stored_metadata()
                        .as_deref()
                        .and_then(|raw| serde_json::from_str(raw).ok()),
                });
            self.push_history_messages(committed).await;
        }

        if let Some(provider) =
            summary_provider.filter(|_| saved.iter().any(|message| message.changed))
        {
            let language = self.response_language.lock().await.clone();
            self.schedule_conversation_summary(target, "legacy-summary", provider, language, None)
                .await;
        }

        Ok(saved)
    }

    /// Load the context window for an explicit owner. Used when a producer
    /// shares the database with the desktop but has its own conversation.
    pub(crate) async fn saved_history_for(
        &self,
        target: &ConversationTarget,
        through_message_id: Option<i64>,
    ) -> Result<Vec<Message>, KokoroError> {
        self.saved_history_range(target, 0, through_message_id.unwrap_or(i64::MAX), None)
            .await
    }

    pub(crate) async fn saved_external_memory_history(
        &self,
        target: &ConversationTarget,
        first_message_id: i64,
        through_message_id: i64,
    ) -> Result<Vec<Message>, KokoroError> {
        // Filter before the SQL window limit: interleaved desktop messages must
        // not crowd the external turns out of their next extraction batch.
        self.saved_history_range(
            target,
            first_message_id,
            through_message_id,
            Some(ChatMessageOrigin::External),
        )
        .await
    }

    async fn saved_history_range(
        &self,
        target: &ConversationTarget,
        first_message_id: i64,
        through_message_id: i64,
        origin: Option<ChatMessageOrigin>,
    ) -> Result<Vec<Message>, KokoroError> {
        let rows: Vec<(String, String, Option<String>)> = sqlx::query_as(
            "WITH scoped_messages AS (
               SELECT m.id, m.role, m.content, m.metadata,
                 COALESCE(CASE WHEN json_valid(m.metadata) THEN
                   json_type(m.metadata, '$.external_user_message_id') = 'integer'
                   OR json_extract(m.metadata, '$.source') IN ('webhook','telegram','line','discord','qq')
                   OR (m.role = 'user' AND (
                       json_type(m.metadata, '$.external_request_fingerprint') = 'text'
                       OR (json_type(m.metadata, '$.chat_save_id') = 'text'
                           AND json_type(m.metadata, '$.client_request_id') IS NULL)))
                 END, 0) AS external
               FROM conversation_messages m JOIN conversations c ON c.id=m.conversation_id
               WHERE c.id=? AND c.character_id=?
             )
             SELECT m.role, m.content, m.metadata FROM scoped_messages m
             LEFT JOIN scoped_messages u ON u.role='user' AND u.id=CASE WHEN json_valid(m.metadata) THEN
               CASE WHEN json_type(m.metadata,'$.user_message_id')='integer' THEN json_extract(m.metadata,'$.user_message_id') END END
             WHERE m.id >= ? AND m.id <= ?
               AND COALESCE(CASE WHEN json_valid(m.metadata) THEN
                 CASE WHEN json_type(m.metadata,'$.external_user_message_id')='integer' THEN json_extract(m.metadata,'$.external_user_message_id') END END,
                 CASE WHEN u.external THEN u.id END, m.id) >= ?
               AND COALESCE(CASE WHEN json_valid(m.metadata) THEN json_extract(m.metadata, '$.streaming_draft') END, 0) != 1
               AND (? = 0 OR (m.external OR COALESCE(u.external,0)) = ?)
               AND (? = 0 OR (m.role IN ('user','assistant') AND COALESCE(CASE WHEN json_valid(m.metadata) THEN json_extract(m.metadata,'$.type') END,'') != 'assistant_tool_calls'))
             ORDER BY m.id DESC LIMIT ?",
        )
        .bind(&target.conversation_id)
        .bind(&target.character_id)
        .bind(first_message_id)
        .bind(through_message_id)
        .bind(first_message_id)
        .bind(origin.is_some())
        .bind(matches!(origin, Some(ChatMessageOrigin::External)))
        // ExternalTurn already excludes technical messages from extraction;
        // apply that rule before LIMIT so a long tool batch cannot evict text.
        .bind(matches!(origin, Some(ChatMessageOrigin::External)))
        .bind(MAX_IN_MEMORY_HISTORY_MESSAGES as i64)
        .fetch_all(&self.db)
        .await
        .map_err(KokoroError::chat_persistence)?;
        let max_chars = *self.max_message_chars.lock().await;
        Ok(rows
            .into_iter()
            .rev()
            .map(|row| row.into_history_message(max_chars))
            .collect())
    }

    #[cfg(test)]
    /// Insert the draft with its turn identity so history and live views can merge it.
    pub async fn persist_streaming_draft(
        &self,
        conversation_id: &str,
        content: &str,
        turn_id: &str,
    ) -> anyhow::Result<i64> {
        let now = chrono::Utc::now().to_rfc3339();
        let metadata = serde_json::json!({ "turn_id": turn_id, "streaming_draft": true });
        let result = sqlx::query(
            "INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES (?, 'assistant', ?, ?, ?)"
        )
        .bind(conversation_id)
        .bind(content)
        .bind(metadata.to_string())
        .bind(&now)
        .execute(&self.db)
        .await?;

        Ok(result.last_insert_rowid())
    }

    #[cfg(test)]
    /// Update the draft content, preserving its identity until final metadata is supplied.
    pub async fn update_streaming_draft(
        &self,
        row_id: i64,
        content: &str,
        metadata: Option<&str>,
    ) -> anyhow::Result<()> {
        let mut tx = self.db.begin().await?;
        let row_update = sqlx::query("UPDATE conversation_messages SET content = ?, metadata = COALESCE(?, metadata) WHERE id = ?")
            .bind(content)
            .bind(metadata)
            .bind(row_id)
            .execute(&mut *tx)
            .await?;
        if row_update.rows_affected() == 0 {
            return Err(sqlx::Error::RowNotFound.into());
        }

        // Update owning conversation updated_at directly via message row's conversation_id
        let now = chrono::Utc::now().to_rfc3339();
        sqlx::query(
            "UPDATE conversations SET updated_at = ? WHERE id = (SELECT conversation_id FROM conversation_messages WHERE id = ?)",
        )
        .bind(&now)
        .bind(row_id)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(())
    }

    /// Remove this turn's technical rows and unfinished draft in the same
    /// transaction that reloads the selected history. Predicates are checked
    /// at deletion time so a finalized assistant reply survives cancellation.
    pub async fn delete_turn_artifacts(
        &self,
        conversation_id: &str,
        turn_id: &str,
        extra_row_ids: &[i64],
    ) -> anyhow::Result<usize> {
        let _switch_guard = self.selection.conversation_switch_lock.lock().await;
        let selected = self
            .selection
            .current_conversation_id
            .lock()
            .await
            .as_deref()
            == Some(conversation_id);
        let mut tx = self.db.begin().await?;
        let mut total_deleted = sqlx::query(
            "DELETE FROM conversation_messages WHERE conversation_id = ?
             AND CASE WHEN json_valid(metadata) THEN
                json_extract(metadata, '$.turn_id') = ?
                AND json_extract(metadata, '$.type') IN ('assistant_tool_calls', 'tool_result')
             END",
        )
        .bind(conversation_id)
        .bind(turn_id)
        .execute(&mut *tx)
        .await?
        .rows_affected() as usize;

        if !extra_row_ids.is_empty() {
            total_deleted += sqlx::query(
                "DELETE FROM conversation_messages
                 WHERE conversation_id = ? AND role = 'assistant'
                   AND id IN (SELECT value FROM json_each(?))
                   AND (metadata IS NULL OR CASE WHEN json_valid(metadata) THEN
                       json_type(metadata, '$.streaming_draft') = 'true'
                       AND json_extract(metadata, '$.turn_id') = ? END)",
            )
            .bind(conversation_id)
            .bind(serde_json::to_string(extra_row_ids)?)
            .bind(turn_id)
            .execute(&mut *tx)
            .await?
            .rows_affected() as usize;
        }
        let remaining = if selected && total_deleted > 0 {
            Some(load_history_window(&mut tx, conversation_id).await?)
        } else {
            None
        };
        tx.commit().await?;

        if let Some(rows) = remaining {
            let max_chars = *self.max_message_chars.lock().await;
            let mut history = self.selection.history.lock().await;
            let mut boundary = self.selection.memory_history_boundary.lock().await;
            let new_len = super::sync_history_window(&mut history, rows, max_chars);
            *boundary = (*boundary).min(new_len);
        }

        Ok(total_deleted)
    }

    pub async fn push_history_message(&self, message: Message) {
        self.push_history_messages(std::iter::once(message)).await;
    }

    async fn push_history_messages(&self, messages: impl IntoIterator<Item = Message>) {
        let max_chars = *self.max_message_chars.lock().await;
        let mut history = self.selection.history.lock().await;
        let mut boundary = self.selection.memory_history_boundary.lock().await;
        for message in messages {
            while history.len() >= MAX_IN_MEMORY_HISTORY_MESSAGES {
                history.pop_front();
                *boundary = boundary.saturating_sub(1);
            }
            history.push_back(message.into_history_message(max_chars));
        }
    }
}
