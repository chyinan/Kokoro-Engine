use crate::ai::context::AIOrchestrator;
use crate::error::KokoroError;
use crate::ipc::wire::Response;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::State;

#[derive(Serialize, specta::Type)]
pub struct ConversationInfo {
    pub id: String,
    pub character_id: String,
    pub title: String,
    pub topic: String,
    pub pinned_state: String,
    pub created_at: String,
    pub updated_at: String,
}

pub use crate::chat::runtime::ConversationMessage;

#[derive(Serialize, specta::Type)]
pub struct LoadedConversation {
    pub topic: String,
    pub pinned_state: String,
    pub messages: Vec<ConversationMessage>,
}

#[derive(Deserialize, specta::Type)]
pub struct ListConversationsRequest {
    pub character_id: String,
}

#[derive(Deserialize, specta::Type)]
pub struct LoadConversationRequest {
    pub id: String,
}

#[derive(Deserialize, specta::Type)]
pub struct DeleteConversationRequest {
    pub id: String,
}

#[derive(Deserialize, specta::Type)]
pub struct RenameConversationRequest {
    pub id: String,
    pub title: String,
}

#[derive(Deserialize, specta::Type)]
pub struct UpdateConversationStateRequest {
    pub id: String,
    #[serde(default)]
    pub topic: Option<String>,
    #[serde(default)]
    pub pinned_state: Option<String>,
}

#[tauri::command]
#[specta::specta]
pub async fn list_conversations(
    request: ListConversationsRequest,
    state: State<'_, AIOrchestrator>,
) -> Result<Vec<ConversationInfo>, KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "conversation", "list_conversations")?;
    list_conversations_inner(request, &state.db).await
}

pub fn is_pinned_conversation_state(pinned_state: &str) -> bool {
    let normalized = pinned_state.trim();
    if normalized.is_empty() || normalized == "{}" {
        return false;
    }
    match serde_json::from_str::<serde_json::Value>(normalized) {
        Ok(serde_json::Value::Object(map)) => {
            map.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false)
        }
        _ => false,
    }
}

pub(crate) async fn list_conversations_inner(
    request: ListConversationsRequest,
    db: &sqlx::SqlitePool,
) -> Result<Vec<ConversationInfo>, KokoroError> {
    let rows = sqlx::query_as::<_, (String, String, String, String, String, String, String)>(
        "SELECT id, character_id, title, topic, pinned_state, created_at, updated_at FROM conversations WHERE character_id = ? ORDER BY updated_at DESC",
    )
    .bind(&request.character_id)
    .fetch_all(db)
    .await
    .map_err(|e| KokoroError::Database(e.to_string()))?;

    let mut list: Vec<ConversationInfo> = rows
        .into_iter()
        .map(
            |(id, character_id, title, topic, pinned_state, created_at, updated_at)| {
                ConversationInfo {
                    id,
                    character_id,
                    title,
                    topic,
                    pinned_state,
                    created_at,
                    updated_at,
                }
            },
        )
        .collect();

    // 采用与前端 hasPinnedConversationState 完全相同的统一置顶判断标准进行稳定复合排序 (pinned DESC -> updated_at DESC)
    list.sort_by(|a, b| {
        let a_pinned = is_pinned_conversation_state(&a.pinned_state);
        let b_pinned = is_pinned_conversation_state(&b.pinned_state);
        b_pinned
            .cmp(&a_pinned)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
    });

    Ok(list)
}

#[allow(clippy::too_many_arguments)]
pub async fn load_conversation_inner(
    request: LoadConversationRequest,
    db: &sqlx::SqlitePool,
    history: &tokio::sync::Mutex<std::collections::VecDeque<crate::ai::context::Message>>,
    current_conversation_id: &tokio::sync::Mutex<Option<String>>,
    max_message_chars: usize,
    conversation_switch_lock: &tokio::sync::Mutex<()>,
    conversation_generation: Option<&std::sync::atomic::AtomicU64>,
    persist_selection: bool,
) -> Result<LoadedConversation, KokoroError> {
    // 会话切换锁：覆盖整个数据库查询、内存历史装载与会话指针设置过程，
    // 确保与删除/编辑/清空等历史重写路径互斥，防止并发加载时旧请求后完成并覆盖新会话状态
    let _switch_guard = conversation_switch_lock.lock().await;

    let conversation_row = sqlx::query_as::<_, (String, String)>(
        "SELECT topic, pinned_state FROM conversations WHERE id = ?",
    )
    .bind(&request.id)
    .fetch_one(db)
    .await
    .map_err(|e| KokoroError::Database(e.to_string()))?;

    let rows = sqlx::query_as::<_, (i64, String, String, Option<String>, String)>(
        crate::chat::persistence::CONVERSATION_HISTORY,
    )
    .bind(&request.id)
    .fetch_all(db)
    .await
    .map_err(|e| KokoroError::Database(e.to_string()))?;

    {
        let history_messages: Vec<(String, String, Option<String>)> = rows
            .iter()
            .map(|(_, role, content, metadata, _)| {
                (role.clone(), content.clone(), metadata.clone())
            })
            .collect();
        let mut history_guard = history.lock().await;
        crate::ai::context::sync_history_window(
            &mut history_guard,
            history_messages,
            max_message_chars,
        );
    }

    {
        let mut conv_id = current_conversation_id.lock().await;
        *conv_id = Some(request.id.clone());
        if let Some(generation) = conversation_generation {
            generation.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
        if persist_selection {
            crate::ai::context::AIOrchestrator::persist_conversation_id(Some(&request.id));
        }
    }

    drop(_switch_guard);

    let messages = rows
        .into_iter()
        .filter_map(|(id, role, content, metadata, created_at)| {
            let metadata_value = metadata
                .as_deref()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok());
            let technical_type = metadata_value
                .as_ref()
                .and_then(|meta| meta.get("type"))
                .and_then(|value| value.as_str());
            if matches!(
                technical_type,
                Some("assistant_tool_calls")
                    | Some("translation_instruction")
                    | Some("invalid_failure_event")
            ) {
                return None;
            }
            Some(ConversationMessage {
                id,
                role,
                content,
                metadata,
                created_at,
            })
        })
        .collect();

    Ok(LoadedConversation {
        topic: conversation_row.0,
        pinned_state: conversation_row.1,
        messages,
    })
}

#[tauri::command]
#[specta::specta]
pub async fn load_conversation(
    request: LoadConversationRequest,
    state: State<'_, AIOrchestrator>,
) -> Result<Response<LoadedConversation>, KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "conversation", "load_conversation")?;
    let _activation_guard = state.enter_chat_turn().map_err(KokoroError::Chat)?;
    let max_chars = *state.max_message_chars.lock().await;
    load_conversation_inner(
        request,
        &state.db,
        &state.selection.history,
        &state.selection.current_conversation_id,
        max_chars,
        &state.selection.conversation_switch_lock,
        Some(&state.selection.conversation_generation),
        true,
    )
    .await
    .map(Response)
}

