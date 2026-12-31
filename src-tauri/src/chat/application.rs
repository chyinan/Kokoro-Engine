//! Application-owned chat turn execution.
mod cancellation;
mod content_review;
mod failure_reporting;
mod round_response;
mod tool_approval;

pub(super) use crate::actions::executor::wait_for_cancel_event;
use cancellation::TurnCancellationGuard;
pub use cancellation::TurnCancellationState;
pub(crate) use cancellation::{cancel_chat_turn_inner, TURN_CANCELLED_BY_USER_MESSAGE};
use failure_reporting::{build_chat_error_event, emit_and_persist_failure_event};
use round_response::{parse_round_response, RoundResponse};
pub use tool_approval::PendingToolApprovalState;
pub(crate) use tool_approval::{approve_tool_approval_inner, reject_tool_approval_inner};
use tool_approval::{
    emit_tool_trace_event, tool_error_payload, tool_success_payload,
    wait_for_tool_approval_and_execute, ToolApprovalExecutionContext,
};

use super::events::{ChatEvent, ChatEvents};
use super::runtime::ChatRuntimeState;
use crate::actions::executor::{
    action_result_is_success, assistant_tool_call_metadata_value,
    execute_tool_calls_with_cancellation, tool_metadata_value, ToolExecutionScope,
};
use crate::actions::registry::ActionServices;
use crate::actions::tool_settings::ToolSettings;
use crate::actions::{
    build_tool_audit_event, builtin_tool_id, ActionRegistry, PermissionDecision, ToolAuditInput,
    ToolCancellationError,
};
use crate::ai::context::AIOrchestrator;
use crate::ai::context::Message;
use crate::ai::memory_event_ingress::{
    select_memory_ingress_decision, should_use_structured_extraction, MemoryEventIngressOptions,
};
use crate::characters::activation::ActivationCoordinator;
use crate::chat::event_payloads::{
    ChatEventScope, ChatFailure, ChatFinishStatus, ChatTurnAcknowledgedEvent, ChatTurnBoundEvent,
    ChatTurnDeltaEvent, ChatTurnFinishEvent, ChatTurnStartEvent, ChatTurnTextCompleteEvent,
    ChatTurnTranslationEvent, ChatTypingEvent, ChatWarningEvent, CueEvent,
};
use crate::chat::persistence::{
    self, ConversationTarget, HistoryReplacement, MessageWrite, PendingChatSave, PendingUserSave,
};
use crate::chat::retry::{FailureRetry, Regeneration, RegenerationPlan, ReplyRegeneration};
use crate::chat::tags::{
    merge_continuation_text, parse_tool_call_tags, strip_leaked_tags, strip_leaked_tool_results,
    strip_translate_tags,
};
use crate::error::{ChatErrorEvent, KokoroError};
use crate::hooks::types::HookModifyPolicy;
use crate::hooks::{
    BeforeLlmRequestMessage, BeforeLlmRequestPayload, ChatHookPayload, HookEvent, HookPayload,
    HookRuntime,
};
use crate::imagegen::ImageGenService;
use crate::imagegen::WindowSizeState;
use crate::lifecycle::{TaskScope, TaskStage};
use crate::live2d::Live2dStore;
use crate::llm::messages::{
    assistant_tool_calls_message, extract_message_text, history_message_to_llm_chat_message,
    render_vision_context_user_message, replace_user_message_with_images, system_message,
    tool_result_message, user_text_message,
};
use crate::llm::provider::LlmChatMessage;
use crate::llm::service::LlmService;
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock};
use uuid::Uuid;

fn timeout_from_seconds(name: &str, fallback: u64) -> std::time::Duration {
    let seconds = std::env::var(name)
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(fallback);
    std::time::Duration::from_secs(seconds)
}

pub(super) fn stream_first_chunk_timeout() -> std::time::Duration {
    timeout_from_seconds("KOKORO_LLM_FIRST_CHUNK_TIMEOUT_SECS", 90)
}

pub(super) fn stream_chunk_idle_timeout() -> std::time::Duration {
    timeout_from_seconds("KOKORO_LLM_CHUNK_IDLE_TIMEOUT_SECS", 60)
}

fn tool_execution_timeout() -> std::time::Duration {
    timeout_from_seconds("KOKORO_TOOL_EXECUTION_TIMEOUT_SECS", 60)
}

fn chat_turn_preparation_timeout() -> std::time::Duration {
    timeout_from_seconds("KOKORO_CHAT_PREPARATION_TIMEOUT_SECS", 60)
}

fn chat_hook_execution_timeout() -> std::time::Duration {
    timeout_from_seconds("KOKORO_CHAT_HOOK_TIMEOUT_SECS", 15)
}

fn chat_fallback_execution_timeout() -> std::time::Duration {
    if let Ok(ms) = std::env::var("KOKORO_CHAT_FALLBACK_TIMEOUT_MS") {
        if let Ok(val) = ms.parse::<u64>() {
            return std::time::Duration::from_millis(val);
        }
    }
    timeout_from_seconds("KOKORO_CHAT_FALLBACK_TIMEOUT_SECS", 15)
}

#[derive(Debug, PartialEq, Eq)]
pub enum StreamPollResult<T> {
    Item(T),
    Cancelled,
    TimedOut(String),
    StreamEnded,
}

pub async fn poll_stream_with_cancellation_and_timeout<S, T>(
    stream: &mut S,
    cancel_rx: &mut Option<tokio::sync::watch::Receiver<bool>>,
    timeout_duration: std::time::Duration,
) -> StreamPollResult<T>
where
    S: futures::Stream<Item = T> + Unpin,
{
    tokio::select! {
        biased;
        _ = wait_for_cancel_event(cancel_rx) => {
            StreamPollResult::Cancelled
        }
        _ = tokio::time::sleep(timeout_duration) => {
            StreamPollResult::TimedOut(format!("timeout after {}s", timeout_duration.as_secs()))
        }
        item = stream.next() => {
            match item {
                Some(val) => StreamPollResult::Item(val),
                None => StreamPollResult::StreamEnded,
            }
        }
    }
}

async fn ensure_turn_not_cancelled(
    state: &TurnCancellationState,
    turn_id: &str,
) -> Result<(), String> {
    state.ensure_turn_not_cancelled(turn_id).await
}

async fn build_turn_delta_payload_if_not_cancelled(
    state: &TurnCancellationState,
    turn_id: &str,
    delta: String,
    client_request_id: Option<&str>,
) -> Result<ChatTurnDeltaEvent, String> {
    state.ensure_turn_not_cancelled(turn_id).await?;
    Ok(ChatTurnDeltaEvent {
        scope: ChatEventScope {
            client_request_id: client_request_id.map(|id| Some(id.to_owned())),
            ..Default::default()
        },
        turn_id: turn_id.to_owned(),
        delta,
    })
}

fn is_turn_cancelled_error_message(message: &str) -> bool {
    message == TURN_CANCELLED_BY_USER_MESSAGE
}

#[allow(clippy::too_many_arguments)]
async fn save_visible_draft(
    state: &AIOrchestrator,
    character_id: &str,
    conversation_id: &str,
    turn_id: &str,
    row_id: Option<i64>,
    text: &str,
    scope: &crate::chat::ownership::MemoryWriteScope,
    replacement: Option<&mut HistoryReplacement>,
) -> Option<i64> {
    let _selection = state.selection.conversation_switch_lock.lock().await;
    if !scope.owner_is_current() {
        return row_id;
    }
    let target = ConversationTarget {
        require_character: false,
        character_id: character_id.into(),
        conversation_id: conversation_id.into(),
        create: false,
    };
    let saved = if let Some(replacement) = replacement {
        persistence::save_draft_at_revision(
            &state.db,
            &target,
            row_id,
            turn_id,
            text,
            Some(replacement.expected_revision),
        )
        .await
        .map(|(id, revision)| {
            // Only a successful write in our transaction advances this guard.
            // An unrelated change cannot be absorbed into a later replacement.
            replacement.expected_revision = revision;
            id
        })
    } else {
        persistence::save_draft(&state.db, &target, row_id, turn_id, text).await
    };
    match saved {
        Ok(id) => Some(id),
        // This is only an optional checkpoint. The final save still must succeed,
        // either by promoting this draft or inserting a final row when none exists.
        Err(_) => row_id,
    }
}

/// Best-effort cleanup of the cancelled turn's technical rows and optional draft.
async fn cleanup_turn_artifacts(
    state: &AIOrchestrator,
    conversation_id: &str,
    turn_id: &str,
    draft_row_id: Option<i64>,
) {
    match state
        .delete_turn_artifacts(conversation_id, turn_id, draft_row_id.as_slice())
        .await
    {
        Ok(deleted) => {
            tracing::info!(
                target: "chat",
                "[Chat] Cleaned up {} row(s) for turn {}",
                deleted,
                turn_id
            );
        }
        Err(error) => {
            tracing::error!(
                target: "chat",
                "[Chat] Failed to clean up turn {} artifacts: {}",
                turn_id,
                error
            );
        }
    }
}

struct PreparingWrite<'a>(&'a AtomicBool);

impl<'a> PreparingWrite<'a> {
    fn begin(active: &'a AtomicBool) -> Self {
        active.store(true, Ordering::Relaxed);
        Self(active)
    }
}

impl Drop for PreparingWrite<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Relaxed);
    }
}

/// Capability policy selected by trusted adapters, outside the serialized request.
#[derive(Debug, Clone, Copy, Serialize)]
pub(crate) enum ChatPolicy {
    Desktop,
    External {
        create_conversation: bool,
        image_output: bool,
        source: &'static str,
    },
}

impl ChatPolicy {
    pub(crate) fn is_desktop(self) -> bool {
        matches!(self, Self::Desktop)
    }

    fn allows_tool(self, tool_id: &str) -> bool {
        if let Self::External { image_output, .. } = self {
            return !matches!(
                tool_id,
                "builtin__capture_screen"
                    | "builtin__play_cue"
                    | "builtin__set_background"
                    | "builtin__send_notification"
            ) && (image_output || tool_id != "builtin__generate_image");
        }
        true
    }

    fn source(self) -> &'static str {
        match self {
            Self::Desktop => "chat",
            Self::External { source, .. } => source,
        }
    }

    fn emit(self, chat: &ChatService, event: ChatEvent) {
        chat.events.publish(self.is_desktop(), event);
    }
}

pub(crate) fn channel_id(namespace: &str, owner: &str, id: &str) -> String {
    crate::chat::persistence::external_identity(namespace, &[owner, id])
}

#[derive(Default, serde::Deserialize, serde::Serialize, Clone, specta::Type)]
pub struct ChatRequest {
    #[cfg(test)]
    #[serde(skip)]
    #[specta(skip)]
    pub(crate) assistant_commit_pause: Option<Arc<AssistantCommitPause>>,
    #[cfg(test)]
    #[serde(skip)]
    pub(crate) preparation_timeout: Option<std::time::Duration>,
    /// Resolved once by the trusted entry boundary; never accepted over IPC.
    #[serde(skip)]
    pub(crate) resolved_target: Option<ConversationTarget>,
    #[serde(skip)]
    pub(crate) memory_scope: Option<Arc<crate::chat::ownership::MemoryWriteScope>>,
    #[serde(skip)]
    pub(crate) admission_fingerprint: Option<String>,
    pub message: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub endpoint: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub allow_image_gen: Option<bool>,
    #[serde(default)]
    pub images: Option<Vec<String>>,
    /// Trusted adapters submit the original audio before admission. Include it in
    /// the request fingerprint, but never accept it through desktop IPC.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    #[specta(skip)]
    pub(crate) audio: Option<ChatAudioInput>,
    /// Original transport text, separate from fallible media preparation.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    #[specta(skip)]
    pub(crate) external_input_text: Option<String>,
    /// Compatibility identities calculated by trusted transport adapters only.
    #[serde(skip)]
    pub(crate) previous_request_ids: Vec<String>,
    /// Journal eviction may reload a committed reply, but must never regenerate
    /// an old request whose persisted history was subsequently deleted.
    #[serde(skip)]
    pub(crate) require_saved_external_reply: bool,
    /// Only the webhook adapter can opt into chat without a saved character.
    #[serde(skip)]
    #[specta(skip)]
    pub(crate) allow_implicit_webhook_default: bool,
    /// One-shot vision context, excluded from the journal and history previews.
    #[serde(default)]
    pub camera_frame: Option<String>,
    #[serde(default)]
    pub character_id: Option<String>,
    /// If true, the user instruction is hidden. Non-empty assistant replies may
    /// still be saved, while proactive no-op responses persist nothing.
    /// Used for touch interactions and proactive triggers where the instruction shouldn't appear in chat.
    #[serde(default)]
    pub hidden: bool,
    /// Optional caller correlation echoed on turn lifecycle events.
    #[serde(default)]
    pub client_request_id: Option<String>,
    /// If true, this turn is regenerating an assistant reply for the last user message.
    #[serde(default)]
    pub regenerate: bool,
    /// Validate and truncate the failed turn under this request's execution guard.
    #[serde(default)]
    pub retry_failure: Option<FailureRetry>,
    /// Validate and replace a saved assistant reply under the same execution guard.
    #[serde(default)]
    pub regenerate_reply: Option<ReplyRegeneration>,
    /// Optional target conversation ID. If specified, backend strictly validates that this request
    /// belongs to this conversation; if unspecified, it binds to the active conversation at entry.
    #[serde(default)]
    pub conversation_id: Option<String>,
    #[serde(default)]
    pub conversation_generation: Option<u64>,
}

#[cfg(test)]
#[derive(Debug, Default)]
pub(crate) struct AssistantCommitPause {
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

impl ChatRequest {
    pub(crate) fn fingerprint(&self, policy: ChatPolicy) -> Result<String, String> {
        if let Some(fingerprint) = &self.admission_fingerprint {
            return Ok(fingerprint.clone());
        }
        use sha2::{Digest, Sha256};
        let value = if policy.is_desktop() {
            serde_json::to_value((self, policy))
        } else {
            serde_json::to_value((
                policy.source(),
                &self.character_id,
                &self.client_request_id,
                self.external_input_text.as_ref().unwrap_or(&self.message),
                &self.audio,
                if self.external_input_text.is_some() {
                    None
                } else {
                    self.images.as_ref()
                },
            ))
        };
        Ok(format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&value.map_err(|e| e.to_string())?).map_err(|e| e.to_string())?
            )
        ))
    }
}

#[derive(Clone)]
pub(crate) struct ChatAudioInput {
    pub data: Vec<u8>,
    pub format: String,
}

impl Serialize for ChatAudioInput {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use sha2::{Digest, Sha256};
        // Do not expand or retain multi-megabyte audio in JSON while hashing a
        // request. The original bytes live only in the pending worker input.
        (&self.format, format!("{:x}", Sha256::digest(&self.data))).serialize(serializer)
    }
}

fn tool_completion_notice_from_catalog(catalog: &str) -> Result<String, KokoroError> {
    let read_notice = |json: &str| {
        let catalog: serde_json::Value = serde_json::from_str(json).ok()?;
        catalog["chat"]["tool_only_completion"]
            .as_str()
            .filter(|notice| !notice.trim().is_empty())
            .map(str::to_owned)
    };
    // A missing translation must not panic after tools have already executed.
    read_notice(catalog)
        .or_else(|| read_notice(include_str!(concat!(env!("OUT_DIR"), "/native-en.json"))))
        .ok_or_else(|| KokoroError::Llm("Tool completion notice unavailable".into()))
}

fn tool_only_completion_notice(language: &str) -> Result<String, KokoroError> {
    let catalog = match language.trim().to_lowercase().as_str() {
        "zh" | "zh-cn" | "中文" | "简体中文" => {
            include_str!(concat!(env!("OUT_DIR"), "/native-zh.json"))
        }
        "zh-tw" | "zh-hk" | "繁體中文" => {
            include_str!(concat!(env!("OUT_DIR"), "/native-zh-TW.json"))
        }
        "ja" | "ja-jp" | "日本語" => include_str!(concat!(env!("OUT_DIR"), "/native-ja.json")),
        "ko" | "ko-kr" | "한국어" => include_str!(concat!(env!("OUT_DIR"), "/native-ko.json")),
        "ru" | "ru-ru" | "русский" => {
            include_str!(concat!(env!("OUT_DIR"), "/native-ru.json"))
        }
        _ => include_str!(concat!(env!("OUT_DIR"), "/native-en.json")),
    };
    tool_completion_notice_from_catalog(catalog)
}

