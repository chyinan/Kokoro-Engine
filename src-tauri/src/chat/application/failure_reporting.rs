//! Report model failures while preserving the primary error and retry metadata.
use super::{
    persistence, AIOrchestrator, ChatErrorEvent, ChatEvent, ChatFailure, ChatPolicy, ChatService,
    ConversationTarget, KokoroError, MessageWrite,
};
use std::path::Path;
use tokio::fs::OpenOptions;
use tokio::io::AsyncWriteExt;

const FAILURE_EVENTS_LOG_MAX_BYTES: u64 = 2 * 1024 * 1024;
async fn rotate_failure_events_log_if_needed(path: &Path) -> Result<(), std::io::Error> {
    let metadata = match tokio::fs::metadata(path).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };

    if metadata.len() < FAILURE_EVENTS_LOG_MAX_BYTES {
        return Ok(());
    }

    let rotated_path = path.with_file_name("failure_events.1.jsonl");
    if tokio::fs::try_exists(&rotated_path).await.unwrap_or(false) {
        let _ = tokio::fs::remove_file(&rotated_path).await;
    }

    tokio::fs::rename(path, &rotated_path).await
}

async fn append_failure_event_jsonl(
    failure_event: &crate::error::FailureEvent,
) -> Result<(), std::io::Error> {
    let path = crate::utils::paths::app_data_dir().join("failure_events.jsonl");
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    rotate_failure_events_log_if_needed(&path).await?;

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .await?;

    let mut line = serde_json::to_string(failure_event)
        .unwrap_or_else(|_| "{\"code\":\"FAILURE_EVENT_SERIALIZE_ERROR\"}".to_string());
    line.push('\n');
    file.write_all(line.as_bytes()).await?;
    file.flush().await
}

async fn persist_failure_event_to_conversation(
    state: &AIOrchestrator,
    policy: ChatPolicy,
    failure_event: &crate::error::FailureEvent,
    user_message_id: Option<i64>,
    keep_through_message_id: Option<i64>,
    scope: &crate::chat::ownership::MemoryWriteScope,
) -> Result<(), KokoroError> {
    let (Some(conversation_id), Some(character_id)) =
        (&failure_event.conversation_id, &failure_event.character_id)
    else {
        return Ok(());
    };
    let _selection = state.selection.conversation_switch_lock.lock().await;
    scope.ensure_owner_current()?;
    let mut metadata = serde_json::json!({
        "type": "failure_event",
        "event": failure_event,
        "user_message_id": user_message_id.filter(|_| failure_event.retryable),
    });
    if !policy.is_desktop() {
        // Origin is independent of retry permission: a tool may already have
        // run even though the diagnostic still belongs to an external turn.
        metadata["source"] = policy.source().into();
        metadata["external_user_message_id"] = user_message_id.into();
    }
    if let Some(id) = keep_through_message_id.filter(|_| failure_event.retryable) {
        metadata["keep_through_message_id"] = id.into();
    }
    let target = ConversationTarget {
        require_character: false,
        character_id: character_id.clone(),
        conversation_id: conversation_id.clone(),
        create: false,
    };
    persistence::save(
        &state.db,
        &target,
        &[MessageWrite::new(
            "system",
            &failure_event.message,
            Some(metadata.to_string()),
        )],
    )
    .await?;

    Ok(())
}

pub(super) async fn emit_and_persist_failure_event(
    chat: &ChatService,
    policy: ChatPolicy,
    state: &AIOrchestrator,
    failure_event: crate::error::FailureEvent,
    user_message_id: Option<i64>,
    keep_through_message_id: Option<i64>,
    scope: &crate::chat::ownership::MemoryWriteScope,
) {
    policy.emit(chat, ChatEvent::Failure(ChatFailure(failure_event.clone())));

    if let Err(error) = persist_failure_event_to_conversation(
        state,
        policy,
        &failure_event,
        user_message_id,
        keep_through_message_id,
        scope,
    )
    .await
    {
        // A failed diagnostic write must preserve the original generation error.
        tracing::warn!(target: "chat", "Could not save generation diagnostic: {error}");
    }

    if let Err(error) = append_failure_event_jsonl(&failure_event).await {
        tracing::error!(
            target: "chat",
            "[Chat] failed to append failure_events.jsonl: {}",
            error
        );
    }
}

pub(super) fn build_chat_error_event(
    stage: &str,
    message: &str,
    trace_id: &str,
    retryable: bool,
) -> ChatErrorEvent {
    ChatErrorEvent {
        code: "CHAT_STREAM_ERROR".to_string(),
        stage: stage.to_string(),
        retryable,
        trace_id: trace_id.to_string(),
        message: message.to_string(),
    }
}