#[allow(clippy::too_many_arguments)]
pub async fn delete_conversation_inner(
    request: DeleteConversationRequest,
    db: &sqlx::SqlitePool,
    history: &tokio::sync::Mutex<std::collections::VecDeque<crate::ai::context::Message>>,
    current_conversation_id: &tokio::sync::Mutex<Option<String>>,
    memory_history_boundary: Option<&tokio::sync::Mutex<usize>>,
    memory_trigger_count: Option<&tokio::sync::Mutex<u64>>,
    conversation_switch_lock: &tokio::sync::Mutex<()>,
    conversation_generation: Option<&std::sync::atomic::AtomicU64>,
    persist_selection: bool,
) -> Result<(), KokoroError> {
    // 会话切换锁：覆盖整个数据库事务删除及活跃内存清理过程，
    // 确保与加载/编辑/清空/写消息等操作互斥，防止并发删除引发数据或内存竞争
    let _switch_guard = conversation_switch_lock.lock().await;

    let mut tx = db
        .begin()
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))?;

    sqlx::query("DELETE FROM conversation_messages WHERE conversation_id = ?")
        .bind(&request.id)
        .execute(&mut *tx)
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))?;

    sqlx::query("DELETE FROM conversations WHERE id = ?")
        .bind(&request.id)
        .execute(&mut *tx)
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))?;

    tx.commit()
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))?;

    {
        let mut conv_id = current_conversation_id.lock().await;
        if conv_id.as_deref() == Some(&request.id) {
            *conv_id = None;
            if let Some(generation) = conversation_generation {
                generation.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
            history.lock().await.clear();
            if let Some(boundary) = memory_history_boundary {
                *boundary.lock().await = 0;
            }
            if let Some(trigger_count) = memory_trigger_count {
                *trigger_count.lock().await = 0;
            }
            if persist_selection {
                crate::ai::context::AIOrchestrator::persist_conversation_id(None);
            }
        }
    }

    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn delete_conversation(
    request: DeleteConversationRequest,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "conversation", "delete_conversation")?;
    let _activation_guard = state.enter_chat_turn().map_err(KokoroError::Chat)?;
    let _memory_commit = state.owners.memory_commit.write().await;
    let deleted_id = request.id.clone();
    delete_conversation_inner(
        request,
        &state.db,
        &state.selection.history,
        &state.selection.current_conversation_id,
        Some(&state.selection.memory_history_boundary),
        None,
        &state.selection.conversation_switch_lock,
        Some(&state.selection.conversation_generation),
        true,
    )
    .await?;
    state.forget_conversation(&deleted_id).await;
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn list_character_ids(
    state: State<'_, AIOrchestrator>,
) -> Result<Vec<String>, KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "conversation", "list_character_ids")?;
    let rows = sqlx::query_as::<_, (String,)>(
        "SELECT DISTINCT character_id FROM conversations
         UNION
         SELECT DISTINCT character_id FROM memories
         ORDER BY character_id ASC",
    )
    .fetch_all(&state.db)
    .await
    .map_err(|e| KokoroError::Database(e.to_string()))?;

    Ok(rows.into_iter().map(|(id,)| id).collect())
}

#[tauri::command]
#[specta::specta]
pub async fn create_conversation(state: State<'_, AIOrchestrator>) -> Result<String, KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "conversation", "create_conversation")?;
    let _activation_guard = state.enter_chat_turn().map_err(KokoroError::Chat)?;
    state.clear_history().await;
    Ok(String::new())
}

#[tauri::command]
#[specta::specta]
pub async fn rename_conversation(
    request: RenameConversationRequest,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "conversation", "rename_conversation")?;
    crate::moderation::check_text(&request.title)?;
    sqlx::query("UPDATE conversations SET title = ? WHERE id = ?")
        .bind(&request.title)
        .bind(&request.id)
        .execute(&state.db)
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))?;

    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn update_conversation_state(
    request: UpdateConversationStateRequest,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _operation = crate::ipc::admit_in(
        &state.lifecycle,
        "conversation",
        "update_conversation_state",
    )?;
    update_conversation_state_inner(request, &state.db).await
}

async fn update_conversation_state_inner(
    request: UpdateConversationStateRequest,
    db: &sqlx::SqlitePool,
) -> Result<(), KokoroError> {
    for text in [request.topic.as_deref(), request.pinned_state.as_deref()]
        .into_iter()
        .flatten()
    {
        crate::moderation::check_text(text)?;
    }
    // Resolve omitted fields at write time so simultaneous patches compose.
    let result = sqlx::query(
        "UPDATE conversations SET topic = COALESCE(?, topic),
         pinned_state = COALESCE(?, pinned_state), updated_at = ? WHERE id = ?",
    )
    .bind(request.topic)
    .bind(request.pinned_state)
    .bind(chrono::Utc::now().to_rfc3339())
    .bind(request.id)
    .execute(db)
    .await?;
    if result.rows_affected() == 0 {
        return Err(sqlx::Error::RowNotFound.into());
    }
    Ok(())
}

#[derive(Deserialize, Debug, Clone, specta::Type)]
pub struct EditConversationMessageRequest {
    #[serde(default)]
    pub conversation_id: Option<String>,
    #[serde(default)]
    pub conversation_generation: Option<u64>,
    #[serde(default)]
    pub message_id: Option<i64>,
    #[serde(default)]
    pub visible_index: Option<usize>,
    pub new_content: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, specta::Type)]
pub struct EditConversationMessageResponse {
    pub message_id: i64,
    pub updated_content: String,
}