#[derive(Default, Serialize, Deserialize, Debug, Clone, PartialEq, Eq, specta::Type)]
pub struct StreamChatResponse {
    #[serde(skip)]
    pub(crate) speech_snapshot: Option<Arc<crate::tts::manager::TtsExecutionSnapshot>>,
    #[serde(default)]
    pub text: String,
    pub conversation_id: String,
    #[serde(default)]
    pub user_message_id: Option<i64>,
    #[serde(default)]
    pub assistant_message_id: Option<i64>,
    #[serde(default)]
    pub client_request_id: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(skip)]
    pub(crate) translation: Option<String>,
    #[serde(skip)]
    pub(crate) images: Vec<ChatImage>,
    #[serde(skip)]
    pub(crate) output_warnings: Vec<String>,
    #[serde(skip)]
    pub(crate) external_media: persistence::ExternalReplyMedia,
    #[serde(skip)]
    pub(crate) newly_committed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ChatImage {
    pub prompt: String,
    pub path: String,
}

fn build_chat_hook_payload(
    conversation_id: Option<String>,
    character_id: &str,
    turn_id: Option<String>,
    message: Option<String>,
    response: Option<String>,
    tool_round: Option<usize>,
    hidden: bool,
) -> HookPayload {
    HookPayload::Chat(ChatHookPayload {
        conversation_id,
        character_id: character_id.to_string(),
        turn_id,
        message,
        response,
        tool_round,
        hidden,
    })
}

fn vision_context_metadata_value(
    observation: &crate::vision::context::VisionObservation,
) -> serde_json::Value {
    serde_json::json!({
        "type": "vision_observation",
        "observation_id": observation.id,
        "captured_at": observation.captured_at.to_rfc3339(),
        "analyzed_at": observation.analyzed_at.to_rfc3339(),
        "source": observation.source.as_str(),
    })
}

fn insert_vision_context_before_latest_user(
    client_messages: &mut Vec<LlmChatMessage>,
    observation: &crate::vision::context::VisionObservation,
) {
    let metadata = vision_context_metadata_value(observation);
    let rendered = plain_llm_message(render_vision_context_user_message(
        &observation.summary,
        Some(&metadata),
    ));
    let index = client_messages
        .iter()
        .rposition(|message| crate::llm::messages::is_user_message(&message.message))
        .unwrap_or(client_messages.len());
    client_messages.insert(index, rendered);
}

fn vision_context_write(
    observation: &crate::vision::context::VisionObservation,
    turn_id: &str,
) -> MessageWrite {
    let mut metadata = vision_context_metadata_value(observation);
    metadata["turn_id"] = serde_json::Value::String(turn_id.to_string());
    MessageWrite::new(
        "context",
        observation.summary.clone(),
        Some(metadata.to_string()),
    )
    .with_save_id(format!("{turn_id}:vision"))
}

fn is_proactive_noop_response(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed.is_empty() || trimmed.eq_ignore_ascii_case("PASS")
}

fn build_before_llm_request_payload(
    conversation_id: Option<String>,
    character_id: &str,
    turn_id: Option<String>,
    request_message: String,
    hidden: bool,
    prompt_messages: &[Message],
) -> BeforeLlmRequestPayload {
    BeforeLlmRequestPayload {
        conversation_id,
        character_id: character_id.to_string(),
        turn_id,
        hidden,
        request_message,
        messages: prompt_messages
            .iter()
            .map(|message| BeforeLlmRequestMessage {
                role: message.role.clone(),
                content: message.content.clone(),
            })
            .collect(),
    }
}

fn apply_before_llm_request_payload(
    payload: BeforeLlmRequestPayload,
    original_prompt_messages: &[Message],
) -> Result<(String, Vec<LlmChatMessage>), String> {
    let request_message = payload.request_message;
    let messages = payload
        .messages
        .into_iter()
        .enumerate()
        .map(|(index, message)| {
            let metadata = original_prompt_messages
                .get(index)
                .filter(|original| original.role == message.role)
                .and_then(|original| original.metadata.as_ref());
            history_message_to_llm_chat_message(&message.role, message.content, metadata)
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok((request_message, messages))
}

#[cfg(test)]
fn build_effective_before_llm_request(
    conversation_id: Option<String>,
    character_id: &str,
    turn_id: Option<String>,
    request_message: String,
    hidden: bool,
    prompt_messages: &[Message],
) -> Result<(String, Vec<LlmChatMessage>), String> {
    let payload = build_before_llm_request_payload(
        conversation_id,
        character_id,
        turn_id,
        request_message,
        hidden,
        prompt_messages,
    );
    apply_before_llm_request_payload(payload, prompt_messages)
}

#[cfg(debug_assertions)]
fn debug_log_llm_messages(
    label: &str,
    messages: &[async_openai::types::chat::ChatCompletionRequestMessage],
) {
    tracing::info!(target: "llm", "[LLM/Debug] {} ({} messages)", label, messages.len());
    for (index, message) in messages.iter().enumerate() {
        let role = match message {
            async_openai::types::chat::ChatCompletionRequestMessage::Developer(_) => "developer",
            async_openai::types::chat::ChatCompletionRequestMessage::System(_) => "system",
            async_openai::types::chat::ChatCompletionRequestMessage::User(_) => "user",
            async_openai::types::chat::ChatCompletionRequestMessage::Assistant(_) => "assistant",
            async_openai::types::chat::ChatCompletionRequestMessage::Tool(_) => "tool",
            async_openai::types::chat::ChatCompletionRequestMessage::Function(_) => "function",
        };
        let text = extract_message_text(message);
        let compact = text.replace('\n', "\\n");
        let preview = if compact.chars().count() > 300 {
            format!("{}...", compact.chars().take(300).collect::<String>())
        } else {
            compact
        };
        tracing::info!(target: "llm", "[LLM/Debug]   #{} role={} text={}", index, role, preview);
    }
}

#[cfg(debug_assertions)]
fn debug_log_rich_llm_messages(label: &str, messages: &[LlmChatMessage]) {
    let plain_messages = messages
        .iter()
        .map(|message| message.message.clone())
        .collect::<Vec<_>>();
    debug_log_llm_messages(label, &plain_messages);
}

fn plain_llm_message(
    message: async_openai::types::chat::ChatCompletionRequestMessage,
) -> LlmChatMessage {
    message.into()
}

#[inline]
pub(crate) fn should_insert_user_message_for_request(
    hidden: bool,
    regenerate: bool,
    has_trailing_user_message: bool,
) -> bool {
    if hidden {
        return false;
    }
    if regenerate {
        !has_trailing_user_message
    } else {
        true
    }
}

pub(crate) async fn resolve_trailing_visible_user_message(
    db: &sqlx::SqlitePool,
    conversation_id: &str,
) -> Result<Option<(i64, String)>, sqlx::Error> {
    let rows = sqlx::query_as::<_, (i64, String, String, Option<String>)>(
        "SELECT id, role, content, metadata FROM conversation_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 50"
    )
    .bind(conversation_id)
    .fetch_all(db)
    .await?;

    for (id, role, content, metadata) in rows {
        if !crate::chat::tags::is_visible_message_raw(&role, metadata.as_deref()) {
            continue;
        }

        if role == "user" {
            return Ok(Some((id, content)));
        } else {
            return Ok(None);
        }
    }
    Ok(None)
}

pub(crate) fn ensure_client_request_id(client_request_id: &mut Option<String>) {
    if client_request_id
        .as_ref()
        .map(|s| s.trim().is_empty())
        .unwrap_or(true)
    {
        *client_request_id = Some(format!("req_backend_{}", uuid::Uuid::new_v4()));
    }
}

pub(crate) fn resolve_turn_user_message_id(
    hidden: bool,
    trailing_visible_user: Option<i64>,
) -> Option<i64> {
    if hidden {
        None
    } else {
        trailing_visible_user
    }
}

#[derive(Debug, PartialEq, Eq, serde::Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ChatDraftSubmissionStatus {
    Pending,
    Persisted,
    Unsent,
}

pub(crate) async fn recover_chat_draft_submission_inner(
    db: &sqlx::SqlitePool,
    runtime: &crate::chat::runtime::ChatRuntimeState,
    character_id: &str,
    client_request_id: &str,
) -> Result<ChatDraftSubmissionStatus, KokoroError> {
    if runtime.turn_scope(client_request_id).is_some_and(|turn| {
        turn.character_id.as_deref() == Some(character_id) && turn.user_save_failed
    }) {
        return Ok(ChatDraftSubmissionStatus::Unsent);
    }
    let pending = runtime.recover_draft_admission(character_id, client_request_id);
    let persisted: bool = sqlx::query_scalar(
        "SELECT EXISTS (
            SELECT 1 FROM conversation_messages AS message
            JOIN conversations AS conversation ON conversation.id = message.conversation_id
            WHERE conversation.character_id = ? AND message.role = 'user' AND message.metadata IS NOT NULL
              AND (CASE WHEN json_valid(message.metadata)
                        THEN json_extract(message.metadata, '$.client_request_id') END) = ?
        )",
    )
    .bind(character_id)
    .bind(client_request_id)
    .fetch_one(db)
    .await?;
    Ok(if persisted {
        ChatDraftSubmissionStatus::Persisted
    } else if pending {
        ChatDraftSubmissionStatus::Pending
    } else {
        ChatDraftSubmissionStatus::Unsent
    })
}

// ── Stream Chat Command ────────────────────────────────────

#[cfg(test)]
pub(super) async fn external_request_exists(
    db: &sqlx::SqlitePool,
    source: &str,
    request_id: &str,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM conversation_messages
         WHERE role = 'user' AND metadata IS NOT NULL
           AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.client_request_id') END = ?
           AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.source') END = ?)",
    )
    .bind(request_id)
    .bind(source)
    .fetch_one(db)
    .await
}

async fn validate_conversation_character_id(
    db: &sqlx::SqlitePool,
    conversation_id: &str,
    character_id: &str,
) -> Result<(), KokoroError> {
    let owner =
        sqlx::query_scalar::<_, String>("SELECT character_id FROM conversations WHERE id = ?")
            .bind(conversation_id)
            .fetch_optional(db)
            .await
            .map_err(|error| KokoroError::Database(format!("{error:#}")))?;

    if owner.as_deref() != Some(character_id) {
        return Err(KokoroError::Validation(
            "Conversation is not available for this character".to_string(),
        ));
    }

    Ok(())
}

struct PreparedChatTurn {
    prompt_snapshot: crate::chat::ownership::PromptSnapshot,
    speech: Option<crate::characters::activation::ResolvedTts>,
    speech_snapshot: Option<Arc<crate::tts::manager::TtsExecutionSnapshot>>,
    char_id: String,
    conversation_id: Option<String>,
    user_message_id: Option<i64>,
    bound_generation: u64,
    memory_epoch: u64,
    regeneration: Option<RegenerationPlan>,
    selected_vision_observation: Option<crate::vision::context::VisionObservation>,
    prompt_messages: Vec<crate::ai::context::Message>,
    llm_config: crate::llm::llm_config::LlmConfig,
    chat_provider: std::sync::Arc<dyn crate::llm::provider::LlmProvider>,
    effective_provider_id: String,
    native_tools_enabled: bool,
    native_tools: Vec<crate::llm::provider::LlmToolDefinition>,
    system_provider: std::sync::Arc<dyn crate::llm::provider::LlmProvider>,
    memory_target_language: String,
    external_turn: Option<persistence::ExternalTurn>,
}

/// Compatibility lives here: UI defaults are read once, before journal admission.
async fn resolve_request_scope(
    state: &AIOrchestrator,
    request: &mut ChatRequest,
    policy: ChatPolicy,
) -> Result<(), KokoroError> {
    if request.resolved_target.is_some() {
        return Ok(());
    }
    ensure_client_request_id(&mut request.client_request_id);
    request.admission_fingerprint = Some(request.fingerprint(policy).map_err(KokoroError::Chat)?);
    let _activation = state.enter_chat_turn().map_err(KokoroError::Chat)?;
    let _selection = state.selection.conversation_switch_lock.lock().await;
    let selected_character = state.get_character_id().await;
    let character = request
        .character_id
        .clone()
        .or_else(|| policy.is_desktop().then_some(selected_character.clone()))
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(|| KokoroError::Validation("Chat character is missing".into()))?;
    if policy.is_desktop()
        && (character != selected_character
            || request
                .conversation_generation
                .is_some_and(|generation| generation != state.current_conversation_generation()))
    {
        return Err(KokoroError::Validation(
            "Desktop selection changed before admission".into(),
        ));
    }
    let character_exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM characters WHERE id=?)")
            .bind(&character)
            .fetch_one(&state.db)
            .await?;
    let allow_missing_character = request.allow_implicit_webhook_default
        && policy.source() == "webhook"
        && character == crate::ai::context::DEFAULT_CHARACTER_ID;
    if !character_exists && !allow_missing_character {
        return Err(KokoroError::Validation(
            "Chat character no longer exists".into(),
        ));
    }
    let mut conversation = request.conversation_id.clone();
    if policy.is_desktop() && conversation.is_none() {
        conversation = state.selection.current_conversation_id.lock().await.clone();
    }
    if !policy.is_desktop() {
        let saved = persistence::saved_external_conversation_id(
            &state.db,
            &character,
            request.client_request_id.as_deref().unwrap(),
        )
        .await?;
        if saved.is_some() {
            conversation = saved;
        }
    }
    let conversation = conversation
        .or_else(|| policy.is_desktop().then(|| Uuid::new_v4().to_string()))
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(|| KokoroError::Validation("Chat conversation is missing".into()))?;
    let owner: Option<String> =
        sqlx::query_scalar("SELECT character_id FROM conversations WHERE id=?")
            .bind(&conversation)
            .fetch_optional(&state.db)
            .await?;
    let create = owner.is_none();
    if let Some(owner) = owner {
        if owner != character {
            return Err(KokoroError::Validation(
                "Conversation is not available for this character".into(),
            ));
        }
    } else if request.conversation_id.is_some()
        && (policy.is_desktop()
            || matches!(
                policy,
                ChatPolicy::External {
                    create_conversation: false,
                    ..
                }
            ))
    {
        return Err(KokoroError::Validation(
            "Chat conversation no longer exists".into(),
        ));
    }
    let target = ConversationTarget {
        require_character: character_exists,
        character_id: character.clone(),
        conversation_id: conversation.clone(),
        create,
    };
    crate::chat::ownership::TurnIdentity::new(
        &character,
        &conversation,
        request.client_request_id.as_deref().unwrap(),
    )?;
    request.character_id = Some(character);
    request.conversation_id = Some(conversation);
    if policy.is_desktop() {
        request.conversation_generation = Some(state.current_conversation_generation());
    }
    let mut memory_scope = state.memory_write_scope(
        &target.character_id,
        &target.conversation_id,
        request.client_request_id.as_deref().unwrap(),
        state.external_memory.epoch(),
    );
    // A hidden turn may run role-memory tools before its first message commit.
    // Grant absence only for the target just validated under this selection lock.
    Arc::get_mut(&mut memory_scope)
        .unwrap()
        .allow_reserved_conversation = target.create && target.require_character;
    request.memory_scope = Some(memory_scope);
    request.resolved_target = Some(target);
    Ok(())
}

#[derive(Clone)]
pub(crate) struct ChatService {
    dependencies: Arc<ChatDependencies>,
    events: ChatEvents,
    work: TaskScope,
}

impl ChatService {
    pub(crate) fn new(dependencies: ChatDependencies, events: ChatEvents) -> Self {
        let work = dependencies.state.lifecycle.scope(TaskStage::Work, "chat");
        Self {
            dependencies: Arc::new(dependencies),
            events,
            work,
        }
    }

    #[cfg(test)]
    pub(crate) async fn for_test(
        state: Arc<AIOrchestrator>,
        llm: LlmService,
        app_data: &Path,
    ) -> Self {
        Self::for_test_with_registry(
            state,
            llm,
            app_data,
            ActionRegistry::new(),
            Arc::new(ChatRuntimeState::default()),
        )
        .await
    }