/// Edits one persisted message after resolving and validating its authoritative conversation.
///
/// The full message content and owning conversation timestamp are updated atomically. The
/// character budget applies only to the model history, refreshed when the owning conversation
/// is still active.
pub async fn edit_conversation_message_inner(
    request: EditConversationMessageRequest,
    db: &sqlx::SqlitePool,
    history_lock: &tokio::sync::Mutex<std::collections::VecDeque<crate::ai::context::Message>>,
    current_conversation_id_lock: &tokio::sync::Mutex<Option<String>>,
    max_message_chars: usize,
    conversation_switch_lock: &tokio::sync::Mutex<()>,
    conversation_generation: &AtomicU64,
) -> Result<EditConversationMessageResponse, KokoroError> {
    if request.new_content.trim().is_empty() {
        return Err(KokoroError::Validation(
            "Message content cannot be empty".to_string(),
        ));
    }
    // 会话切换锁：编辑期间的会话重同步与删除/加载/清空等历史重写路径互斥，
    // 防止编辑在会话切换窗口内把旧会话历史覆盖到新会话
    let _switch_guard = conversation_switch_lock.lock().await;
    // Panel edits are scoped to a selection; unscoped edits resolve ownership by row ID.
    if let Some(expected) = request.conversation_generation {
        let active_id = current_conversation_id_lock.lock().await;
        if expected != conversation_generation.load(Ordering::SeqCst)
            || request.conversation_id.is_none()
            || request.conversation_id.as_ref() != active_id.as_ref()
        {
            return Err(KokoroError::Chat(
                "Conversation changed before the message could be edited".to_string(),
            ));
        }
    }
    // Resolve message ownership and perform both database writes in one transaction. The
    // conversation stored on the message row is authoritative; a caller-provided ID is only a
    // constraint and must never redirect timestamp or history updates.
    let mut transaction = db
        .begin()
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))?;

    let (target_id, authoritative_conversation_id, role) = if let Some(id) = request.message_id {
        let (actual_conversation_id, role) = sqlx::query_as::<_, (String, String)>(
            "SELECT conversation_id, role FROM conversation_messages WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))?
        .ok_or_else(|| KokoroError::NotFound(format!("Message with id {} not found", id)))?;

        if let Some(requested_conversation_id) = request.conversation_id.as_deref() {
            if requested_conversation_id != actual_conversation_id.as_str() {
                return Err(KokoroError::Validation(format!(
                    "Message with id {} does not belong to conversation {}",
                    id, requested_conversation_id
                )));
            }
        }

        (id, actual_conversation_id, role)
    } else if let (Some(conv_id), Some(index)) =
        (request.conversation_id.as_deref(), request.visible_index)
    {
        let rows = sqlx::query_as::<_, (i64, String, Option<String>)>(
            "SELECT id, role, metadata FROM conversation_messages WHERE conversation_id = ? ORDER BY id ASC",
        )
        .bind(conv_id)
        .fetch_all(&mut *transaction)
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))?;

        let (message_id, role, _) = rows
            .into_iter()
            .filter(|(_, role, meta)| super::context::is_visible_message_raw(role, meta.as_deref()))
            .nth(index)
            .ok_or_else(|| {
                KokoroError::NotFound(format!(
                    "Message at index {} not found in conversation {}",
                    index, conv_id
                ))
            })?;

        (message_id, conv_id.to_string(), role)
    } else {
        return Err(KokoroError::Validation(
            "Either message_id or (conversation_id, visible_index) must be provided".to_string(),
        ));
    };

    if role == "user" {
        crate::chat::persistence::validate_user_input(&request.new_content)?;
    }
    // Only the proposed replacement is new input, including assistant edits.
    crate::moderation::check_text(&request.new_content)?;

    let previous: String = sqlx::query_scalar(
        "SELECT content FROM conversation_messages WHERE id = ? AND conversation_id = ?",
    )
    .bind(target_id)
    .bind(&authoritative_conversation_id)
    .fetch_one(&mut *transaction)
    .await
    .map_err(|e| KokoroError::Database(e.to_string()))?;
    let message_update = sqlx::query(
        "UPDATE conversation_messages SET content = ? WHERE id = ? AND conversation_id = ?",
    )
    .bind(&request.new_content)
    .bind(target_id)
    .bind(&authoritative_conversation_id)
    .execute(&mut *transaction)
    .await
    .map_err(|e| KokoroError::Database(e.to_string()))?;

    if message_update.rows_affected() != 1 {
        return Err(KokoroError::NotFound(format!(
            "Message with id {} not found in conversation {}",
            target_id, authoritative_conversation_id
        )));
    }

    if previous != request.new_content {
        crate::chat::persistence::invalidate_conversation_summaries_from(
            &mut transaction,
            &authoritative_conversation_id,
            target_id,
        )
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))?;
    }

    let now = chrono::Utc::now().to_rfc3339();
    let conversation_update = sqlx::query("UPDATE conversations SET updated_at = ? WHERE id = ?")
        .bind(&now)
        .bind(&authoritative_conversation_id)
        .execute(&mut *transaction)
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))?;

    if conversation_update.rows_affected() != 1 {
        return Err(KokoroError::NotFound(format!(
            "Conversation {} not found",
            authoritative_conversation_id
        )));
    }

    // Read the active history in the transaction so a read failure also rolls back the edit.
    let is_active = current_conversation_id_lock.lock().await.as_deref()
        == Some(authoritative_conversation_id.as_str());
    let history_rows = if is_active {
        Some(
            sqlx::query_as::<_, (String, String, Option<String>)>(
                "SELECT role, content, metadata FROM conversation_messages WHERE conversation_id = ? ORDER BY id ASC",
            )
            .bind(&authoritative_conversation_id)
            .fetch_all(&mut *transaction)
            .await
            .map_err(|e| KokoroError::Database(e.to_string()))?,
        )
    } else {
        None
    };

    transaction
        .commit()
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))?;

    // Publish only committed history, and only to the authoritative active conversation.
    if let Some(rows) = history_rows {
        let active_conversation_id = current_conversation_id_lock.lock().await;
        if active_conversation_id.as_deref() == Some(authoritative_conversation_id.as_str()) {
            let mut history = history_lock.lock().await;
            crate::ai::context::sync_history_window(&mut history, rows, max_message_chars);
        }
    }

    Ok(EditConversationMessageResponse {
        message_id: target_id,
        updated_content: request.new_content,
    })
}