    #[cfg(test)]
    pub(crate) async fn for_test_with_registry(
        state: Arc<AIOrchestrator>,
        llm: LlmService,
        app_data: &Path,
        registry: ActionRegistry,
        runtime: Arc<ChatRuntimeState>,
    ) -> Self {
        let events = ChatEvents {
            runtime,
            desktop: None,
            mods: None,
        };
        let imagegen = ImageGenService::init_from_config(&Default::default()).await;
        let vision = crate::vision::watcher::VisionWatcher::new(Default::default());
        let live2d = Arc::new(Live2dStore::new(app_data.to_path_buf()));
        let window_size = WindowSizeState::default();
        let actions = Arc::new(ActionServices {
            state: Some(state.clone()),
            vision: vision.clone(),
            capture_screen: |_| Err("No screen capture in the chat fixture".into()),
            imagegen: Some(imagegen.clone()),
            window_size: Some(window_size.clone()),
            live2d: live2d.clone(),
            events: events.clone(),
            notification: None,
        });
        Self::new(
            ChatDependencies {
                state,
                imagegen,
                llm,
                registry: Arc::new(RwLock::new(registry)),
                tool_settings: Arc::new(RwLock::new(ToolSettings::default())),
                approval: Arc::new(PendingToolApprovalState::new()),
                cancellation: Arc::new(TurnCancellationState::new()),
                vision,
                window_size,
                vision_server: Arc::new(Mutex::new(crate::vision::server::VisionServer::new(
                    app_data,
                ))),
                hooks: None,
                activation: ActivationCoordinator::default(),
                package_root: app_data.join("characters"),
                live2d,
                tts: None,
                stt: None,
                actions,
            },
            events,
        )
    }

    pub(crate) async fn cancel(
        &self,
        turn_id: String,
        reason: Option<String>,
    ) -> Result<(), String> {
        cancel_and_wait(
            turn_id,
            reason,
            &self.events.runtime,
            self.dependencies.cancellation.clone(),
            &self.dependencies.approval,
        )
        .await
    }

    fn speak_completed_turn(
        &self,
        request_id: String,
        turn_id: String,
        text: String,
        speech: crate::characters::activation::ResolvedTts,
        snapshot: Option<Arc<crate::tts::manager::TtsExecutionSnapshot>>,
    ) {
        super::runtime::speak_completed_turn(
            self.dependencies.state.clone(),
            self.events.clone(),
            self.dependencies.tts.clone(),
            self.dependencies.hooks.clone(),
            request_id,
            turn_id,
            text,
            speech,
            snapshot,
        );
    }

    pub(crate) async fn submit(
        &self,
        request: ChatRequest,
        policy: ChatPolicy,
    ) -> Result<StreamChatResponse, KokoroError> {
        let chat = self.clone();
        let mut task = self
            .work
            .spawn_durable("turn", async move {
                chat.submit_admitted(request, policy).await
            })
            .map_err(|_| chat_stopping())?;
        task.join()
            .await
            .map_err(|error| KokoroError::Chat(error.to_string()))?
    }

    async fn submit_admitted(
        &self,
        mut request: ChatRequest,
        policy: ChatPolicy,
    ) -> Result<StreamChatResponse, KokoroError> {
        if crate::distribution::RESTRICT_EXPLICIT_CONTENT {
            persistence::validate_user_input(&request.message)?;
            crate::moderation::check_text(&request.message)?;
            if let Some(text) = &request.external_input_text {
                crate::moderation::check_text(text)?;
            }
        }
        // Own the gate through journal completion, including before the worker is
        // polled. Import must not invalidate a turn which can still write or finish.
        let database_operation_guard =
            crate::ai::context::try_acquire_database_operation_read_guard()
                .map_err(|error| KokoroError::Chat(error.into()))?;
        if policy.is_desktop() {
            if let Some(outcome) = self
                .events
                .runtime
                .desktop_replay(&request)
                .map_err(KokoroError::Chat)?
            {
                let mut response = wait_chat_outcome(outcome).await?;
                response.newly_committed = false;
                return Ok(response);
            }
        }
        let shutdown = self.work.token();
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => return Err(chat_stopping()),
            result = resolve_request_scope(&self.dependencies.state, &mut request, policy) => result?,
        }
        let request_id = request.client_request_id.clone().unwrap();
        let reviewed_images = tokio::select! {
            biased;
            _ = shutdown.cancelled() => return Err(chat_stopping()),
            result = content_review::review_input(&request, policy, &self.dependencies) => result?,
        };
        let runtime = &self.events.runtime;
        let (created, outcome, replay_only) = runtime
            .begin_with_policy(&request, policy)
            .map_err(KokoroError::Chat)?;
        request.require_saved_external_reply = replay_only;
        if created {
            if let Some(images) = reviewed_images {
                request.images = Some(images);
            }
            run_chat_worker(self.clone(), request_id, request, policy, None).await;
        }
        drop(database_operation_guard);
        let mut response = wait_chat_outcome(outcome).await?;
        if !created {
            response.newly_committed = false;
        }
        Ok(response)
    }
}

fn chat_stopping() -> KokoroError {
    KokoroError::Chat("chat_shutting_down: The application is shutting down".into())
}

pub(crate) async fn cancel_and_wait(
    turn_id: String,
    reason: Option<String>,
    runtime: &ChatRuntimeState,
    cancellation: Arc<TurnCancellationState>,
    approval: &PendingToolApprovalState,
) -> Result<(), String> {
    let outcome = runtime.outcome(&turn_id);
    cancel_chat_turn_inner(turn_id, reason, cancellation, approval).await?;
    if let Some(mut outcome) = outcome {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                if outcome.borrow().is_some() {
                    return Ok::<(), String>(());
                }
                outcome
                    .changed()
                    .await
                    .map_err(|_| "chat worker stopped".to_owned())?;
            }
        })
        .await
        .map_err(|_| {
            "chat_cancel_pending: cleanup is still running; retry after the terminal state"
                .to_owned()
        })??;
    }
    Ok(())
}

async fn wait_chat_outcome(
    mut outcome: tokio::sync::watch::Receiver<Option<Result<StreamChatResponse, KokoroError>>>,
) -> Result<StreamChatResponse, KokoroError> {
    loop {
        if let Some(result) = outcome.borrow().clone() {
            return result;
        }
        outcome
            .changed()
            .await
            .map_err(|_| KokoroError::Chat("chat worker stopped".into()))?;
    }
}

async fn run_chat_worker(
    chat: ChatService,
    request_id: String,
    request: ChatRequest,
    policy: ChatPolicy,
    pending_user_save: Option<Box<PendingUserSave>>,
) {
    // Catch panics as an explicit terminal error, so reconnect never leaves
    // a request permanently pending after a worker failure.
    let runtime = &chat.events.runtime;
    let execution = execute_chat_with_pending(&chat, request, policy, pending_user_save);
    let execution = futures::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(execution));
    tokio::pin!(execution);
    let shutdown = chat.work.token();
    let execution = tokio::select! {
        biased;
        _ = shutdown.cancelled() => {
            let _ = chat.dependencies.cancellation.cancel_turn(
                &request_id,
                Some("application shutdown".into()),
            ).await;
            execution.await
        }
        result = &mut execution => result,
    }
    .unwrap_or_else(|_| Err(KokoroError::Chat("chat worker panicked".into())));
    let mut result = match execution {
        Err(KokoroError::Chat(ref message)) if is_turn_cancelled_error_message(message) => runtime
            .cancelled_response(&request_id)
            .ok_or_else(|| KokoroError::Chat(message.clone())),
        other => other,
    };
    if let Ok(response) = &mut result {
        if response.status.as_deref() != Some("cancelled") {
            if let Some(text) = runtime.turn_text(&request_id) {
                response.text = text;
            }
        }
    }
    let failure = match &result {
        Err(KokoroError::ContentBlocked(message)) => {
            Some((KokoroError::CONTENT_BLOCKED_CODE, "moderation", message))
        }
        Err(KokoroError::ChatPersistence(message)) => {
            Some((KokoroError::CHAT_PERSISTENCE_CODE, "persistence", message))
        }
        _ => None,
    };
    if let Some((code, stage, message)) = failure {
        if let Some(scope) = runtime.turn_scope(&request_id) {
            let failure = ChatErrorEvent {
                code: code.into(),
                stage: stage.into(),
                retryable: false,
                trace_id: scope.turn_id.clone().unwrap_or_else(|| request_id.clone()),
                message: message.clone(),
            }
            .into_failure_event(
                scope.conversation_id.clone(),
                scope.turn_id.clone(),
                scope.character_id,
                None,
            );
            policy.emit(&chat, ChatEvent::Failure(ChatFailure(failure)));
            policy.emit(
                &chat,
                ChatEvent::Finished(ChatTurnFinishEvent {
                    scope: ChatEventScope {
                        client_request_id: Some(Some(request_id.to_owned())),
                        conversation_id: Some(scope.conversation_id.clone()),
                        ..Default::default()
                    },
                    turn_id: scope.turn_id.clone(),
                    status: ChatFinishStatus::Error,
                    stage: Some(stage.to_owned()),
                    code: Some(code.to_owned()),
                    assistant_message_id: None,
                    text: None,
                }),
            );
        }
    }
    if let Some(snapshot) = runtime.complete(&request_id, result) {
        chat.events.notify(ChatEvent::RuntimeChanged(snapshot));
    }
}

impl ChatService {
    pub(crate) async fn retry_chat_persistence(
        &self,
        client_request_id: String,
    ) -> Result<StreamChatResponse, KokoroError> {
        let chat = self.clone();
        let mut task = self
            .work
            .spawn_durable("persistence retry", async move {
                let runtime = &chat.events.runtime;
                let _retry = runtime.lock_save_retry().await;
                let _database_guard =
                    crate::ai::context::try_acquire_database_operation_read_guard()
                        .map_err(|error| KokoroError::Chat(error.into()))?;
                let state = &chat.dependencies.state;
                let pending = match runtime.save_retry(&client_request_id)? {
                    crate::chat::runtime::SaveRetry::Saved(response) => return Ok(*response),
                    crate::chat::runtime::SaveRetry::Pending(pending) => pending,
                    crate::chat::runtime::SaveRetry::InFlight(outcome) => {
                        drop(_retry);
                        return wait_chat_outcome(outcome).await;
                    }
                    crate::chat::runtime::SaveRetry::User(pending) => {
                        if state.is_chat_busy() {
                            return Err(KokoroError::Chat(
                                "chat_turn_busy: A chat turn is already in progress".into(),
                            ));
                        }
                        let snapshot = runtime
                            .start_user_save_retry(&client_request_id)
                            .ok_or_else(|| {
                                KokoroError::Validation(
                                    "No failed chat save is available to retry".into(),
                                )
                            })?;
                        let outcome = runtime
                            .outcome(&client_request_id)
                            .expect("the retried turn is active");
                        chat.events.notify(ChatEvent::RuntimeChanged(snapshot));
                        drop(_retry);
                        let request = pending.request.clone();
                        run_chat_worker(
                            chat.clone(),
                            client_request_id,
                            request,
                            ChatPolicy::Desktop,
                            Some(pending),
                        )
                        .await;
                        return wait_chat_outcome(outcome).await;
                    }
                };
                let _chat_guard = state.enter_chat_turn().map_err(KokoroError::Chat)?;
                let _execution = state
                    .try_acquire_chat_turn(&client_request_id)
                    .await
                    .map_err(KokoroError::Chat)?;
                let _selection = state.selection.conversation_switch_lock.lock().await;
                let select_on_commit = pending.target.create
                    && pending.creation_generation == Some(state.current_conversation_generation())
                    && state.get_character_id().await == pending.target.character_id
                    && state
                        .selection
                        .current_conversation_id
                        .lock()
                        .await
                        .is_none();
                if chat.work.token().is_cancelled() {
                    return Err(chat_stopping());
                }
                let result = if pending
                    .post_commit
                    .scope
                    .as_ref()
                    .is_some_and(|scope| scope.owner_is_current())
                {
                    if let Some(keep_through_message_id) = pending.replace_after_message_id {
                        state
                            .save_messages_replacing_locked(
                                &pending.target,
                                &pending.messages,
                                HistoryReplacement {
                                    expected_revision: pending.expected_revision,
                                    keep_through_message_id,
                                },
                                None,
                            )
                            .await
                    } else {
                        state
                            .save_messages_expected_locked(
                                &pending.target,
                                &pending.messages,
                                select_on_commit,
                                None,
                                Some(pending.expected_revision),
                            )
                            .await
                    }
                } else {
                    Err(KokoroError::Validation(
                        "Chat owner was deleted or replaced".into(),
                    ))
                };
                let saved = match result {
                    Ok(saved) => saved,
                    Err(error @ KokoroError::Validation(_)) => {
                        if let Some(snapshot) =
                            runtime.retire_save_retry(&client_request_id, error.to_string())
                        {
                            chat.events.notify(ChatEvent::RuntimeChanged(snapshot));
                        }
                        return Err(error);
                    }
                    Err(error) => return Err(error),
                };
                let assistant_message_id = if pending.has_assistant_text {
                    saved.last().map(|message| message.id)
                } else {
                    None
                };
                let response = StreamChatResponse {
                    text: pending.text.clone(),
                    conversation_id: pending.target.conversation_id,
                    user_message_id: pending.user_message_id,
                    assistant_message_id,
                    client_request_id: Some(client_request_id.clone()),
                    status: Some("completed".into()),
                    translation: None,
                    images: Vec::new(),
                    output_warnings: Vec::new(),
                    ..Default::default()
                };
                let snapshot = runtime.complete_save_retry(
                    &client_request_id,
                    response.clone(),
                    select_on_commit.then(|| state.current_conversation_generation()),
                );
                drop(_selection);
                if let Some(snapshot) = snapshot {
                    pending
                        .post_commit
                        .dispatch(state.clone(), chat.events.clone());
                    chat.events.notify(ChatEvent::RuntimeChanged(snapshot));
                    ChatPolicy::Desktop.emit(
                        &chat,
                        ChatEvent::Finished(ChatTurnFinishEvent {
                            scope: ChatEventScope {
                                client_request_id: Some(Some(client_request_id.to_owned())),
                                conversation_id: Some(Some(response.conversation_id.to_owned())),
                                ..Default::default()
                            },
                            turn_id: Some(pending.turn_id.to_owned()),
                            assistant_message_id: Some(response.assistant_message_id),
                            status: ChatFinishStatus::Completed,
                            text: Some(response.text.to_owned()),
                            stage: None,
                            code: None,
                        }),
                    );
                    if let Some(speech) = pending.speech {
                        chat.speak_completed_turn(
                            client_request_id,
                            pending.turn_id,
                            response.text.clone(),
                            speech,
                            pending.speech_snapshot.clone(),
                        );
                    }
                }
                Ok(response)
            })
            .map_err(|_| chat_stopping())?;
        task.join()
            .await
            .map_err(|error| KokoroError::Chat(error.to_string()))?
    }

    pub(crate) fn submit_proactive_bound(
        &self,
        instruction: String,
        scope: (String, Option<String>, u64),
    ) -> Option<String> {
        if self.events.runtime.is_playing(|label| {
            self.events
                .desktop
                .as_ref()
                .is_some_and(|desktop| desktop.window_is_open(label))
        }) {
            return None;
        }
        let request_id = format!("proactive_{}", Uuid::new_v4());
        let request = ChatRequest {
            message: instruction,
            hidden: true,
            character_id: Some(scope.0),
            conversation_id: scope.1,
            conversation_generation: Some(scope.2),
            client_request_id: Some(request_id.clone()),
            ..Default::default()
        };
        let chat = self.clone();
        self.work
            .spawn_durable("proactive turn", async move {
                if let Err(error) = chat.submit_admitted(request, ChatPolicy::Desktop).await {
                    tracing::debug!(target:"chat","proactive request ended: {error}");
                }
            })
            .ok()?;
        Some(request_id)
    }
}