#[tauri::command]
#[specta::specta]
pub async fn edit_conversation_message(
    request: EditConversationMessageRequest,
    state: State<'_, AIOrchestrator>,
) -> Result<Response<EditConversationMessageResponse>, KokoroError> {
    let _operation = crate::ipc::admit_in(
        &state.lifecycle,
        "conversation",
        "edit_conversation_message",
    )?;
    let _activation_guard = state.enter_chat_turn().map_err(KokoroError::Chat)?;
    let _history_guard = state
        .try_acquire_chat_turn("history_mutation")
        .await
        .map_err(KokoroError::Chat)?;

    let max_chars = *state.max_message_chars.lock().await;
    edit_conversation_message_inner(
        request,
        &state.db,
        &state.selection.history,
        &state.selection.current_conversation_id,
        max_chars,
        &state.selection.conversation_switch_lock,
        &state.selection.conversation_generation,
    )
    .await
    .map(Response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::SqlitePool;
    use std::collections::VecDeque;
    use std::sync::Arc;
    use tokio::sync::Mutex;

    fn switch_lock() -> Arc<Mutex<()>> {
        Arc::new(Mutex::new(()))
    }

    async fn setup_test_db() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query("CREATE TABLE characters (id TEXT PRIMARY KEY, greeting TEXT, greeting_message_id INTEGER)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "CREATE TABLE conversations (
                id TEXT PRIMARY KEY,
                character_id TEXT NOT NULL,
                title TEXT NOT NULL,
                topic TEXT NOT NULL DEFAULT '',
                pinned_state TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );",
        )
        .execute(&pool)
        .await
        .unwrap();

        sqlx::query(
            "CREATE TABLE conversation_messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                conversation_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                metadata TEXT,
                created_at TEXT NOT NULL
            );",
        )
        .execute(&pool)
        .await
        .unwrap();

        sqlx::query("CREATE TABLE conversation_summaries (conversation_id TEXT NOT NULL, end_message_id INTEGER NOT NULL)")
            .execute(&pool).await.unwrap();
        pool
    }

    #[tokio::test]
    async fn review_message_edits_before_modifying_the_row_or_active_history() {
        let pool = setup_test_db().await;
        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('current', 'owner', 'Current', 'then', 'then')")
            .execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, created_at) VALUES ('current', 'user', 'user text', 'then'), ('current', 'assistant', 'assistant text', 'then')")
            .execute(&pool).await.unwrap();
        let history = Mutex::new(VecDeque::new());
        let active = Mutex::new(Some("current".into()));
        let lock = switch_lock();
        let generation = AtomicU64::new(1);
        let marked = "KOKORO_MODERATION_TEST_BLOCK";
        for (id, visible_index) in [(Some(1), None), (None, Some(1))] {
            let result = edit_conversation_message_inner(
                EditConversationMessageRequest {
                    conversation_id: Some("current".into()),
                    conversation_generation: Some(1),
                    message_id: id,
                    visible_index,
                    new_content: marked.into(),
                },
                &pool,
                &history,
                &active,
                2000,
                &lock,
                &generation,
            )
            .await;
            if cfg!(feature = "steam") {
                assert!(matches!(result, Err(KokoroError::ContentBlocked(_))));
            } else {
                assert_eq!(result.unwrap().updated_content, marked);
            }
        }
        let messages: Vec<String> =
            sqlx::query_scalar("SELECT content FROM conversation_messages ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        if cfg!(feature = "steam") {
            assert_eq!(messages, ["user text", "assistant text"]);
            let stamp: String = sqlx::query_scalar("SELECT updated_at FROM conversations")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(stamp, "then");
            assert!(history.lock().await.is_empty());
        } else {
            assert_eq!(messages, [marked, marked]);
        }
    }

    #[tokio::test]
    async fn test_edit_conversation_message_by_id_and_history_sync() {
        let pool = setup_test_db().await;
        let now = chrono::Utc::now().to_rfc3339();

        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-1', 'char-1', 'Test', ?, ?)")
            .bind(&now)
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-1', 'user', 'original message', NULL, ?)")
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        let history = Arc::new(Mutex::new(VecDeque::new()));
        let current_conv_id = Arc::new(Mutex::new(Some("conv-1".to_string())));

        // Populate initial history
        history.lock().await.push_back(crate::ai::context::Message {
            role: "user".to_string(),
            content: "original message".to_string(),
            metadata: None,
        });

        let generation = AtomicU64::new(1);
        let lock = switch_lock();
        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-2', 'char-1', 'Other', ?, ?)")
            .bind(&now)
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, created_at) VALUES ('conv-2', 'user', 'unrelated message', ?)")
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();
        let request = EditConversationMessageRequest {
            conversation_id: Some("conv-1".to_string()),
            conversation_generation: Some(1),
            message_id: Some(1),
            visible_index: None,
            new_content: "edited message content".to_string(),
        };
        for id in ["conv-2", "conv-1"] {
            load_conversation_inner(
                LoadConversationRequest { id: id.into() },
                &pool,
                &history,
                &current_conv_id,
                2000,
                &lock,
                Some(&generation),
                false,
            )
            .await
            .unwrap();
        }

        let stale = edit_conversation_message_inner(
            request.clone(),
            &pool,
            &history,
            &current_conv_id,
            2000,
            &lock,
            &generation,
        )
        .await;
        assert!(matches!(stale, Err(KokoroError::Chat(_))));
        let saved: Vec<(String, String)> = sqlx::query_as(
            "SELECT m.content, c.updated_at FROM conversation_messages m JOIN conversations c ON c.id = m.conversation_id ORDER BY m.id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            saved,
            [
                ("original message".to_owned(), now.clone()),
                ("unrelated message".to_owned(), now)
            ]
        );
        assert_eq!(history.lock().await[0].content, "original message");

        // A fresh editor can still edit the same row.
        let res = edit_conversation_message_inner(
            EditConversationMessageRequest {
                conversation_generation: Some(3),
                ..request
            },
            &pool,
            &history,
            &current_conv_id,
            2000,
            &lock,
            &generation,
        )
        .await
        .unwrap();

        assert_eq!(res.message_id, 1);
        assert_eq!(res.updated_content, "edited message content");

        // Verify SQLite was updated
        let (content,): (String,) =
            sqlx::query_as("SELECT content FROM conversation_messages WHERE id = 1")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(content, "edited message content");

        // Verify active history was synced
        let synced = history.lock().await;
        assert_eq!(synced.len(), 1);
        assert_eq!(synced[0].content, "edited message content");
    }

    /// Verifies that contradictory message and conversation identifiers cannot mutate either
    /// conversation or replace the active conversation history.
    #[tokio::test]
    async fn test_edit_conversation_message_rejects_cross_conversation_ownership() {
        let pool = setup_test_db().await;
        let conversation_a_updated_at = "2026-01-01T00:00:00Z";
        let conversation_b_updated_at = "2026-01-02T00:00:00Z";

        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-a', 'char-1', 'A', ?, ?)")
            .bind(conversation_a_updated_at)
            .bind(conversation_a_updated_at)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-b', 'char-1', 'B', ?, ?)")
            .bind(conversation_b_updated_at)
            .bind(conversation_b_updated_at)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-a', 'user', 'message-a', NULL, ?), ('conv-b', 'user', 'message-b', NULL, ?)")
            .bind(conversation_a_updated_at)
            .bind(conversation_b_updated_at)
            .execute(&pool)
            .await
            .unwrap();

        let history = Arc::new(Mutex::new(VecDeque::from([crate::ai::context::Message {
            role: "user".to_string(),
            content: "active-message-b".to_string(),
            metadata: None,
        }])));
        let current_conv_id = Arc::new(Mutex::new(Some("conv-b".to_string())));

        let error = edit_conversation_message_inner(
            EditConversationMessageRequest {
                conversation_id: Some("conv-b".to_string()),
                message_id: Some(1),
                conversation_generation: None,
                visible_index: None,
                new_content: "must-not-be-written".to_string(),
            },
            &pool,
            &history,
            &current_conv_id,
            2000,
            &switch_lock(),
            &AtomicU64::new(0),
        )
        .await
        .unwrap_err();

        assert!(matches!(error, KokoroError::Validation(_)));

        let stored_content: Vec<String> =
            sqlx::query_scalar("SELECT content FROM conversation_messages ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(stored_content, ["message-a", "message-b"]);

        let updated_times: Vec<(String, String)> =
            sqlx::query_as("SELECT id, updated_at FROM conversations ORDER BY id ASC")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            updated_times,
            vec![
                ("conv-a".to_string(), conversation_a_updated_at.to_string()),
                ("conv-b".to_string(), conversation_b_updated_at.to_string()),
            ]
        );

        let unchanged_history = history.lock().await;
        assert_eq!(unchanged_history.len(), 1);
        assert_eq!(unchanged_history[0].content, "active-message-b");
    }

    /// Verifies that a message-only edit derives its owning conversation from the database for
    /// timestamp and active-history synchronization.
    #[tokio::test]
    async fn test_edit_conversation_message_by_id_uses_authoritative_conversation() {
        let pool = setup_test_db().await;
        let conversation_a_updated_at = "2026-01-01T00:00:00Z";
        let conversation_b_updated_at = "2026-01-02T00:00:00Z";

        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-a', 'char-1', 'A', ?, ?)")
            .bind(conversation_a_updated_at)
            .bind(conversation_a_updated_at)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-b', 'char-1', 'B', ?, ?)")
            .bind(conversation_b_updated_at)
            .bind(conversation_b_updated_at)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-a', 'user', 'message-a', NULL, ?)")
            .bind(conversation_a_updated_at)
            .execute(&pool)
            .await
            .unwrap();

        let history = Arc::new(Mutex::new(VecDeque::from([crate::ai::context::Message {
            role: "user".to_string(),
            content: "message-a".to_string(),
            metadata: None,
        }])));
        let current_conv_id = Arc::new(Mutex::new(Some("conv-a".to_string())));

        let response = edit_conversation_message_inner(
            EditConversationMessageRequest {
                conversation_id: None,
                message_id: Some(1),
                conversation_generation: None,
                visible_index: None,
                new_content: "edited-message-a".to_string(),
            },
            &pool,
            &history,
            &current_conv_id,
            2000,
            &switch_lock(),
            &AtomicU64::new(0),
        )
        .await
        .unwrap();

        assert_eq!(response.message_id, 1);
        assert_eq!(response.updated_content, "edited-message-a");

        let updated_times: Vec<(String, String)> =
            sqlx::query_as("SELECT id, updated_at FROM conversations ORDER BY id ASC")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_ne!(updated_times[0].1, conversation_a_updated_at);
        assert_eq!(updated_times[1].1, conversation_b_updated_at);

        let synced_history = history.lock().await;
        assert_eq!(synced_history.len(), 1);
        assert_eq!(synced_history[0].content, "edited-message-a");
    }

    #[tokio::test]
    async fn test_edit_conversation_message_errors_leave_persisted_and_active_history_unchanged() {
        let pool = setup_test_db().await;
        let original_updated_at = "2026-01-01T00:00:00Z";

        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-a', 'char-1', 'A', ?, ?), ('conv-b', 'char-1', 'B', ?, ?)")
            .bind(original_updated_at)
            .bind(original_updated_at)
            .bind(original_updated_at)
            .bind(original_updated_at)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-a', 'user', 'original-message', NULL, ?), ('conv-b', 'user', 'unrelated-message', NULL, ?)")
            .bind(original_updated_at)
            .bind(original_updated_at)
            .execute(&pool)
            .await
            .unwrap();
        let history = Arc::new(Mutex::new(VecDeque::from([crate::ai::context::Message {
            role: "user".to_string(),
            content: "original-message".to_string(),
            metadata: None,
        }])));
        let current_conv_id = Arc::new(Mutex::new(Some("conv-a".to_string())));

        let scenarios = [
            ("\n \t　", None, None),
            ("must-roll-back", Some(
                "CREATE TRIGGER edit_failure BEFORE UPDATE OF updated_at ON conversations
                 WHEN OLD.id = 'conv-a'
                 BEGIN SELECT RAISE(ABORT, 'forced timestamp failure'); END"
            ), Some("forced timestamp failure")),
            ("must-roll-back", Some(
                "CREATE TRIGGER edit_failure AFTER UPDATE OF updated_at ON conversations
                 WHEN OLD.id = 'conv-a'
                 BEGIN UPDATE conversation_messages SET metadata = CAST(X'80' AS TEXT) WHERE id = 1; END"
            ), Some("invalid utf-8")),
        ];
        for (replacement, trigger, expected_database_error) in scenarios {
            if let Some(trigger) = trigger {
                sqlx::query(trigger).execute(&pool).await.unwrap();
            }
            let error = edit_conversation_message_inner(
                EditConversationMessageRequest {
                    conversation_id: Some("conv-a".to_string()),
                    message_id: Some(1),
                    conversation_generation: None,
                    visible_index: None,
                    new_content: replacement.to_string(),
                },
                &pool,
                &history,
                &current_conv_id,
                2000,
                &switch_lock(),
                &AtomicU64::new(0),
            )
            .await
            .unwrap_err();

            if let Some(expected) = expected_database_error {
                assert!(
                    matches!(&error, KokoroError::Database(msg) if msg.contains(expected)),
                    "{error}"
                );
                sqlx::query("DROP TRIGGER edit_failure")
                    .execute(&pool)
                    .await
                    .unwrap();
            } else {
                assert!(matches!(error, KokoroError::Validation(_)));
            }

            let persisted_state: Vec<(String, String, Option<String>)> = sqlx::query_as(
                "SELECT m.content, c.updated_at, m.metadata FROM conversation_messages m
                 JOIN conversations c ON c.id = m.conversation_id ORDER BY m.id",
            )
            .fetch_all(&pool)
            .await
            .unwrap();
            assert_eq!(
                persisted_state,
                [
                    (
                        "original-message".to_owned(),
                        original_updated_at.to_owned(),
                        None,
                    ),
                    (
                        "unrelated-message".to_owned(),
                        original_updated_at.to_owned(),
                        None,
                    ),
                ]
            );
            assert_eq!(history.lock().await[0].content, "original-message");
        }
    }

    #[tokio::test]
    async fn test_edit_user_message_enforces_shared_utf8_limit_for_both_selectors() {
        use crate::chat::persistence::{validate_user_input, MAX_USER_INPUT_BYTES};

        let pool = setup_test_db().await;
        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-2', 'char-1', 'Test', 'now', 'now')")
            .execute(&pool)
            .await
            .unwrap();
        let message_id = sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, created_at) VALUES ('conv-2', 'user', 'original', 'now')")
            .execute(&pool)
            .await
            .unwrap()
            .last_insert_rowid();
        let text = format!("{}a", "界🙂".repeat(MAX_USER_INPUT_BYTES / "界🙂".len()));
        assert_eq!(text.len(), MAX_USER_INPUT_BYTES);
        let oversized = format!("{text}b");
        assert_eq!(oversized.len(), MAX_USER_INPUT_BYTES + 1);
        let expected_error = validate_user_input(&oversized).unwrap_err();
        let history = Mutex::new(VecDeque::new());
        let active = Mutex::new(Some("conv-2".into()));
        let generation = AtomicU64::new(0);

        for (id, index) in [(Some(message_id), None), (None, Some(0))] {
            let request = EditConversationMessageRequest {
                conversation_id: Some("conv-2".into()),
                conversation_generation: Some(0),
                message_id: id,
                visible_index: index,
                new_content: text.clone(),
            };
            let result = edit_conversation_message_inner(
                request.clone(),
                &pool,
                &history,
                &active,
                120,
                &switch_lock(),
                &generation,
            )
            .await
            .unwrap();
            assert_eq!(result.updated_content, text);
            assert_eq!(result.message_id, message_id);

            let read = || {
                sqlx::query_as::<_, (String, String)>(
                    "SELECT m.content, c.updated_at FROM conversation_messages m
                 JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ?",
                )
                .bind(message_id)
                .fetch_one(&pool)
            };
            let before = read().await.unwrap();
            assert_eq!(before.0, text);
            let error = edit_conversation_message_inner(
                EditConversationMessageRequest {
                    new_content: oversized.clone(),
                    ..request
                },
                &pool,
                &history,
                &active,
                120,
                &switch_lock(),
                &generation,
            )
            .await
            .unwrap_err();
            assert_eq!(error, expected_error);
            assert_eq!(read().await.unwrap(), before);
        }
    }

    #[tokio::test]
    async fn test_edit_conversation_message_by_visible_index_above_new_user_input_limit() {
        let pool = setup_test_db().await;
        let now = chrono::Utc::now().to_rfc3339();

        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-2', 'char-1', 'Test', ?, ?)")
            .bind(&now)
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        // Insert message 1: user
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-2', 'user', 'question', NULL, ?)")
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        // Insert hidden technical message: should be skipped from visible index
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-2', 'assistant', 'calls', '{\"type\":\"assistant_tool_calls\"}', ?)")
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        // Generated assistant history can exceed the transport limit for new user inputs.
        let half = "长".repeat(crate::chat::persistence::MAX_USER_INPUT_BYTES / 4);
        let original = format!("{half}\n旧\n{half}\n末尾");
        assert!(original.len() > crate::chat::persistence::MAX_USER_INPUT_BYTES);
        let edited = original.replacen('旧', "新", 1);
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-2', 'assistant', ?, NULL, ?)")
            .bind(&original)
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        let history = Arc::new(Mutex::new(VecDeque::new()));
        let current_conv_id = Arc::new(Mutex::new(None));

        // Edit visible index 1 (which corresponds to id=3, skipping id=2 technical row)
        let res = edit_conversation_message_inner(
            EditConversationMessageRequest {
                conversation_id: Some("conv-2".to_string()),
                message_id: None,
                conversation_generation: None,
                visible_index: Some(1),
                new_content: edited.clone(),
            },
            &pool,
            &history,
            &current_conv_id,
            2000,
            &switch_lock(),
            &AtomicU64::new(0),
        )
        .await
        .unwrap();

        assert_eq!(res.message_id, 3);
        assert_eq!(res.updated_content, edited);

        let (content,): (String,) =
            sqlx::query_as("SELECT content FROM conversation_messages WHERE id = 3")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(content, edited);
    }

    #[tokio::test]
    async fn test_edit_conversation_message_with_interleaved_tools_projection() {
        let pool = setup_test_db().await;
        let now = chrono::Utc::now().to_rfc3339();

        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-tools', 'char-1', 'Test', ?, ?)")
            .bind(&now)
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        // 1. User message (visible index 0, id 1)
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-tools', 'user', 'Search web for weather', NULL, ?)")
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        // 2. Technical tool calls (hidden, id 2)
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-tools', 'assistant', 'call tool', '{\"type\":\"assistant_tool_calls\"}', ?)")
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        // 3. Tool result (folded into assistant on frontend, role='tool', id 3)
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-tools', 'tool', '{\"temperature\": 25}', '{\"type\":\"tool_result\",\"tool\":\"weather\"}', ?)")
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        // 4. Assistant answer (visible index 1, id 4)
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-tools', 'assistant', 'The weather is 25C sunny.', NULL, ?)")
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        // 5. Follow-up user message (visible index 2, id 5)
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-tools', 'user', 'Thanks for the weather info!', NULL, ?)")
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        let history = Arc::new(Mutex::new(VecDeque::new()));
        let current_conv_id = Arc::new(Mutex::new(Some("conv-tools".to_string())));

        // Editing visible_index 2 should target id 5 ('Thanks for the weather info!'), NOT id 3 (tool) or id 4 (assistant)
        let res = edit_conversation_message_inner(
            EditConversationMessageRequest {
                conversation_id: Some("conv-tools".to_string()),
                message_id: None,
                conversation_generation: None,
                visible_index: Some(2),
                new_content: "Thanks! What about tomorrow?".to_string(),
            },
            &pool,
            &history,
            &current_conv_id,
            2000,
            &switch_lock(),
            &AtomicU64::new(0),
        )
        .await
        .unwrap();

        assert_eq!(res.message_id, 5, "visible_index 2 must resolve to id 5, skipping both assistant_tool_calls and tool_result");
        assert_eq!(res.updated_content, "Thanks! What about tomorrow?");

        let (content_5,): (String,) =
            sqlx::query_as("SELECT content FROM conversation_messages WHERE id = 5")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(content_5, "Thanks! What about tomorrow?");

        // Verify id 3 (tool) and id 4 (assistant) were untouched
        let (content_3,): (String,) =
            sqlx::query_as("SELECT content FROM conversation_messages WHERE id = 3")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(content_3, "{\"temperature\": 25}");

        let (content_4,): (String,) =
            sqlx::query_as("SELECT content FROM conversation_messages WHERE id = 4")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(content_4, "The weather is 25C sunny.");

        // Also verify direct message_id edit on id 5
        let res_by_id = edit_conversation_message_inner(
            EditConversationMessageRequest {
                conversation_id: Some("conv-tools".to_string()),
                message_id: Some(5),
                conversation_generation: None,
                visible_index: None,
                new_content: "Direct message_id edit on user question".to_string(),
            },
            &pool,
            &history,
            &current_conv_id,
            2000,
            &switch_lock(),
            &AtomicU64::new(0),
        )
        .await
        .unwrap();

        assert_eq!(res_by_id.message_id, 5);
        assert_eq!(
            res_by_id.updated_content,
            "Direct message_id edit on user question"
        );
    }

    #[tokio::test]
    async fn test_edit_conversation_message_validation_and_errors() {
        let pool = setup_test_db().await;
        let history = Arc::new(Mutex::new(VecDeque::new()));
        let current_conv_id = Arc::new(Mutex::new(None));

        // Empty content error
        let err = edit_conversation_message_inner(
            EditConversationMessageRequest {
                conversation_id: Some("conv-1".to_string()),
                message_id: Some(1),
                conversation_generation: None,
                visible_index: None,
                new_content: "   ".to_string(),
            },
            &pool,
            &history,
            &current_conv_id,
            2000,
            &switch_lock(),
            &AtomicU64::new(0),
        )
        .await
        .unwrap_err();

        assert!(matches!(err, KokoroError::Validation(_)));

        // Missing identifiers error
        let err2 = edit_conversation_message_inner(
            EditConversationMessageRequest {
                conversation_id: None,
                message_id: None,
                conversation_generation: None,
                visible_index: None,
                new_content: "valid text".to_string(),
            },
            &pool,
            &history,
            &current_conv_id,
            2000,
            &switch_lock(),
            &AtomicU64::new(0),
        )
        .await
        .unwrap_err();

        assert!(matches!(err2, KokoroError::Validation(_)));

        // A valid message locator that does not exist must preserve NotFound semantics.
        let err3 = edit_conversation_message_inner(
            EditConversationMessageRequest {
                conversation_id: None,
                message_id: Some(999),
                conversation_generation: None,
                visible_index: None,
                new_content: "valid text".to_string(),
            },
            &pool,
            &history,
            &current_conv_id,
            2000,
            &switch_lock(),
            &AtomicU64::new(0),
        )
        .await
        .unwrap_err();

        assert!(matches!(err3, KokoroError::NotFound(_)));
    }

    #[tokio::test]
    async fn test_edit_conversation_message_preserves_full_text_and_bounds_model_history() {
        use crate::chat::persistence::ConversationTarget;
        use crate::llm::messages::{extract_message_text, history_message_to_llm_chat_message};

        const MODEL_CHARS: usize = 160;
        const ORIGINAL_TIMESTAMP: &str = "2026-01-01T00:00:00Z";
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.sqlite");
        let url = format!("sqlite:///{}", path.to_string_lossy().replace('\\', "/"));
        let mut state = AIOrchestrator::new(&url).await.unwrap();
        sqlx::query("INSERT INTO conversations (id, character_id, created_at, updated_at) VALUES ('edited', 'default', ?, ?)")
            .bind(ORIGINAL_TIMESTAMP)
            .bind(ORIGINAL_TIMESTAMP)
            .execute(&state.db)
            .await
            .unwrap();

        let original = format!(
            "\n  {}\n旧\n{}\n独有末尾\n\t",
            "开头内容".repeat(25),
            "后半内容".repeat(30)
        );
        let message_id = sqlx::query(
            r#"INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at)
               VALUES ('edited', 'assistant', '前一条可见消息', NULL, 'now'),
                      ('edited', 'assistant', '隐藏行', '{"type":"translation_instruction"}', 'now'),
                      ('edited', 'user', ?, NULL, 'now')"#,
        )
        .bind(&original)
        .execute(&state.db)
        .await
        .unwrap()
        .last_insert_rowid();
        let target = ConversationTarget {
            character_id: "default".into(),
            conversation_id: "edited".into(),
            require_character: false,
            create: false,
        };
        let mut previous = original.clone();

        for (id, index, edited) in [
            (Some(message_id), None, original.replacen('旧', "新", 1)),
            (None, Some(1), original.replacen('旧', "改", 1)),
        ] {
            let loaded = load_conversation_inner(
                LoadConversationRequest {
                    id: "edited".into(),
                },
                &state.db,
                &state.selection.history,
                &state.selection.current_conversation_id,
                MODEL_CHARS,
                &state.selection.conversation_switch_lock,
                Some(&state.selection.conversation_generation),
                false,
            )
            .await
            .unwrap();
            assert_eq!(loaded.messages[1].content, previous);
            let response = edit_conversation_message_inner(
                EditConversationMessageRequest {
                    conversation_id: Some("edited".into()),
                    conversation_generation: Some(state.current_conversation_generation()),
                    message_id: id,
                    visible_index: index,
                    new_content: edited.clone(),
                },
                &state.db,
                &state.selection.history,
                &state.selection.current_conversation_id,
                MODEL_CHARS,
                &state.selection.conversation_switch_lock,
                &state.selection.conversation_generation,
            )
            .await
            .unwrap();
            assert_eq!(response.message_id, message_id);
            assert_eq!(response.updated_content, edited);

            let expected_model_text = format!(
                "{}…[truncated]",
                edited.chars().take(MODEL_CHARS).collect::<String>()
            );
            assert_eq!(
                state.selection.history.lock().await.back().unwrap().content,
                expected_model_text
            );
            let (content, updated_at): (String, String) = sqlx::query_as(
                "SELECT m.content, c.updated_at FROM conversation_messages m
                 JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ?",
            )
            .bind(message_id)
            .fetch_one(&state.db)
            .await
            .unwrap();
            assert_eq!(content, edited);
            assert_ne!(updated_at, ORIGINAL_TIMESTAMP);
            state.db.close().await;
            state = AIOrchestrator::new(&url).await.unwrap();

            state.set_memory_enabled(false).await;
            state
                .set_context_settings("window".into(), MODEL_CHARS)
                .await;
            let history = state.saved_history_for(&target, None).await.unwrap();
            let (prompt, _) = state
                .compose_chat_prompt(
                    "后续问题",
                    false,
                    None,
                    false,
                    "default",
                    Some("edited"),
                    Some(history),
                    true,
                    &state.prompt_snapshot("default").await.unwrap(),
                )
                .await
                .unwrap();
            let user = prompt
                .iter()
                .find(|message| message.role == "user")
                .unwrap();
            let provider_message = history_message_to_llm_chat_message(
                &user.role,
                user.content.clone(),
                user.metadata.as_ref(),
            )
            .unwrap();
            assert_eq!(
                extract_message_text(&provider_message.message),
                expected_model_text
            );
            previous = edited;
        }

        let loaded = load_conversation_inner(
            LoadConversationRequest {
                id: "edited".into(),
            },
            &state.db,
            &state.selection.history,
            &state.selection.current_conversation_id,
            MODEL_CHARS,
            &state.selection.conversation_switch_lock,
            Some(&state.selection.conversation_generation),
            false,
        )
        .await
        .unwrap();
        assert_eq!(loaded.messages[1].content, previous);
    }

    #[tokio::test]
    async fn conversation_state_patches_preserve_omitted_fields_and_reject_missing_ids() {
        let pool = setup_test_db().await;
        sqlx::query(
            "INSERT INTO conversations (id, character_id, title, created_at, updated_at)
             VALUES ('chat', 'alice', 'title', '', '')",
        )
        .execute(&pool)
        .await
        .unwrap();

        let patch = |id: &str, topic: Option<&str>, pinned_state: Option<&str>| {
            update_conversation_state_inner(
                UpdateConversationStateRequest {
                    id: id.into(),
                    topic: topic.map(String::from),
                    pinned_state: pinned_state.map(String::from),
                },
                &pool,
            )
        };
        tokio::try_join!(
            patch("chat", Some("travel"), None),
            patch("chat", None, Some("pinned")),
        )
        .unwrap();
        let state = || {
            sqlx::query_as::<_, (String, String)>(
                "SELECT topic, pinned_state FROM conversations WHERE id = 'chat'",
            )
            .fetch_one(&pool)
        };
        assert_eq!(state().await.unwrap(), ("travel".into(), "pinned".into()));
        patch("chat", Some(""), None).await.unwrap();
        assert_eq!(state().await.unwrap(), ("".into(), "pinned".into()));
        assert!(matches!(
            patch("missing", None, Some("")).await,
            Err(KokoroError::Database(_))
        ));
    }

    #[tokio::test]
    async fn test_list_conversations_pinned_priority_and_updated_at() {
        let pool = setup_test_db().await;

        // conv-1: unpinned, older (updated 2026-01-01)
        sqlx::query("INSERT INTO conversations (id, character_id, title, pinned_state, created_at, updated_at) VALUES ('conv-1', 'char-1', 'First', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')")
            .execute(&pool)
            .await
            .unwrap();

        // conv-2: unpinned, newer (updated 2026-01-03)
        sqlx::query("INSERT INTO conversations (id, character_id, title, pinned_state, created_at, updated_at) VALUES ('conv-2', 'char-1', 'Second', '{}', '2026-01-03T00:00:00Z', '2026-01-03T00:00:00Z')")
            .execute(&pool)
            .await
            .unwrap();

        // conv-3: pinned, middle (updated 2026-01-02)
        sqlx::query("INSERT INTO conversations (id, character_id, title, pinned_state, created_at, updated_at) VALUES ('conv-3', 'char-1', 'Pinned', '{\"pinned\":true}', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')")
            .execute(&pool)
            .await
            .unwrap();

        // conv-4: unpinned with explicit {"pinned":false}, newest updated_at (2026-01-05)
        sqlx::query("INSERT INTO conversations (id, character_id, title, pinned_state, created_at, updated_at) VALUES ('conv-4', 'char-1', 'FalsePinned', '{\"pinned\":false}', '2026-01-05T00:00:00Z', '2026-01-05T00:00:00Z')")
            .execute(&pool)
            .await
            .unwrap();

        // conv-5: custom topic JSON without pinned field (2026-01-04)
        sqlx::query("INSERT INTO conversations (id, character_id, title, pinned_state, created_at, updated_at) VALUES ('conv-5', 'char-1', 'TopicOnly', '{\"topic\":\"science\"}', '2026-01-04T00:00:00Z', '2026-01-04T00:00:00Z')")
            .execute(&pool)
            .await
            .unwrap();

        let list = list_conversations_inner(
            ListConversationsRequest {
                character_id: "char-1".to_string(),
            },
            &pool,
        )
        .await
        .unwrap();

        assert_eq!(list.len(), 5);
        // conv-3 is the ONLY truly pinned conversation, so it must be first
        assert_eq!(list[0].id, "conv-3");
        // Remaining 4 are unpinned, ordered by updated_at DESC: conv-4 (Jan 5) -> conv-5 (Jan 4) -> conv-2 (Jan 3) -> conv-1 (Jan 1)
        assert_eq!(list[1].id, "conv-4");
        assert_eq!(list[2].id, "conv-5");
        assert_eq!(list[3].id, "conv-2");
        assert_eq!(list[4].id, "conv-1");
    }

    #[test]
    fn test_is_pinned_conversation_state_matches_frontend_contract() {
        assert!(!is_pinned_conversation_state(""));
        assert!(!is_pinned_conversation_state("{}"));
        assert!(!is_pinned_conversation_state("   "));
        assert!(!is_pinned_conversation_state("not-json"));
        assert!(!is_pinned_conversation_state("{invalid"));
        assert!(!is_pinned_conversation_state("{\"topic\": \"science\"}"));
        assert!(!is_pinned_conversation_state("{\"pinned\": false}"));
        assert!(!is_pinned_conversation_state("{\"pinned\": 0}"));
        assert!(!is_pinned_conversation_state("{\"pinned\": null}"));
        assert!(!is_pinned_conversation_state("{\"pinned\": \"true\"}"));

        assert!(is_pinned_conversation_state("{\"pinned\": true}"));
        assert!(is_pinned_conversation_state(
            "{\"pinned\": true, \"pinned_at\": \"2026-01-01T00:00:00Z\"}"
        ));
    }

    #[tokio::test]
    async fn test_load_conversation_waits_for_switch_lock() {
        let pool = setup_test_db().await;
        let now = chrono::Utc::now().to_rfc3339();

        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-1', 'char-1', 'Title', ?, ?)")
            .bind(&now)
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-1', 'user', 'hello', NULL, ?)")
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        let history = Arc::new(Mutex::new(VecDeque::new()));
        let current_conv = Arc::new(Mutex::new(None));
        let lock = switch_lock();

        let guard = lock.lock().await;
        let task = {
            let pool = pool.clone();
            let history = history.clone();
            let current_conv = current_conv.clone();
            let lock = lock.clone();
            tokio::spawn(async move {
                load_conversation_inner(
                    LoadConversationRequest {
                        id: "conv-1".to_string(),
                    },
                    &pool,
                    &history,
                    &current_conv,
                    2000,
                    &lock,
                    None,
                    false,
                )
                .await
            })
        };

        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(
            !task.is_finished(),
            "load_conversation must not proceed while switch_lock is held"
        );

        drop(guard);
        let res = task.await.unwrap();
        assert!(res.is_ok());

        assert_eq!(*current_conv.lock().await, Some("conv-1".to_string()));
        let hist = history.lock().await;
        assert_eq!(hist.len(), 1);
        assert_eq!(hist[0].content, "hello");
    }

    #[tokio::test]
    async fn test_delete_conversation_clears_history_when_active() {
        let pool = setup_test_db().await;
        let now = chrono::Utc::now().to_rfc3339();

        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-1', 'char-1', 'Title', ?, ?)")
            .bind(&now)
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-1', 'user', 'msg', NULL, ?)")
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        let history = Arc::new(Mutex::new(VecDeque::from([crate::ai::context::Message {
            role: "user".to_string(),
            content: "msg".to_string(),
            metadata: None,
        }])));
        let current_conv = Arc::new(Mutex::new(Some("conv-1".to_string())));
        let boundary = Arc::new(Mutex::new(1usize));
        let trigger_count = Arc::new(Mutex::new(5u64));
        let lock = switch_lock();

        let res = delete_conversation_inner(
            DeleteConversationRequest {
                id: "conv-1".to_string(),
            },
            &pool,
            &history,
            &current_conv,
            Some(&boundary),
            Some(&trigger_count),
            &lock,
            None,
            false,
        )
        .await;

        assert!(res.is_ok());
        assert_eq!(*current_conv.lock().await, None);
        assert_eq!(history.lock().await.len(), 0);
        assert_eq!(*boundary.lock().await, 0);
        assert_eq!(*trigger_count.lock().await, 0);

        let conv_count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM conversations WHERE id = 'conv-1'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(conv_count, 0);
    }

    #[tokio::test]
    async fn test_delete_conversation_preserves_history_when_inactive() {
        let pool = setup_test_db().await;
        let now = chrono::Utc::now().to_rfc3339();

        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-1', 'char-1', 'Active', ?, ?)")
            .bind(&now)
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-2', 'char-1', 'Archived', ?, ?)")
            .bind(&now)
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        let history = Arc::new(Mutex::new(VecDeque::from([crate::ai::context::Message {
            role: "user".to_string(),
            content: "active message".to_string(),
            metadata: None,
        }])));
        let current_conv = Arc::new(Mutex::new(Some("conv-1".to_string())));
        let boundary = Arc::new(Mutex::new(1usize));
        let trigger_count = Arc::new(Mutex::new(5u64));
        let lock = switch_lock();

        let res = delete_conversation_inner(
            DeleteConversationRequest {
                id: "conv-2".to_string(),
            },
            &pool,
            &history,
            &current_conv,
            Some(&boundary),
            Some(&trigger_count),
            &lock,
            None,
            false,
        )
        .await;

        assert!(res.is_ok());
        // Active conversation must remain completely undisturbed
        assert_eq!(*current_conv.lock().await, Some("conv-1".to_string()));
        assert_eq!(history.lock().await.len(), 1);
        assert_eq!(*boundary.lock().await, 1);
        assert_eq!(*trigger_count.lock().await, 5);

        // conv-2 deleted, conv-1 preserved
        let conv2_count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM conversations WHERE id = 'conv-2'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(conv2_count, 0);
        let conv1_count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM conversations WHERE id = 'conv-1'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(conv1_count, 1);
    }
}