pub(crate) struct ChatDependencies {
    pub(crate) state: Arc<AIOrchestrator>,
    pub(crate) imagegen: ImageGenService,
    pub(crate) llm: LlmService,
    pub(crate) registry: Arc<RwLock<ActionRegistry>>,
    pub(crate) tool_settings: Arc<RwLock<ToolSettings>>,
    pub(crate) approval: Arc<PendingToolApprovalState>,
    pub(crate) cancellation: Arc<TurnCancellationState>,
    pub(crate) vision: crate::vision::watcher::VisionWatcher,
    pub(crate) window_size: WindowSizeState,
    pub(crate) vision_server: Arc<Mutex<crate::vision::server::VisionServer>>,
    pub(crate) hooks: Option<HookRuntime>,
    pub(crate) activation: ActivationCoordinator,
    pub(crate) package_root: PathBuf,
    pub(crate) live2d: Arc<Live2dStore>,
    pub(crate) tts: Option<crate::tts::TtsService>,
    pub(crate) stt: Option<crate::stt::SttService>,
    pub(crate) actions: Arc<ActionServices>,
}

/// Called under the activation gate so active desktop cues cannot be read
/// for a turn bound to a different character.
async fn resolve_turn_cues(
    live2d: &Live2dStore,
    runtime: &crate::characters::activation::BackendRuntimeSnapshot,
    state: &AIOrchestrator,
) -> Option<crate::live2d::Live2dCueMap> {
    let cues = live2d.runtime_cue_map(runtime);
    if cues.is_none() && state.get_character_id().await == runtime.character_id {
        return live2d.active_profile().map(|profile| profile.cue_map);
    }
    cues
}

fn emit_external_reply_finished(
    chat: &ChatService,
    policy: ChatPolicy,
    client_request_id: &str,
    turn_id: &str,
    conversation_id: &str,
    assistant_message_id: i64,
) {
    policy.emit(
        chat,
        ChatEvent::Finished(ChatTurnFinishEvent {
            scope: ChatEventScope {
                client_request_id: Some(Some(client_request_id.to_owned())),
                conversation_id: Some(Some(conversation_id.to_owned())),
                ..Default::default()
            },
            turn_id: Some(turn_id.to_owned()),
            assistant_message_id: Some(Some(assistant_message_id)),
            status: ChatFinishStatus::Completed,
            text: None,
            stage: None,
            code: None,
        }),
    );
}

async fn execute_chat_with_pending(
    chat: &ChatService,
    request: ChatRequest,
    policy: ChatPolicy,
    pending_user_save: Option<Box<PendingUserSave>>,
) -> Result<StreamChatResponse, KokoroError> {
    let dependencies = &chat.dependencies;
    let ChatDependencies {
        state,
        imagegen: imagegen_state,
        llm: llm_state,
        registry: action_registry,
        tool_settings: tool_settings_state,
        cancellation: cancel_state,
        vision: vision_watcher,
        window_size: window_size_state,
        vision_server,
        ..
    } = dependencies.as_ref();
    let desktop = policy.is_desktop();
    // Gate chat if runtime is degraded (e.g. startup recovery failure)
    if let Some(reason) = state.get_runtime_degraded().await {
        return Err(KokoroError::Chat(format!(
            "Character runtime is degraded ({reason}). Please re-activate or select a character in Character Settings before sending messages."
        )));
    }

    let mut request = request;
    persistence::validate_user_input(&request.message)?;
    let target = request
        .resolved_target
        .as_ref()
        .ok_or_else(|| KokoroError::Validation("Unresolved chat identity".into()))?
        .clone();
    let identity = crate::chat::ownership::TurnIdentity::new(
        &target.character_id,
        &target.conversation_id,
        request
            .client_request_id
            .as_deref()
            .ok_or_else(|| KokoroError::Validation("Chat request identity is missing".into()))?,
    )?;
    let memory_scope = request
        .memory_scope
        .clone()
        .ok_or_else(|| KokoroError::Validation("Unresolved chat lifetime".into()))?;
    memory_scope.ensure_owner_current()?;
    let client_request_id = identity.request_id.clone();
    let char_id = identity.character_id.clone();
    let _turn_execution_guard = state
        .try_acquire_chat_turn(&client_request_id)
        .await
        .map_err(KokoroError::Chat)?;
    let assistant_turn_id = pending_user_save.as_ref().map_or_else(
        || Uuid::new_v4().to_string(),
        |pending| pending.turn_id.clone(),
    );
    cancel_state
        .register_turn_with_request(&assistant_turn_id, Some(&client_request_id))
        .await;
    let _turn_guard = TurnCancellationGuard::new(cancel_state.clone(), assistant_turn_id.clone());
    let mut cancel_rx = cancel_state
        .subscribe_cancellation(&assistant_turn_id)
        .await;

    if cancel_state.is_cancelled(&assistant_turn_id).await {
        tracing::info!(
            target: "chat",
            "[stream_chat] Turn {} (request {}) cancelled immediately after turn acquisition",
            assistant_turn_id,
            client_request_id
        );
        return Err(KokoroError::Chat(
            TURN_CANCELLED_BY_USER_MESSAGE.to_string(),
        ));
    }

    policy.emit(
        chat,
        ChatEvent::Acknowledged(ChatTurnAcknowledgedEvent {
            scope: ChatEventScope {
                client_request_id: Some(Some(client_request_id.to_owned())),
                character_id: Some(char_id.to_owned()),
                conversation_id: Some(request.conversation_id.clone()),
                ..Default::default()
            },
            turn_id: assistant_turn_id.to_owned(),
        }),
    );

    let active_conversation_id_holder = std::sync::Arc::new(std::sync::Mutex::new(None));
    let active_conv_id_for_prep = std::sync::Arc::clone(&active_conversation_id_holder);
    let hook_runtime = dependencies.hooks.as_ref().filter(|_| desktop);

    let preparation_timeout = chat_turn_preparation_timeout();
    #[cfg(test)]
    let preparation_timeout = request.preparation_timeout.unwrap_or(preparation_timeout);

    let writing = AtomicBool::new(false);
    let preparation_interrupted = AtomicBool::new(false);
    let replaying_saved_reply = AtomicBool::new(false);
    let prep_fut = async {
        // Activation protects only the snapshot. No activation lock is held across
        // model, tool, media or memory I/O.
        let (mut prompt_snapshot, llm_snapshot, speech, speech_snapshot) = {
            let _activation = state.enter_chat_turn().map_err(KokoroError::Chat)?;
            let committed = if target.require_character {
                dependencies
                    .activation
                    .get_committed(&state.db)
                    .await?
                    .filter(|committed| committed.runtime.character_id == char_id)
            } else {
                None
            };
            let uses_committed = committed.is_some();
            let (runtime, profile) = if let Some(committed) = committed {
                (committed.runtime, None)
            } else if !target.require_character {
                (AIOrchestrator::implicit_default_runtime(), None)
            } else {
                crate::characters::activation::read_execution_runtime(
                    &state.db,
                    &dependencies.package_root,
                    &char_id,
                )
                .await?
            };
            let cues = resolve_turn_cues(&dependencies.live2d, &runtime, state).await;
            let mut prompt = state
                .prompt_snapshot_with_runtime(&char_id, Some(&runtime), cues)
                .await
                .map_err(|error| KokoroError::Chat(error.to_string()))?;
            prompt.skip_memory = !target.require_character;
            prompt.idle_check_in = desktop
                && request.hidden
                && client_request_id.starts_with("proactive_")
                && request
                    .message
                    .starts_with(crate::desktop_heartbeat::IDLE_PROMPT);
            prompt.vision_context_history_mode = vision_watcher
                .config
                .read()
                .await
                .vision_context_history_mode
                .clone();
            let (speech, speech_snapshot) = if let Some(tts) = dependencies.tts.as_ref() {
                if uses_committed {
                    let snapshot = tts.execution_snapshot(Some(&runtime.tts), None).await;
                    (Some(runtime.tts), snapshot)
                } else {
                    let (speech, snapshot) = tts
                        .role_execution_snapshot(&profile.unwrap_or_default())
                        .await;
                    (Some(speech), snapshot)
                }
            } else {
                (Some(runtime.tts), None)
            };
            let providers = llm_state.execution_snapshot().await;
            (prompt, providers, speech, speech_snapshot)
        };

        // 0. Resolve character ID for this request (not stored in shared state)
        let char_id = identity.character_id.clone();
        let requested_conversation_id = Some(identity.conversation_id.clone());
        let initial_generation = request.conversation_generation.unwrap_or(0);
        #[cfg(debug_assertions)]
        let lifecycle_hold = if std::env::var_os("KOKORO_TEST_DATA_ROOT").is_some()
            && std::env::var_os("KOKORO_CHAT_LIFECYCLE_TEST_PREPARATION").is_some()
        {
            request
                .message
                .strip_prefix("[case:lifecycle-hold-preparation-")
                .and_then(|phase| phase.strip_suffix(']'))
                .map(str::to_owned)
        } else {
            None
        };
        #[cfg(debug_assertions)]
        if lifecycle_hold
            .as_deref()
            .is_some_and(|phase| phase != "after-selection")
        {
            std::future::pending::<()>().await;
        }
        // Record user activity
        if desktop {
            state.touch_character_activity(&char_id).await;
        }

        // Typing simulation
        if desktop {
            let is_question = request.message.contains('?') || request.message.contains('？');
            let typing_params = crate::ai::typing_sim::calculate_typing_delay(
                "neutral",
                0.6,
                request.message.chars().count(),
                is_question,
            );
            policy.emit(
                chat,
                ChatEvent::Typing(ChatTypingEvent {
                    scope: ChatEventScope {
                        client_request_id: Some(Some(client_request_id.clone())),
                        ..Default::default()
                    },
                    turn_id: assistant_turn_id.clone(),
                    typing: typing_params,
                }),
            );
        }

        // 1. Select current-turn vision context before any user-message persistence.
        let selected_vision_observation = if let Some(pending) = &pending_user_save {
            pending.vision.clone()
        } else if desktop {
            vision_watcher
                .context
                .latest_completed_observation(chrono::Utc::now())
                .await
        } else {
            None
        };

        let selected_vision_observation = selected_vision_observation
            .filter(|observation| !crate::moderation::is_blocked(&observation.summary));

        // 2. Update History with User Message under conversation_switch_lock
        let (llm_config, chat_provider, system_provider) = llm_snapshot.clone();
        let fingerprint = request.fingerprint(policy).map_err(KokoroError::Chat)?;
        let original_input = request
            .external_input_text
            .clone()
            .or_else(|| request.audio.as_ref().map(|_| request.message.clone()));
        if !desktop {
            persistence::validate_external_request_owner(
                &state.db,
                &char_id,
                policy.source(),
                &client_request_id,
                &request.previous_request_ids,
            )
            .await?;
            let saved =
                persistence::saved_external_input(&state.db, &char_id, &client_request_id).await?;
            if request.require_saved_external_reply && saved.is_none() {
                return Err(KokoroError::Chat(
                    "chat_request_conflict: the committed reply is no longer available".into(),
                ));
            }
            if let Some((text, metadata)) = saved {
                let metadata = metadata
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
                    .unwrap_or_default();
                if metadata["external_request_fingerprint"]
                    .as_str()
                    .is_some_and(|old| old != fingerprint)
                {
                    return Err(KokoroError::Chat(
                        "chat_request_conflict: request identity was reused with different input"
                            .into(),
                    ));
                }
                if let Some(original) = original_input.as_deref() {
                    let matches = metadata["external_input_text"].as_str().map_or_else(
                        || {
                            original.trim().is_empty()
                                || text == original
                                || text.starts_with(&format!(
                                    "{original}\n\nVoice message transcript: "
                                ))
                        },
                        |previous| previous == original,
                    );
                    if !matches {
                        return Err(KokoroError::Validation(
                            "Request identity was reused with different text".into(),
                        ));
                    }
                    request.message = text;
                    request.audio = None;
                }
            }
            if let Some(audio) = request.audio.take() {
                let stt = dependencies
                    .stt
                    .as_ref()
                    .ok_or_else(|| KokoroError::Chat("STT service not available".into()))?;
                let transcription = stt
                    .transcribe(
                        &crate::stt::AudioSource::Encoded {
                            data: audio.data,
                            format: audio.format,
                        },
                        None,
                    )
                    .await
                    .map_err(|error| {
                        KokoroError::Chat(format!("Failed to transcribe audio: {error}"))
                    })?;
                if !transcription.text.trim().is_empty() {
                    request.message = if request.message.trim().is_empty() {
                        transcription.text.trim().to_owned()
                    } else {
                        format!(
                            "{}\n\nVoice message transcript: {}",
                            request.message,
                            transcription.text.trim()
                        )
                    };
                }
                if request.message.trim().is_empty() {
                    return Err(KokoroError::Validation("Missing text or media".into()));
                }
            }
        }
        // The transport may have added speech transcription or reloaded an old input.
        crate::moderation::review_text(&request.message).await?;
        let mut external_turn = None;
        let (
            conversation_id,
            user_message_id,
            history_snapshot,
            bound_generation,
            _completion_generation,
            memory_epoch,
            regeneration,
        ) = 'bind: {
            let _switch_guard = state.selection.conversation_switch_lock.lock().await;
            memory_scope.ensure_owner_current()?;
            let current_conv_id = (!target.create).then(|| identity.conversation_id.clone());
            let current_generation = initial_generation;
            if let ChatPolicy::External {
                create_conversation,
                ..
            } = policy
            {
                drop(_switch_guard);
                let cid = requested_conversation_id.as_deref().ok_or_else(|| {
                    KokoroError::Validation("External conversation is missing".into())
                })?;
                if !create_conversation {
                    validate_conversation_character_id(&state.db, cid, &char_id).await?;
                }
                let mut metadata = serde_json::json!({"source":policy.source(), "client_request_id":client_request_id, "external_request_fingerprint":fingerprint, "attachment_count":request.images.as_ref().map_or(0, Vec::len)});
                if let Some(original) = original_input {
                    metadata["external_input_text"] = original.into();
                }
                let _writing = PreparingWrite::begin(&writing);
                let turn = persistence::ExternalTurn::begin_with_input_metadata(
                    state,
                    target.clone(),
                    client_request_id.clone(),
                    &request.message,
                    Some(metadata),
                    Some(memory_scope.clone()),
                )
                .await?;
                replaying_saved_reply.store(turn.previous_reply.is_some(), Ordering::Relaxed);
                let cid = turn.target.conversation_id.clone();
                let mid = turn.user_message_id;
                let history = turn.history.clone();
                if let Ok(mut guard) = active_conv_id_for_prep.lock() {
                    *guard = Some(cid.clone());
                }
                policy.emit(
                    chat,
                    ChatEvent::Bound(ChatTurnBoundEvent {
                        scope: ChatEventScope {
                            client_request_id: Some(Some(client_request_id.to_owned())),
                            character_id: Some(char_id.to_owned()),
                            conversation_id: Some(Some(cid.to_owned())),
                            ..Default::default()
                        },
                        turn_id: assistant_turn_id.to_owned(),
                        user_message_id: Some(mid),
                        message: Some(request.message.to_owned()),
                    }),
                );
                external_turn = Some(turn);
                break 'bind (
                    Some(cid),
                    Some(mid),
                    history,
                    current_generation,
                    current_generation,
                    state.external_memory.epoch(),
                    None,
                );
            }

            if let Some(conversation_id) = current_conv_id.as_deref() {
                validate_conversation_character_id(&state.db, conversation_id, &char_id).await?;
            }
            if let Ok(mut recorded) = active_conv_id_for_prep.lock() {
                *recorded = Some(identity.conversation_id.clone());
            }
            let bound_generation = initial_generation;

            let regeneration = match (&request.retry_failure, &request.regenerate_reply) {
                (Some(retry), None) => Some(Regeneration::Failure(retry)),
                (None, Some(reply)) => Some(Regeneration::Reply(reply)),
                (None, None) => None,
                (Some(_), Some(_)) => {
                    return Err(KokoroError::Validation(
                        "Conflicting regeneration targets".into(),
                    ))
                }
            };
            if let Some(regeneration) = regeneration {
                let conversation = current_conv_id
                    .as_deref()
                    .filter(|id| requested_conversation_id.as_deref() == Some(*id))
                    .filter(|_| {
                        request.conversation_generation == Some(current_generation)
                            && request.regenerate
                            && !request.hidden
                    })
                    .ok_or_else(|| KokoroError::Validation("Invalid regeneration scope".into()))?;
                let runtime = &chat.events.runtime;
                let plan = RegenerationPlan::prepare(
                    state,
                    runtime,
                    regeneration,
                    &char_id,
                    conversation,
                    &request.message,
                )
                .await?;
                plan.validate_attachments(request.images.as_ref().map_or(0, Vec::len))?;
                let history = plan.prompt_history(&request.message);
                break 'bind (
                    current_conv_id,
                    Some(plan.user_message_id),
                    history,
                    bound_generation,
                    current_generation,
                    state.external_memory.epoch(),
                    Some(plan),
                );
            }

            let trailing_visible_user = if request.regenerate {
                if let Some(cid) = current_conv_id.as_deref() {
                    match resolve_trailing_visible_user_message(&state.db, cid).await {
                        Ok(res) => res,
                        Err(e) => {
                            tracing::warn!(
                                "[stream_chat] Failed to query trailing visible message for '{}': {}",
                                cid,
                                e
                            );
                            None
                        }
                    }
                } else {
                    None
                }
            } else {
                None
            };
            let has_trailing_user = trailing_visible_user.is_some();
            let should_insert = should_insert_user_message_for_request(
                request.hidden,
                request.regenerate,
                has_trailing_user,
            );

            // A reserved conversation belongs to its admitted empty view until
            // this turn actually selects the newly committed conversation.
            let mut projection_generation = initial_generation;
            let mut user_write = None;
            let (cid, mid) = if should_insert {
                let already_saved: bool = sqlx::query_scalar(
                    "SELECT EXISTS (
                         SELECT 1 FROM conversation_messages
                         WHERE role = 'user' AND metadata IS NOT NULL
                         AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.client_request_id') END = ?
                     )",
                )
                .bind(&client_request_id)
                .fetch_one(&state.db)
                .await
                .map_err(KokoroError::chat_persistence)?;
                if already_saved {
                    return Err(KokoroError::Validation(
                        "This request already has a saved user message.".into(),
                    ));
                }
                let create = current_conv_id.is_none();
                let (target, messages, original_revision) =
                    if let Some(pending) = &pending_user_save {
                        (
                            pending.target.clone(),
                            pending.messages.clone(),
                            pending.expected_revision,
                        )
                    } else {
                        let target = ConversationTarget {
                            require_character: true,
                            character_id: char_id.clone(),
                            conversation_id: identity.conversation_id.clone(),
                            create,
                        };
                        #[cfg(debug_assertions)]
                        if create && lifecycle_hold.as_deref() == Some("after-selection") {
                            std::future::pending::<()>().await;
                        }
                        let mut messages = Vec::with_capacity(2);
                        if let Some(observation) = selected_vision_observation.as_ref() {
                            messages.push(vision_context_write(observation, &assistant_turn_id));
                        }
                        messages.push(
                            MessageWrite::new(
                                "user",
                                request.message.clone(),
                                Some(
                                    serde_json::json!({ "client_request_id": client_request_id,
                                        "attachment_count": request.images.as_ref().map_or(0, Vec::len) })
                                        .to_string(),
                                ),
                            )
                            .with_save_id(format!("{client_request_id}:user")),
                        );
                        let revision = if create {
                            Some(0)
                        } else {
                            persistence::current_revision(&state.db, &target)
                                .await
                                .ok()
                                .flatten()
                        };
                        (target, messages, revision)
                    };
                let select_on_commit = create
                    && state.current_conversation_generation() == initial_generation
                    && state.get_character_id().await == char_id
                    && state
                        .selection
                        .current_conversation_id
                        .lock()
                        .await
                        .is_none();
                user_write = Some(PreparingWrite::begin(&writing));
                let saved = state
                    .save_messages_expected_locked(
                        &target,
                        &messages,
                        select_on_commit,
                        None,
                        pending_user_save.as_ref().and(original_revision),
                    )
                    .await;
                if matches!(saved, Err(KokoroError::ChatPersistence(_))) {
                    let mut request = request.clone();
                    request.conversation_id = current_conv_id;
                    request.conversation_generation = Some(current_generation);
                    let runtime = &chat.events.runtime;
                    runtime.prepare_user_save_retry(
                        &client_request_id,
                        original_revision.map(|revision| PendingUserSave {
                            request,
                            target: target.clone(),
                            messages,
                            expected_revision: Some(revision),
                            turn_id: assistant_turn_id.clone(),
                            vision: selected_vision_observation.clone(),
                        }),
                    );
                }
                let saved = saved?;
                if select_on_commit {
                    projection_generation = state.current_conversation_generation();
                }
                if saved.iter().any(|row| row.changed) {
                    state
                        .schedule_conversation_summary(
                            &target,
                            &client_request_id,
                            system_provider.clone(),
                            prompt_snapshot.response_language.clone(),
                            Some(memory_scope.clone()),
                        )
                        .await;
                }
                (
                    Some(target.conversation_id),
                    saved.last().map(|message| message.id),
                )
            } else {
                let cid = current_conv_id;
                let mid = resolve_turn_user_message_id(
                    request.hidden,
                    trailing_visible_user.map(|(id, _)| id),
                );

                (cid, mid)
            };

            // Bind persisted identity before releasing the same lock used by
            // get_chat_view. A subscriber joining during prompt preparation must
            // not project a second optimistic user beside this SQLite row.
            policy.emit(
                chat,
                ChatEvent::Bound(ChatTurnBoundEvent {
                    scope: ChatEventScope {
                        client_request_id: Some(Some(client_request_id.to_owned())),
                        character_id: Some(char_id.to_owned()),
                        conversation_id: Some(Some(identity.conversation_id.to_owned())),
                        conversation_generation: Some(Some(projection_generation)),
                    },
                    turn_id: assistant_turn_id.to_owned(),
                    user_message_id: mid,
                    message: None,
                }),
            );
            drop(user_write);

            if preparation_interrupted.load(Ordering::Relaxed) {
                return Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.into()));
            }

            let history_snapshot = if cid.is_some() {
                state.saved_history_for(&target, None).await?
            } else {
                Vec::new()
            };

            (
                cid,
                mid,
                history_snapshot,
                bound_generation,
                state.current_conversation_generation(),
                state.external_memory.epoch(),
                None,
            )
        };

        if let Ok(mut guard) = active_conv_id_for_prep.lock() {
            *guard = Some(identity.conversation_id.clone());
        }

        if let Some(hooks) = hook_runtime.as_ref() {
            let hook_payload = build_chat_hook_payload(
                Some(identity.conversation_id.clone()),
                &char_id,
                None,
                Some(request.message.clone()),
                None,
                None,
                request.hidden,
            );
            let hook_fut = hooks.emit_best_effort(&HookEvent::BeforeUserMessage, &hook_payload);
            tokio::select! {
                _ = tokio::time::sleep(chat_hook_execution_timeout()) => {
                    tracing::warn!(
                        target: "chat",
                        "[stream_chat] BeforeUserMessage hook timed out after {}s",
                        chat_hook_execution_timeout().as_secs()
                    );
                }
                _ = hook_fut => {}
            }
        }

        if let Some(hooks) = hook_runtime
            .as_ref()
            .filter(|_| user_message_id.is_some() && regeneration.is_none())
        {
            let hook_payload = build_chat_hook_payload(
                Some(identity.conversation_id.clone()),
                &char_id,
                None,
                Some(request.message.clone()),
                None,
                None,
                request.hidden,
            );
            let hook_fut =
                hooks.emit_best_effort(&HookEvent::AfterUserMessagePersisted, &hook_payload);
            tokio::select! {
                _ = tokio::time::sleep(chat_hook_execution_timeout()) => {
                    tracing::warn!(
                        target: "chat",
                        "[stream_chat] AfterUserMessagePersisted hook timed out after {}s",
                        chat_hook_execution_timeout().as_secs()
                    );
                }
                _ = hook_fut => {}
            }
        }

        // ── LAYER 1 & 2: SYSTEM SETUP ───────────────────────────────

        // ── EXECUTION & STATE UPDATE ────────────────────────────────

        // ── LAYER 3: PERSONA GENERATION ─────────────────────────────

        let effective_provider_id = chat_provider.id().to_string();
        let native_tools_enabled = llm_config
            .providers
            .iter()
            .find(|provider| provider.id == effective_provider_id)
            .map(|provider| provider.supports_native_tools)
            .unwrap_or_else(|| chat_provider.supports_native_tools());
        tracing::info!(
            target: "chat",
            "[Chat] configured_active_provider={}, effective_active_provider={}, native_tools_enabled={}",
            llm_config.active_provider, effective_provider_id, native_tools_enabled
        );
        let vision_config = vision_watcher.config.read().await.clone();
        let vision_enabled = desktop && vision_config.vlm_enabled;

        let (tool_prompt, native_tools) = {
            let registry = action_registry.read().await;
            let settings = tool_settings_state.read().await;
            let actions = registry
                .list_actions_for_prompt_with_settings_and_availability(
                    state.is_memory_enabled() && !prompt_snapshot.skip_memory,
                    vision_enabled,
                    &settings,
                )
                .into_iter()
                .filter(|action| policy.allows_tool(&action.id))
                .collect::<Vec<_>>();
            let prompt = if native_tools_enabled {
                String::new()
            } else {
                registry.generate_tool_prompt_from_actions(actions.clone())
            };
            let definitions = ActionRegistry::tool_definitions(actions);
            ((!prompt.is_empty()).then_some(prompt), definitions)
        };
        let memory_target_language = prompt_snapshot.response_language.clone();

        if !replaying_saved_reply.load(Ordering::Relaxed)
            && (preparation_interrupted.load(Ordering::Relaxed)
                || cancel_state.is_cancelled(&assistant_turn_id).await)
        {
            tracing::info!(
                target: "chat",
                "[stream_chat] Turn {} (request {}) cancelled before prompt composition",
                assistant_turn_id,
                client_request_id
            );
            return Err(KokoroError::Chat(
                TURN_CANCELLED_BY_USER_MESSAGE.to_string(),
            ));
        }

        // A regenerated prompt belongs to the retained branch, including its
        // compressed conversation summary, not the discarded later messages.
        prompt_snapshot.history_through_message_id = regeneration
            .as_ref()
            .map(|plan| plan.keep_through_message_id);
        // Compose Persona Prompt with immutable history snapshot and explicit conversation scoping
        let (prompt_messages, compose_warnings) = if external_turn
            .as_ref()
            .is_some_and(|turn| turn.previous_reply.is_some())
        {
            (Vec::new(), Vec::new())
        } else {
            let recall = if desktop && (!request.hidden || prompt_snapshot.idle_check_in) {
                crate::ai::context::recall_query(
                    &request.message,
                    &history_snapshot,
                    request.hidden,
                )
                .to_owned()
            } else {
                request.message.clone()
            };
            state
                .compose_chat_prompt(
                    &recall,
                    request.allow_image_gen.unwrap_or(false),
                    tool_prompt,
                    native_tools_enabled,
                    &char_id,
                    Some(&identity.conversation_id),
                    Some(history_snapshot),
                    desktop,
                    &prompt_snapshot,
                )
                .await
                .map_err(|e| KokoroError::Chat(e.to_string()))?
        };

        // 将构建过程中产生的非致命警告（如记忆检索失败）通知前端
        for warning in compose_warnings {
            tracing::warn!("[compose_prompt] {}", warning);
            policy.emit(
                chat,
                ChatEvent::Warning(ChatWarningEvent {
                    message: warning.to_owned(),
                    client_request_id: client_request_id.to_owned(),
                    turn_id: assistant_turn_id.to_owned(),
                    character_id: identity.character_id.to_owned(),
                    conversation_id: identity.conversation_id.to_owned(),
                    conversation_generation: request.conversation_generation,
                }),
            );
        }

        Ok(PreparedChatTurn {
            prompt_snapshot,
            speech,
            speech_snapshot,
            char_id,
            conversation_id,
            user_message_id,
            bound_generation,
            memory_epoch,
            regeneration,
            selected_vision_observation,
            prompt_messages,
            llm_config,
            chat_provider,
            effective_provider_id,
            native_tools_enabled,
            native_tools,
            system_provider,
            memory_target_language,
            external_turn,
        })
    };

    // One budget covers snapshot acquisition and the rest of preparation.
    let mut prep_fut = Box::pin(prep_fut);
    let prepared_turn = 'prepare: {
        let cancelled = tokio::select! {
            biased;
            _ = wait_for_cancel_event(&mut cancel_rx) => true,
            _ = tokio::time::sleep(preparation_timeout) => false,
            result = &mut prep_fut => break 'prepare result?,
        };
        // An SQLite commit and its history projection can outlive a dropped
        // query future. Let a write already in progress reach its checkpoint.
        if writing.load(Ordering::Relaxed) || replaying_saved_reply.load(Ordering::Relaxed) {
            preparation_interrupted.store(true, Ordering::Relaxed);
            match (&mut prep_fut).await {
                Ok(prepared) => break 'prepare prepared,
                Err(error @ KokoroError::ChatPersistence(_)) => return Err(error),
                Err(_) => {}
            }
        }
        if cancelled {
            tracing::info!(
                target: "chat",
                "[stream_chat] Turn {} (request {}) cancelled during preparation phase",
                assistant_turn_id,
                client_request_id
            );
            let recorded_conv_id = active_conversation_id_holder
                .lock()
                .ok()
                .and_then(|g| g.clone());
            policy.emit(
                chat,
                ChatEvent::Finished(ChatTurnFinishEvent {
                    scope: ChatEventScope {
                        client_request_id: Some(Some(client_request_id.to_owned())),
                        conversation_id: Some(recorded_conv_id.clone()),
                        ..Default::default()
                    },
                    turn_id: Some(assistant_turn_id.to_owned()),
                    status: ChatFinishStatus::Cancelled,
                    assistant_message_id: Some(None),
                    text: None,
                    stage: None,
                    code: None,
                }),
            );
            return Err(KokoroError::Chat(
                TURN_CANCELLED_BY_USER_MESSAGE.to_string(),
            ));
        } else {
            tracing::error!(
                target: "chat",
                "[stream_chat] Turn {} (request {}) timed out during preparation phase after {}s",
                assistant_turn_id,
                client_request_id,
                preparation_timeout.as_secs()
            );
            let recorded_conv_id = active_conversation_id_holder
                .lock()
                .ok()
                .and_then(|g| g.clone());
            policy.emit(
                chat,
                ChatEvent::Finished(ChatTurnFinishEvent {
                    scope: ChatEventScope {
                        client_request_id: Some(Some(client_request_id.to_owned())),
                        conversation_id: Some(recorded_conv_id.clone()),
                        ..Default::default()
                    },
                    turn_id: Some(assistant_turn_id.to_owned()),
                    status: ChatFinishStatus::Error,
                    stage: Some("preparation_timeout".to_owned()),
                    assistant_message_id: Some(None),
                    text: None,
                    code: None,
                }),
            );
            return Err(KokoroError::Chat(format!(
                "Turn preparation timed out after {}s",
                preparation_timeout.as_secs()
            )));
        }
    };
    drop(prep_fut);

    let PreparedChatTurn {
        prompt_snapshot,
        speech,
        speech_snapshot,
        char_id,
        mut conversation_id,
        user_message_id,
        bound_generation,
        memory_epoch,
        regeneration,
        selected_vision_observation,
        prompt_messages,
        llm_config,
        chat_provider,
        effective_provider_id,
        native_tools_enabled,
        native_tools,
        system_provider,
        memory_target_language,
        external_turn,
    } = prepared_turn;

    let cue_names = prompt_snapshot
        .cue_map
        .as_ref()
        .map(|cues| Arc::new(cues.keys().cloned().collect::<HashSet<_>>()));

    if let Some(turn) = external_turn.as_ref() {
        if let Some(reply) = &turn.previous_reply {
            content_review::review_replay(&request.message, reply).await?;
            let displayed_text = strip_leaked_tags(&reply.text);
            crate::moderation::review_reply(&request.message, &displayed_text).await?;
            if let Some(execution) = &reply.execution {
                super::follow_up::schedule_external_memory_tasks(
                    policy.source(),
                    &request.message,
                    &char_id,
                    turn,
                    state,
                    execution.memory_provider.clone(),
                    &execution.memory_language,
                    reply.commit.memory_work,
                    execution.memory_scope.clone(),
                )
                .await;
            }
            policy.emit(
                chat,
                ChatEvent::TextComplete(ChatTurnTextCompleteEvent {
                    scope: ChatEventScope::default(),
                    turn_id: assistant_turn_id.to_owned(),
                    text: displayed_text.to_owned(),
                    translation: reply.translation.clone(),
                    translation_pending: None,
                }),
            );
            if reply.newly_committed {
                emit_external_reply_finished(
                    chat,
                    policy,
                    &client_request_id,
                    &assistant_turn_id,
                    &turn.target.conversation_id,
                    reply.commit.assistant_message_id,
                );
            }
            return Ok(StreamChatResponse {
                speech_snapshot: reply
                    .execution
                    .as_ref()
                    .and_then(|execution| execution.speech.clone()),
                text: displayed_text,
                translation: reply.translation.clone(),
                conversation_id: turn.target.conversation_id.clone(),
                user_message_id,
                assistant_message_id: Some(reply.commit.assistant_message_id),
                client_request_id: Some(client_request_id),
                status: Some("completed".into()),
                output_warnings: reply.media.output_warnings.clone(),
                external_media: reply.media.clone(),
                newly_committed: reply.newly_committed,
                ..Default::default()
            });
        }
    }
    #[cfg(not(debug_assertions))]
    let _ = (llm_config, effective_provider_id);

    let mut legacy_image_prompts = HashSet::new();
    let mut media_delivery_failures = HashSet::new();
    let mut images = Vec::new();
    let mut output_warnings = Vec::new();
    let mut final_translation = None;
    let mut external_media = persistence::ExternalReplyMedia::default();
    let mut pending_tool_messages = Vec::new();
    // The stream runs inline; cancellation cleanup can read its last checkpoint directly.
    let mut draft_row_id: Option<i64> = None;
    // A dispatched handler can have side effects even if its result is lost.
    let mut dispatched_tools = false;

    let stream_result: Result<Option<i64>, KokoroError> = async {
    let mut before_llm_request_payload = build_before_llm_request_payload(
        conversation_id.clone(),
        &char_id,
        Some(assistant_turn_id.clone()),
        request.message.clone(),
        request.hidden,
        &prompt_messages,
    );

    if let Some(hooks) = hook_runtime.as_ref() {
        let hook_fut = hooks.emit_before_llm_request_modify(
            &mut before_llm_request_payload,
            HookModifyPolicy::Strict,
        );
        tokio::select! {
            biased;
            _ = wait_for_cancel_event(&mut cancel_rx) => {
                tracing::info!(
                    target: "chat",
                    "[stream_chat] Turn {} (request {}) cancelled during BeforeLlmRequest modify hook",
                    assistant_turn_id,
                    client_request_id
                );
                return Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()));
            }
            _ = tokio::time::sleep(chat_hook_execution_timeout()) => {
                tracing::error!(
                    target: "chat",
                    "[stream_chat] BeforeLlmRequest modify hook timed out after {}s",
                    chat_hook_execution_timeout().as_secs()
                );
                return Err(KokoroError::Chat(format!(
                    "BeforeLlmRequest hook timed out after {}s",
                    chat_hook_execution_timeout().as_secs()
                )));
            }
            res = hook_fut => {
                res.map_err(KokoroError::Chat)?;
            }
        }
    }

    content_review::review_hook(&before_llm_request_payload, &prompt_messages).await?;
    let (effective_request_message, mut client_messages) =
        apply_before_llm_request_payload(before_llm_request_payload, &prompt_messages)
            .map_err(KokoroError::Chat)?;

    if let Some(hooks) = hook_runtime.as_ref() {
        let hook_payload = build_chat_hook_payload(
            Some(identity.conversation_id.clone()),
            &char_id,
            Some(assistant_turn_id.clone()),
            Some(effective_request_message.clone()),
            None,
            None,
            request.hidden,
        );
        let hook_fut = hooks.emit_best_effort(&HookEvent::BeforeLlmRequest, &hook_payload);
        tokio::select! {
            biased;
            _ = wait_for_cancel_event(&mut cancel_rx) => {
                tracing::info!(
                    target: "chat",
                    "[stream_chat] Turn {} (request {}) cancelled during BeforeLlmRequest best-effort hook",
                    assistant_turn_id,
                    client_request_id
                );
                return Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()));
            }
            _ = tokio::time::sleep(chat_hook_execution_timeout()) => {
                tracing::warn!(
                    target: "chat",
                    "[stream_chat] BeforeLlmRequest best-effort hook timed out after {}s",
                    chat_hook_execution_timeout().as_secs()
                );
            }
            _ = hook_fut => {}
        }
    }

    if cancel_state.is_cancelled(&assistant_turn_id).await {
        tracing::info!(
            target: "chat",
            "[stream_chat] Turn {} (request {}) cancelled before chat-turn-start emit",
            assistant_turn_id,
            client_request_id
        );
        return Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()));
    }

    let keep_through_message_id = regeneration.as_ref()
        .filter(|plan| plan.keep_through_message_id != plan.user_message_id)
        .map(|plan| plan.keep_through_message_id);
    let mut replacement = regeneration.as_ref().map(RegenerationPlan::replacement);
    if let Some(plan) = replacement {
        if persistence::current_revision(&state.db, &target).await? != Some(plan.expected_revision) {
            return Err(KokoroError::Validation("Conversation history changed before retry".into()));
        }
    }

    policy.emit(chat,
        ChatEvent::Started(ChatTurnStartEvent {
            scope: ChatEventScope {
                client_request_id: Some(request.client_request_id.clone()),
                conversation_id: Some(Some(identity.conversation_id.to_owned())),
                ..Default::default()
            },
            turn_id: assistant_turn_id.to_owned(),
            user_message_id,
        }),
    );

    // For hidden messages (touch/proactive interactions), the user message
    // wasn't added to history, so include it before dedicated vision rendering.
    // This keeps screen context immediately before the current hidden user turn.
    if request.hidden {
        client_messages.push(plain_llm_message(user_text_message(
            effective_request_message.clone(),
        )));
    }

    // Dedicated current-turn vision context rendering happens after ordinary
    // request hooks. Visible turns already persisted the selected observation
    // before prompt composition, so only hidden turns need an in-flight insert.
    if request.hidden {
        if let Some(observation) = selected_vision_observation.as_ref() {
            insert_vision_context_before_latest_user(&mut client_messages, observation);
        }
    }

    // Attach the selected images and one-shot camera context to the current user message.
    let input_images = request.images.as_deref().unwrap_or_default();
    let camera_frame = request.camera_frame.take().filter(|_| desktop);
    let image_count = input_images.len() + usize::from(camera_frame.is_some());
    if image_count > 0 {
        if let Some(last_user_msg) = client_messages
            .iter_mut()
            .rfind(|m| crate::llm::messages::is_user_message(&m.message))
        {
            let text_content = extract_message_text(&last_user_msg.message);
            let mut processed_images = Vec::with_capacity(image_count);

            if !desktop || crate::distribution::RESTRICT_EXPLICIT_CONTENT {
                processed_images.extend_from_slice(input_images);
            } else if !input_images.is_empty() {
                let vision_server_guard = vision_server.lock().await;
                let port = vision_server_guard.port;
                let upload_dir = vision_server_guard.upload_dir.clone();
                drop(vision_server_guard);
                for img_url in input_images {
                    let mut final_url = img_url.clone();
                    if img_url.contains(&format!("http://127.0.0.1:{}", port)) {
                        if let Some(filename) = img_url.split("/vision/").nth(1) {
                            let file_path = upload_dir.join(filename);
                            if let Ok(file_content) = tokio::fs::read(&file_path).await {
                                use base64::Engine as _;
                                let b64 =
                                    base64::engine::general_purpose::STANDARD.encode(&file_content);
                                let mime = crate::vision::server::detect_image_mime(&file_content)
                                    .unwrap_or("image/png".to_string());
                                final_url = format!("data:{};base64,{}", mime, b64);
                            }
                        }
                    }
                    processed_images.push(final_url);
                }
            }

            processed_images.extend(camera_frame);
            replace_user_message_with_images(
                &mut last_user_msg.message,
                text_content,
                processed_images,
            )
            .map_err(KokoroError::Chat)?;
            tracing::info!(target: "chat", "[Chat] Attached {} images to user message", image_count);
        }
    }

    #[cfg(debug_assertions)]
    {
        tracing::info!(
            target: "llm",
            "[LLM/Debug] configured_active_provider={} effective_active_provider={} native_tools_enabled={} tool_count={}",
            llm_config.active_provider,
            effective_provider_id,
            native_tools_enabled,
            native_tools.len()
        );
        debug_log_rich_llm_messages("initial chat request", &client_messages);
    }

    // Stream Response with Tool Call Feedback Loop
    let max_tool_rounds = {
        let tool_settings = tool_settings_state.read().await;
        tool_settings.max_tool_rounds.max(1)
    };
    let mut all_cleaned_text = String::new();
    let mut reviewed_text = String::new();
    let mut executed_any_tool = false;
    let mut all_translations = Vec::new();
    let mut bg_generated_by_tool = false;
    let mut cue_set_by_tool = false;
    let mut stream_failure_message = None;
    let mut all_reasoning_content = String::new();
    let mut final_provider_data = Vec::new();

    let mut cancel_rx = cancel_state.subscribe_cancellation(&assistant_turn_id).await;

    for round in 0..max_tool_rounds {
        memory_scope.ensure_owner_current()?;
        tracing::info!(target: "chat", "[Chat] Tool loop round {}", round + 1);
        ensure_turn_not_cancelled(cancel_state.as_ref(), &assistant_turn_id)
            .await
            .map_err(KokoroError::Chat)?;

        let round_output = super::model_round::run(
            chat_provider.as_ref(),
            client_messages.clone(),
            native_tools_enabled.then_some(native_tools.as_slice()),
            &mut cancel_rx,
            |text| async {
                let payload = build_turn_delta_payload_if_not_cancelled(
                    cancel_state.as_ref(), &assistant_turn_id, text, request.client_request_id.as_deref(),
                ).await.map_err(KokoroError::Chat)?;
                policy.emit(chat, ChatEvent::Delta(payload));
                Ok(())
            },
        ).await?;
        memory_scope.ensure_owner_current()?;
        let super::model_round::RoundOutput {
            text: round_response,
            reasoning: round_reasoning_content,
            provider_data: round_provider_data,
            native_tool_calls,
            remainder: emit_buffer,
            failure,
        } = round_output;
        let RoundResponse { text: cleaned_text, translation, tool_calls, failure } =
            parse_round_response(
                &round_response,
                native_tool_calls,
                failure,
                policy,
                &mut legacy_image_prompts,
                &mut output_warnings,
            );
        content_review::review_calls(&tool_calls).await?;
        crate::moderation::check_text(&cleaned_text)?;
        if let Some(translation) = &translation {
            crate::moderation::check_text(translation)?;
        }
        if let Some(failure) = failure {
            // Includes errors returned before the provider opened the stream.
            crate::moderation::review_text(&failure.message).await?;
            let retryable = !dispatched_tools;
            let failure_event = build_chat_error_event(failure.stage, &failure.message, &assistant_turn_id, retryable)
                .into_failure_event(Some(identity.conversation_id.clone()), Some(assistant_turn_id.clone()), Some(char_id.clone()), None);
            emit_and_persist_failure_event(
                chat, policy, state, failure_event,
                user_message_id, keep_through_message_id, &memory_scope,
            ).await;
            stream_failure_message = Some(failure.message);
            tracing::warn!(
                target: "chat",
                "[Chat] Terminating round {} and turn {} due to stream failure (timed_out={})",
                round + 1, assistant_turn_id, failure.timed_out
            );
        } else if !emit_buffer.is_empty() {
            let (cleaned_remainder, _) = parse_tool_call_tags(&emit_buffer);
            let cleaned_remainder = strip_translate_tags(&cleaned_remainder);
            if !cleaned_remainder.is_empty() {
                let payload = build_turn_delta_payload_if_not_cancelled(
                    cancel_state.as_ref(),
                    &assistant_turn_id,
                    cleaned_remainder,
                    request.client_request_id.as_deref(),
                )
                .await
                .map_err(KokoroError::Chat)?;
                policy.emit(chat, ChatEvent::Delta(payload));
            }
        }

        if let Some(translation) = translation {
            all_translations.push(translation);
        }
        merge_continuation_text(&mut all_cleaned_text, &cleaned_text);
        if crate::distribution::RESTRICT_EXPLICIT_CONTENT {
            let visible = strip_leaked_tags(&all_cleaned_text);
            crate::moderation::check_text(&all_cleaned_text)?;
            let review = content_review::review_output(
                &effective_request_message, &visible, &all_cleaned_text, &all_translations,
            );
            tokio::select! {
                biased;
                _ = wait_for_cancel_event(&mut cancel_rx) => return Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.into())),
                result = review => result?,
            }
            memory_scope.ensure_owner_current()?;
            // Release complete, approved rounds. In particular, the user needs
            // the explanation before deciding whether to approve a tool.
            if let Some(delta) = visible.strip_prefix(&reviewed_text).filter(|d| !d.is_empty()) {
                let payload = build_turn_delta_payload_if_not_cancelled(
                    cancel_state.as_ref(), &assistant_turn_id, delta.to_owned(), request.client_request_id.as_deref(),
                ).await.map_err(KokoroError::Chat)?;
                policy.emit(chat, ChatEvent::Delta(payload));
                reviewed_text = visible;
            }
        }

        // Checkpoint both completed rounds and partial replies. An empty failed
        // round retains the preceding checkpoint.
        if desktop && !request.hidden && !all_cleaned_text.is_empty()
            && (stream_failure_message.is_none() || !round_response.is_empty())
            && !cancel_state.is_cancelled(&assistant_turn_id).await
        {
            if let Some(cid) = &conversation_id {
                let draft_content = strip_leaked_tags(&all_cleaned_text);
                if !draft_content.is_empty() {
                    draft_row_id = save_visible_draft(
                        state, &char_id, cid, &assistant_turn_id, draft_row_id, &draft_content, &memory_scope,
                        if stream_failure_message.is_none() { replacement.as_mut() } else { None },
                    ).await;
                }
            }
        }
        if stream_failure_message.is_some() {
            break;
        }
        all_reasoning_content.push_str(&round_reasoning_content);
        tracing::info!(
            target: "chat",
            "[Chat] Round {} returned {} bytes and {} tool calls",
            round + 1, round_response.len(), tool_calls.len()
        );

        // No tool calls → final round
        if tool_calls.is_empty() {
            final_provider_data = round_provider_data;
            break;
        }

        // Execute tool calls and collect results
        let tool_invocations = {
            let registry = action_registry.read().await;
            tool_calls
                .iter()
                .map(|tool_call| {
                    crate::actions::executor::build_tool_invocation_from_input(
                        &registry,
                        &tool_call.name,
                        tool_call.args.clone(),
                        tool_call.tool_call_id.clone(),
                    )
                    .map_err(|error| KokoroError::Validation(error.0))
                })
                .collect::<Result<Vec<_>, _>>()?
        };
        ensure_turn_not_cancelled(cancel_state.as_ref(), &assistant_turn_id)
            .await
            .map_err(KokoroError::Chat)?;
        let allowed_tool_ids = (!desktop).then(|| native_tools.iter().map(|tool| tool.name.clone()).collect());
        let tool_scope = ToolExecutionScope {
            external_turn: external_turn.as_ref(),
            memory_scope: Some(&memory_scope),
            cue_names: cue_names.as_ref(),
            request_id: &client_request_id,
            turn_id: &assistant_turn_id,
            character_id: &char_id,
            conversation_id: Some(&identity.conversation_id),
            source: policy.source(),
            hooks: hook_runtime,
            allowed_tool_ids: allowed_tool_ids.as_ref(),
        };
        dispatched_tools = true;
        let execution_outcomes = match execute_tool_calls_with_cancellation(
            dependencies.actions.clone(),
            action_registry,
            tool_settings_state,
            &tool_scope,
            &tool_invocations,
            cancel_rx.clone(),
            Some(tool_execution_timeout()),
        )
        .await
        {
            Ok(outcomes) => outcomes,
            Err(ToolCancellationError) => {
                tracing::info!(
                    target: "chat::tools",
                    "[ToolCall] Tool execution cancelled by user for turn {}",
                    assistant_turn_id
                );
                return Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()));
            }
        };
        ensure_turn_not_cancelled(cancel_state.as_ref(), &assistant_turn_id)
            .await
            .map_err(KokoroError::Chat)?;
        let mut tool_results = Vec::new();
        let mut tool_result_messages = Vec::new();
        let mut continuation_tool_calls: Vec<serde_json::Value> = Vec::new();
        let mut continuation_tool_call_messages = Vec::new();
        let mut persisted_native_tool_results: Vec<(
            serde_json::Value,
            async_openai::types::chat::ChatCompletionRequestMessage,
        )> = Vec::new();
        let any_needs_feedback = execution_outcomes
            .iter()
            .any(|outcome| outcome.needs_feedback);
        let has_native_tool_calls = tool_calls.iter().any(|tc| tc.tool_call_id.is_some());

        executed_any_tool |= execution_outcomes.iter().any(|outcome| action_result_is_success(&outcome.result));
        for (index, outcome) in execution_outcomes.into_iter().enumerate() {
            if let Err(message) = &outcome.result {
                content_review::review_tool_error(message)?;
            }
            // Scope the trace to this turn. Providers can omit or reuse their call IDs.
            let tool_trace_id = format!("{round}:{index}");
            ensure_turn_not_cancelled(cancel_state.as_ref(), &assistant_turn_id)
                .await
                .map_err(KokoroError::Chat)?;
            tracing::info!(
                target: "tools",
                "[ToolCall] Executing: {} with args {:?}",
                outcome.invocation.name, outcome.invocation.args
            );
            if outcome.tool_id() == builtin_tool_id("set_background") {
                bg_generated_by_tool = true;
            }
            if outcome.tool_id() == builtin_tool_id("play_cue") {
                cue_set_by_tool = true;
            }

            let audit_event = build_tool_audit_event(ToolAuditInput {
                tool_id: outcome.tool_id(),
                tool_name: outcome.tool_name(),
                source: outcome.tool_source().unwrap_or("builtin"),
                server_name: outcome.tool_server_name(),
                invocation_source: policy.source(),
                risk_tags: &outcome.tool_risk_tags(),
                permission_level: outcome.tool_permission_level().unwrap_or("safe"),
                decision: outcome
                    .permission_decision
                    .as_ref()
                    .unwrap_or(&PermissionDecision::Allow),
                approved_by_user: None,
                conversation_id: Some(&identity.conversation_id),
                character_id: Some(&char_id),
            });
            tracing::info!(target: "tools", "[ToolAudit] {:?}", audit_event);

            let result = if let Err(error) = &outcome.result {
                if desktop && matches!(
                    outcome.permission_decision,
                    Some(PermissionDecision::DenyPendingApproval { .. })
                ) {
                    let approval_ctx = ToolApprovalExecutionContext {
                        memory_scope: &memory_scope,
                        cue_names: cue_names.as_ref(),
                        request_id: &client_request_id,
                        chat,
                        character_id: &char_id,
                        conversation_id: Some(&identity.conversation_id),
                        turn_id: &assistant_turn_id,
                        tool_trace_id: &tool_trace_id,
                    };
                    let (resolved_result, resolved_payload) = wait_for_tool_approval_and_execute(
                        &approval_ctx,
                        &outcome,
                        error,
                    )
                    .await?;
                    if let Err(message) = &resolved_result {
                        content_review::review_tool_error(message)?;
                    }
                    match &resolved_result {
                        Ok(result) => {
                            tracing::info!(target: "tools", "[ToolCall] {} approved => {}", outcome.tool_name(), result.message);
                        }
                        Err(error) => {
                            tracing::error!(target: "tools", "[ToolCall] {} rejected/failed after approval flow: {}", outcome.tool_name(), error);
                        }
                    }
                    ensure_turn_not_cancelled(cancel_state.as_ref(), &assistant_turn_id)
                        .await
                        .map_err(KokoroError::Chat)?;
                    emit_tool_trace_event(chat, policy, &tool_trace_id, resolved_payload);
                    ensure_turn_not_cancelled(cancel_state.as_ref(), &assistant_turn_id)
                        .await
                        .map_err(KokoroError::Chat)?;
                    resolved_result
                } else {
                    tracing::error!(target: "tools", "[ToolCall] {} failed: {}", outcome.tool_name(), error);
                    let payload = tool_error_payload(&outcome, &assistant_turn_id, error);
                    emit_tool_trace_event(chat, policy, &tool_trace_id, payload);
                    outcome.result.clone()
                }
            } else {
                if let Ok(success) = &outcome.result {
                    tracing::info!(target: "tools", "[ToolCall] {} => {}", outcome.tool_name(), success.message);
                    let payload = tool_success_payload(&outcome, &assistant_turn_id, success);
                    emit_tool_trace_event(chat, policy, &tool_trace_id, payload);
                }
                outcome.result.clone()
            };

            ensure_turn_not_cancelled(cancel_state.as_ref(), &assistant_turn_id)
                .await
                .map_err(KokoroError::Chat)?;

            if !desktop && outcome.tool_id() == builtin_tool_id("generate_image") {
                let image = result.as_ref().ok().and_then(|result| result.data.as_ref())
                    .and_then(|data| {
                        Some(ChatImage {
                            path: data.get("image_url")?.as_str()?.to_owned(),
                            prompt: data.get("prompt").and_then(serde_json::Value::as_str)
                                .unwrap_or_default().to_owned(),
                        })
                    });
                if let Some(image) = image {
                    images.push(image);
                } else {
                    media_delivery_failures.insert("Kokoro Engine could not generate the image.");
                }
            }

            tool_results.push(match &result {
                Ok(value) => format!("- {}: {}", outcome.tool_id(), value.message),
                Err(error) => format!("- {}: Error: {}", outcome.tool_id(), error),
            });

            if let Some(tool_call_id) = &outcome.invocation.tool_call_id {
                continuation_tool_calls
                    .push(assistant_tool_call_metadata_value(&outcome, tool_call_id));
                continuation_tool_call_messages.push((
                    tool_call_id.clone(),
                    // Provider-facing history must use the canonical registry id. Keep the
                    // human-readable action name in metadata for UI/audit purposes.
                    outcome.tool_id().to_string(),
                    serde_json::to_string(&outcome.invocation.args)
                        .unwrap_or_else(|_| "{}".to_string()),
                ));
                let message_text = match &result {
                    Ok(result) => result.message.clone(),
                    Err(error) => format!("Error: {}", error),
                };
                let tool_result_msg = tool_result_message(tool_call_id.clone(), message_text);
                tool_result_messages.push(tool_result_msg.clone());
                let mut metadata = tool_metadata_value(&outcome, tool_call_id, &assistant_turn_id);
                metadata["tool_trace_id"] = serde_json::Value::String(tool_trace_id);
                metadata["user_message_id"] = serde_json::json!(user_message_id);
                persisted_native_tool_results.push((metadata, tool_result_msg));
            }
        }

        if has_native_tool_calls {
            let mut assistant_tool_call_metadata_value = serde_json::json!({
                "type": "assistant_tool_calls",
                "turn_id": assistant_turn_id,
                "user_message_id": user_message_id,
                "tool_calls": continuation_tool_calls,
            });
            if !round_reasoning_content.trim().is_empty() {
                assistant_tool_call_metadata_value["reasoning_content"] =
                    serde_json::Value::String(round_reasoning_content.clone());
            }
            if !round_provider_data.is_empty() {
                assistant_tool_call_metadata_value["provider_data"] =
                    serde_json::Value::Array(round_provider_data.clone());
            }
            // Defer hidden conversation creation with the tool exchange until the
            // final transaction. Approvals keep the original selected scope.
            pending_tool_messages.push(MessageWrite::new(
                "assistant", cleaned_text.clone(), Some(assistant_tool_call_metadata_value.to_string()),
            ).with_save_id(format!("{assistant_turn_id}:call:{round}")));
            for (index, (tool_metadata, tool_message)) in persisted_native_tool_results.iter().enumerate() {
                pending_tool_messages.push(MessageWrite::new(
                    "tool", extract_message_text(tool_message), Some(tool_metadata.to_string()),
                ).with_save_id(format!("{assistant_turn_id}:result:{round}:{index}")));
            }
            client_messages.push(LlmChatMessage {
                message: assistant_tool_calls_message(
                    if cleaned_text.is_empty() {
                        None
                    } else {
                        Some(cleaned_text.clone())
                    },
                    continuation_tool_call_messages,
                ),
                reasoning_content: (!round_reasoning_content.trim().is_empty())
                    .then_some(round_reasoning_content.clone()),
                provider_data: round_provider_data,
            });
            client_messages.extend(tool_result_messages.into_iter().map(plain_llm_message));

            tracing::info!(
                target: "chat::tools",
                "[Chat] Continuing after native tool calls with assistant/tool result messages"
            );
            #[cfg(debug_assertions)]
            debug_log_rich_llm_messages(
                &format!("post-tool continuation round {}", round + 1),
                &client_messages,
            );
            continue;
        }

        // Only continue the loop if at least one tool needs its result fed back to the LLM
        if !any_needs_feedback {
            tracing::info!(target: "chat", "[Chat] No feedback-requiring tools, ending loop");
            break;
        }

        // Prompt-mode tools do not have native tool-result messages, so feed a
        // neutral tool-result summary back into the model without forcing a
        // visible reply. The next round may answer, call more tools, or end
        // with empty text.
        client_messages.push(plain_llm_message(system_message(format!(
            "[Tool results]\n{}",
            tool_results.join("\n")
        ))));
        #[cfg(debug_assertions)]
        debug_log_rich_llm_messages(
            &format!("feedback continuation round {}", round + 1),
            &client_messages,
        );
    }

    ensure_turn_not_cancelled(cancel_state.as_ref(), &assistant_turn_id)
        .await
        .map_err(KokoroError::Chat)?;
    let mut full_response = strip_leaked_tags(&all_cleaned_text);
    output_warnings.extend(media_delivery_failures.into_iter().map(str::to_owned));
    let mut canonical_response = strip_leaked_tool_results(&all_cleaned_text);
    crate::moderation::check_text(&full_response)?;
    crate::moderation::check_text(&canonical_response)?;
    crate::moderation::check_text(&all_reasoning_content)?;

    if let Some(message) = stream_failure_message {
        let mut finish_draft_row_id = draft_row_id;
        if full_response.is_empty() {
            if let Some(ref cid) = conversation_id {
                cleanup_turn_artifacts(state, cid, &assistant_turn_id, draft_row_id).await;
            }
            finish_draft_row_id = None;
        } else {
            // Partial response exists: clean up any technical tool rows from earlier rounds
            if let Some(ref cid) = conversation_id {
                cleanup_turn_artifacts(state, cid, &assistant_turn_id, None).await;
            }
            // Flush typewriter/reveal buffer in frontend
            policy.emit(chat,
                ChatEvent::TextComplete(ChatTurnTextCompleteEvent {
                    scope: ChatEventScope::default(),
                    turn_id: assistant_turn_id.to_owned(),
                    text: full_response.clone(),
                    translation_pending: Some(false),
                    translation: None,
                }),
            );
        }

        policy.emit(chat,
            ChatEvent::Finished(ChatTurnFinishEvent {
                scope: ChatEventScope {
                    client_request_id: Some(request.client_request_id.clone()),
                    conversation_id: Some(Some(identity.conversation_id.to_owned())),
                    ..Default::default()
                },
                turn_id: Some(assistant_turn_id.to_owned()),
                status: ChatFinishStatus::Error,
                assistant_message_id: Some(finish_draft_row_id),
                text: None,
                stage: None,
                code: None,
            }),
        );

        return Err(KokoroError::Llm(message));
    }

    if !desktop && full_response.is_empty() && images.is_empty() && output_warnings.is_empty() {
        if !executed_any_tool {
            return Err(KokoroError::Llm("No response from AI".into()));
        }
        // Tool results may contain internal data intended only for the model.
        // Persist a deliverable completion notice without disclosing or rerunning them.
        full_response = tool_only_completion_notice(&memory_target_language)?;
        canonical_response = full_response.clone();
    }
    if request.hidden && is_proactive_noop_response(&full_response) {
        // Hidden turns defer all writes until the final transaction.
        if let Some(ref cid) = conversation_id {
            cleanup_turn_artifacts(state, cid, &assistant_turn_id, draft_row_id).await;
        }
        policy.emit(chat,
            ChatEvent::TextComplete(ChatTurnTextCompleteEvent {
                scope: ChatEventScope::default(),
                turn_id: assistant_turn_id.to_owned(),
                text: "".to_owned(),
                translation_pending: Some(false),
                translation: None,
            }),
        );
        policy.emit(chat,
            ChatEvent::Finished(ChatTurnFinishEvent {
                scope: ChatEventScope {
                    client_request_id: Some(request.client_request_id.clone()),
                    conversation_id: Some(Some(identity.conversation_id.to_owned())),
                    ..Default::default()
                },
                turn_id: Some(assistant_turn_id.to_owned()),
                status: ChatFinishStatus::Completed,
                assistant_message_id: Some(draft_row_id),
                text: None,
                stage: None,
                code: None,
            }),
        );
        return Ok(None);
    }

    if let Some(hooks) = hook_runtime.as_ref() {
        let hook_payload = build_chat_hook_payload(
            Some(identity.conversation_id.clone()),
            &char_id,
            Some(assistant_turn_id.clone()),
            Some(request.message.clone()),
            Some(full_response.clone()),
            None,
            request.hidden,
        );
        let hook_fut = hooks.emit_best_effort(&HookEvent::AfterLlmResponse, &hook_payload);
        tokio::select! {
            biased;
            _ = wait_for_cancel_event(&mut cancel_rx) => {
                tracing::info!(
                    target: "chat",
                    "[stream_chat] Turn {} (request {}) cancelled during AfterLlmResponse hook",
                    assistant_turn_id,
                    client_request_id
                );
                return Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()));
            }
            _ = tokio::time::sleep(chat_hook_execution_timeout()) => {
                tracing::warn!(
                    target: "chat",
                    "[stream_chat] AfterLlmResponse hook timed out after {}s",
                    chat_hook_execution_timeout().as_secs()
                );
            }
            _ = hook_fut => {}
        }
    }

    let user_lang = prompt_snapshot.user_language.clone();
    let resp_lang = prompt_snapshot.response_language.clone();
    let preference = crate::ai::context::translation_preference(&user_lang, &resp_lang);
    if preference == Some(false) {
        all_translations.clear();
    }
    let translation_pending = all_translations.is_empty()
        && !full_response.is_empty()
        && preference == Some(true);

    policy.emit(chat,
        ChatEvent::TextComplete(ChatTurnTextCompleteEvent {
            scope: ChatEventScope::default(),
            turn_id: assistant_turn_id.to_owned(),
            text: full_response.clone(),
            translation_pending: Some(translation_pending),
            translation: (!all_translations.is_empty()).then(|| all_translations.join(" ")),
        }),
    );

    // Fallback translation: if main LLM missed the [TRANSLATE:...] tag, use system LLM to fill in
    if translation_pending {
        tracing::info!(
            target: "chat",
            "[Chat] Fallback check: user_lang={:?}, resp_lang={:?}",
            user_lang, resp_lang
        );
        tracing::info!(
            target: "chat",
            "[Chat] Translation missing, triggering fallback translation into {}",
            user_lang
        );
        let fallback_messages = vec![
            system_message(format!(
                "You are a translator. Translate the following text into {}. Output only the translation, nothing else.",
                user_lang
            )),
            user_text_message(full_response.clone()),
        ];
        let fallback_fut = system_provider.chat(fallback_messages, None);
        let fallback_timeout = chat_fallback_execution_timeout();
        let fallback_res = tokio::select! {
            biased;
            _ = wait_for_cancel_event(&mut cancel_rx) => {
                tracing::info!(
                    target: "chat",
                    "[stream_chat] Turn {} (request {}) cancelled during fallback translation",
                    assistant_turn_id,
                    client_request_id
                );
                return Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()));
            }
            _ = tokio::time::sleep(fallback_timeout) => {
                tracing::warn!(
                    target: "chat",
                    "[stream_chat] Turn {} fallback translation timed out after {}s",
                    assistant_turn_id,
                    fallback_timeout.as_secs()
                );
                None
            }
            res = fallback_fut => Some(res),
        };
        if let Some(res) = fallback_res {
            match res {
                Ok(translation) => {
                    let t = translation.trim().to_string();
                    if !t.is_empty() && crate::moderation::review_reply(&effective_request_message, &t).await.is_ok() {
                        tracing::info!(target: "chat", "[Chat] Fallback translation succeeded ({} chars)", t.len());
                        all_translations.push(t);
                    }
                }
                Err(e) => {
                    tracing::error!(target: "chat", "[Chat] Fallback translation failed: {}", e);
                }
            }
        }
    }

    // Fallback cue: if main LLM never called play_cue, infer via system LLM
    if desktop && !cue_set_by_tool && !full_response.is_empty() {
        tracing::info!(target: "chat", "[Chat] Cue not set by tool, triggering fallback cue analysis");
        let mut cue_messages = vec![system_message(
                crate::ai::prompts::CUE_ANALYZER_PROMPT.to_string(),
        )];
        if let Some(cues) = cue_names.as_ref() {
            let mut cues = cues.iter().cloned().collect::<Vec<_>>();
            cues.sort();
            let available_cues = cues.join(", ");
            cue_messages.push(system_message(format!(
                "Available cues for the active model: {}.\nChoose exactly one from this list, or return null if none fit.",
                if available_cues.is_empty() { "(none)" } else { &available_cues }
            )));
        }
        cue_messages.push(user_text_message(full_response.clone()));
        let valid_fallback_cues = cue_names.as_ref();
        let cue_fut = system_provider.chat(cue_messages, None);
        let cue_timeout = chat_fallback_execution_timeout();
        let cue_res = tokio::select! {
            biased;
            _ = wait_for_cancel_event(&mut cancel_rx) => {
                tracing::info!(
                    target: "chat",
                    "[stream_chat] Turn {} (request {}) cancelled during fallback cue analysis",
                    assistant_turn_id,
                    client_request_id
                );
                return Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()));
            }
            _ = tokio::time::sleep(cue_timeout) => {
                tracing::warn!(
                    target: "chat",
                    "[stream_chat] Turn {} fallback cue analysis timed out after {}s",
                    assistant_turn_id,
                    cue_timeout.as_secs()
                );
                None
            }
            res = cue_fut => Some(res),
        };
        if let Some(res) = cue_res {
            match res {
                Ok(json_str) => {
                    let clean = json_str
                        .trim()
                        .trim_start_matches("```json")
                        .trim_start_matches("```")
                        .trim_end_matches("```");
                    if let Ok(val) = serde_json::from_str::<serde_json::Value>(clean) {
                        if let Some(cue) = val.get("cue").and_then(|v| v.as_str()) {
                            let trimmed = cue.trim();
                            let is_valid = valid_fallback_cues
                                .as_ref()
                                .map(|cues| cues.contains(trimmed))
                                .unwrap_or(false);
                            if is_valid {
                                tracing::info!(target: "chat", "[Chat] Fallback cue: {}", trimmed);
                                policy.emit(chat,
                                    ChatEvent::Cue(CueEvent {
                                        scope: ChatEventScope {
                                            client_request_id: Some(Some(client_request_id.to_owned())),
                                            character_id: Some(identity.character_id.to_owned()),
                                            conversation_id: Some(Some(identity.conversation_id.to_owned())),
                                            ..Default::default()
                                        },
                                        cue: trimmed.to_owned(),
                                        source: Some("fallback-cue".to_owned()),
                                        turn_id: Some(Some(assistant_turn_id.to_owned())),
                                    }),
                                );
                            } else {
                                tracing::info!(target: "chat", "[Chat] Ignoring invalid fallback cue: {}", trimmed);
                            }
                        }
                    }
                }
                Err(e) => {
                    tracing::error!(target: "chat", "[Chat] Fallback cue analysis failed: {}", e);
                }
            }
        }
    }

    // Emit combined translation from all rounds
    if !all_translations.is_empty() {
        let combined_translation = all_translations.join(" ");
        crate::moderation::check_text(&combined_translation)?;
        final_translation = Some(combined_translation.clone());
        policy.emit(chat,
            ChatEvent::Translation(ChatTurnTranslationEvent {
                scope: ChatEventScope::default(),
                turn_id: assistant_turn_id.to_owned(),
                translation: combined_translation.to_owned(),
            }),
        );
    }

    if let Some(turn) = external_turn.as_ref() {
        use base64::Engine as _;
        for image in &images {
            match tokio::fs::read(&image.path).await {
                Ok(bytes) => {
                    crate::moderation::check_image(&bytes).await?;
                    external_media.images.push(persistence::ExternalReplyImage {
                    prompt:image.prompt.clone(), mime_type:crate::vision::server::detect_image_mime(&bytes).unwrap_or_else(|| "image/png".into()),
                    file_name:Path::new(&image.path).file_name().and_then(|name| name.to_str()).unwrap_or("image.png").into(),
                    data_base64:base64::engine::general_purpose::STANDARD.encode(bytes),
                    });
                }
                Err(_) => output_warnings.push("Kokoro Engine could not read the generated image.".into()),
            }
        }
        external_media.output_warnings = output_warnings.clone();
        let mut metadata = serde_json::json!({
            "type": "assistant_reply", "turn_id": assistant_turn_id, "user_message_id": user_message_id,
        });
        if !all_reasoning_content.trim().is_empty() { metadata["reasoning_content"] = all_reasoning_content.into(); }
        if !final_provider_data.is_empty() { metadata["provider_data"] = final_provider_data.into(); }
        pending_tool_messages.push(MessageWrite::new("assistant", &canonical_response, Some(metadata.to_string()))
            .with_save_id(format!("{client_request_id}:assistant")));
        ensure_turn_not_cancelled(cancel_state.as_ref(), &assistant_turn_id).await.map_err(KokoroError::Chat)?;
        let commit = turn.save_reply_batch(
            state,
            &canonical_response,
            final_translation.as_deref(),
            external_media.clone(),
            pending_tool_messages,
            Some(Arc::new(persistence::ExternalReplyExecution {
                speech: speech_snapshot.clone(),
                memory_provider: system_provider.clone(),
                memory_language: memory_target_language.clone(),
                memory_scope: memory_scope.clone(),
            })),
        ).await?;
        super::follow_up::schedule_external_memory_tasks(
            policy.source(),
            &request.message,
            &char_id,
            turn,
            state,
            system_provider.clone(),
            &memory_target_language,
            commit.memory_work,
            memory_scope.clone(),
        ).await;
        emit_external_reply_finished(
            chat,
            policy,
            &client_request_id,
            &assistant_turn_id,
            &turn.target.conversation_id,
            commit.assistant_message_id,
        );
        return Ok(Some(commit.assistant_message_id));
    }

    let upgrade_config = crate::config::load_memory_upgrade_config(&crate::ai::memory::memory_upgrade_config_path());
    let ingress_options = MemoryEventIngressOptions {
        enabled:upgrade_config.event_trigger_enabled,
        event_cooldown_secs:upgrade_config.event_cooldown_secs,
        intent_routing_enabled:upgrade_config.intent_routing_enabled,
    };
    let memory = {
        let _selection = state.selection.conversation_switch_lock.lock().await;
        if !request.hidden && state.is_memory_enabled() && state.external_memory.epoch() == memory_epoch
            && conversation_id.is_some()
        {
            let mut history = state.memory_history_through(&target, 10, replacement.map(|plan| plan.keep_through_message_id)).await;
            if !full_response.is_empty() {
                history.push(crate::ai::context::Message { role:"assistant".into(), content:canonical_response.clone(), metadata:None });
                history.drain(..history.len().saturating_sub(10));
            }
            Some(crate::chat::post_commit::DesktopMemoryWork {
                epoch:memory_epoch, count:state.memory_progress_for(&target).await.0, history,
                language:memory_target_language,
                event:select_memory_ingress_decision(&request.message, &ingress_options),
                structured:should_use_structured_extraction(upgrade_config.structured_memory_enabled, &ingress_options),
            })
        } else { None }
    };
    let mut post_commit = crate::chat::post_commit::DesktopPostCommit {
        scope: Some(memory_scope.clone()),
        request_id: client_request_id.clone(), turn_id: assistant_turn_id.clone(),
        character_id:char_id.clone(), conversation_id:conversation_id.clone(),
        database_generation:crate::ai::context::database_operation_generation(),
        provider:system_provider.clone(), memory,
        background:if request.allow_image_gen.unwrap_or(false) && !full_response.is_empty() && !bg_generated_by_tool {
            Some(crate::chat::post_commit::DesktopBackgroundWork {
                reply:full_response.clone(), size:window_size_state.get().await, service:imagegen_state.clone(),
            })
        } else { None },
    };

    // The assistant, its related context and native tool rows, and conversation
    // metadata become visible as committed history in one short transaction.
    if !full_response.is_empty() || !pending_tool_messages.is_empty() {
        let _selection = state.selection.conversation_switch_lock.lock().await;
        memory_scope.ensure_owner_current()?;
        let create = conversation_id.is_none();
        let target = ConversationTarget { require_character: true,
            character_id: identity.character_id.clone(),
            conversation_id: identity.conversation_id.clone(),
            create,
        };
        let mut messages = pending_tool_messages;
        if request.hidden {
            if let Some(observation) = selected_vision_observation.as_ref() {
                messages.insert(0, vision_context_write(observation, &assistant_turn_id));
            }
        }
        if !full_response.is_empty() {
            let mut metadata = serde_json::json!({
                "type": "assistant_reply",
                "turn_id": assistant_turn_id,
                "user_message_id": user_message_id,
            });
            if !all_translations.is_empty() {
                metadata["translation"] = serde_json::Value::String(all_translations.join(" "));
            }
            if !all_reasoning_content.trim().is_empty() {
                metadata["reasoning_content"] = serde_json::Value::String(all_reasoning_content);
            }
            if !final_provider_data.is_empty() {
                metadata["provider_data"] = serde_json::Value::Array(final_provider_data);
            }
            let mut final_write = MessageWrite::new("assistant", canonical_response, Some(metadata.to_string()))
                .with_save_id(format!("{assistant_turn_id}:assistant"));
            // A regeneration removes its temporary draft along with the old
            // suffix; insert the final reply rather than finalizing that row.
            if let Some(row) = draft_row_id.filter(|_| replacement.is_none()) {
                final_write = if messages.iter().any(|message| message.role == "tool") {
                    final_write.replacing_draft(row, assistant_turn_id.clone())
                } else {
                    final_write.finalizing(row, assistant_turn_id.clone())
                };
            }
            messages.push(final_write);
        }
        let retry_revision = if let Some(plan) = replacement {
            Some(plan.expected_revision)
        } else if create {
            Some(0)
        } else {
            persistence::current_revision(&state.db, &target).await.ok().flatten()
        };
        let select_on_commit = create
            && state.current_conversation_generation() == bound_generation
            && state.get_character_id().await == char_id
            && state.selection.current_conversation_id.lock().await.is_none();
        ensure_turn_not_cancelled(cancel_state.as_ref(), &assistant_turn_id).await.map_err(KokoroError::Chat)?;
        #[cfg(test)]
        if let Some(pause) = request.assistant_commit_pause.as_ref() {
            pause.entered.notify_one();
            pause.release.notified().await;
        }
        let outcome = if let Some(plan) = replacement {
            state.save_messages_replacing_locked(&target, &messages, plan, cancel_rx.as_ref()).await
        } else {
            state.save_messages_locked(&target, &messages, select_on_commit, None).await
        };
        let saved = match outcome {
            Ok(saved) => saved,
            Err(error) => {
                if let Some(expected_revision) = retry_revision.filter(|_| replacement.is_none() || matches!(error, KokoroError::ChatPersistence(_))) {
                    let runtime = &chat.events.runtime;
                    runtime.prepare_save_retry(&client_request_id, PendingChatSave {
                        target: target.clone(),
                        messages,
                        expected_revision,
                        replace_after_message_id: replacement.map(|plan| plan.keep_through_message_id),
                        turn_id: assistant_turn_id.clone(),
                        user_message_id,
                        creation_generation: create.then_some(bound_generation),
                        text: full_response.clone(),
                        has_assistant_text: !full_response.is_empty(),
                        speech: speech.clone(),
                        speech_snapshot: speech_snapshot.clone(),
                        post_commit: { post_commit.conversation_id = Some(target.conversation_id.clone()); post_commit },
                    });
                }
                return Err(error);
            }
        };
        draft_row_id = if full_response.is_empty() { None } else { saved.last().map(|row| row.id) };
        if select_on_commit {
            chat.events.runtime.event("chat-turn-scope", &serde_json::json!({
                "turn_id": assistant_turn_id, "conversation_id": target.conversation_id,
                "conversation_generation": state.current_conversation_generation(),
            }));
        }
        conversation_id = Some(target.conversation_id);
    } else {
        ensure_turn_not_cancelled(cancel_state.as_ref(), &assistant_turn_id).await.map_err(KokoroError::Chat)?;
    }

    post_commit.conversation_id = conversation_id.clone();
    post_commit.dispatch(state.clone(), chat.events.clone());

        policy.emit(chat,
            ChatEvent::Finished(ChatTurnFinishEvent {
                scope: ChatEventScope {
                    client_request_id: Some(request.client_request_id.clone()),
                    conversation_id: Some(Some(identity.conversation_id.to_owned())),
                    ..Default::default()
                },
                turn_id: Some(assistant_turn_id.to_owned()),
                status: ChatFinishStatus::Completed,
                assistant_message_id: Some(draft_row_id),
                text: None,
                stage: None,
                code: None,
            }),
        );

        Ok(draft_row_id)
    }
    .await;

    match stream_result {
        Ok(assistant_message_id) => {
            if desktop && assistant_message_id.is_some() {
                if let Some(speech) = speech {
                    let text = chat
                        .events
                        .runtime
                        .turn_text(&client_request_id)
                        .unwrap_or_default();
                    chat.speak_completed_turn(
                        client_request_id,
                        assistant_turn_id.clone(),
                        text,
                        speech,
                        speech_snapshot.clone(),
                    );
                }
            }
            Ok(StreamChatResponse {
                speech_snapshot: speech_snapshot.clone(),
                text: String::new(),
                conversation_id: identity.conversation_id.clone(),
                user_message_id,
                assistant_message_id,
                client_request_id: request.client_request_id,
                status: Some("completed".to_string()),
                translation: final_translation,
                images,
                output_warnings,
                external_media,
                newly_committed: !desktop,
            })
        }
        Err(KokoroError::Chat(message)) if is_turn_cancelled_error_message(&message) => {
            tracing::info!(
                target: "chat",
                "[Chat] Turn {} cancelled",
                assistant_turn_id
            );
            if dispatched_tools {
                tracing::warn!(
                    target: "chat::tools",
                    turn_id = %assistant_turn_id,
                    "A cancelled turn dispatched tools with potentially lasting side effects"
                );
            }
            // Remove the turn's technical rows (assistant_tool_calls/tool_result) and the
            // streaming draft, then emit the cancelled finish so the frontend reloads a
            // clean conversation.
            if let Some(ref cid) = conversation_id {
                cleanup_turn_artifacts(state, cid, &assistant_turn_id, draft_row_id).await;
            }
            policy.emit(
                chat,
                ChatEvent::Finished(ChatTurnFinishEvent {
                    scope: ChatEventScope {
                        client_request_id: Some(request.client_request_id.clone()),
                        conversation_id: Some(Some(identity.conversation_id.to_owned())),
                        ..Default::default()
                    },
                    turn_id: Some(assistant_turn_id.to_owned()),
                    status: ChatFinishStatus::Cancelled,
                    assistant_message_id: Some(None),
                    text: None,
                    stage: None,
                    code: None,
                }),
            );
            Ok(StreamChatResponse {
                text: String::new(),
                conversation_id: identity.conversation_id.clone(),
                user_message_id,
                assistant_message_id: None,
                client_request_id: request.client_request_id,
                status: Some("cancelled".to_string()),
                ..Default::default()
            })
        }
        Err(error) => {
            // Non-cancel failures keep any partial draft and already-finalized rows, but
            // the turn's technical rows must not survive as orphan tool exchanges.
            if !matches!(error, KokoroError::ChatPersistence(_)) {
                if let Some(ref cid) = conversation_id {
                    let draft = if matches!(error, KokoroError::ContentBlocked(_)) {
                        draft_row_id
                    } else {
                        None
                    };
                    cleanup_turn_artifacts(state, cid, &assistant_turn_id, draft).await;
                }
            }
            Err(error)
        }
    }
}

#[cfg(test)]
mod tests;
