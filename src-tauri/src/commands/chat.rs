use crate::ai::context::AIOrchestrator;
use crate::chat::application::{
    approve_tool_approval_inner, cancel_and_wait, recover_chat_draft_submission_inner,
    reject_tool_approval_inner, ChatDraftSubmissionStatus, ChatPolicy, ChatRequest, ChatService,
    PendingToolApprovalState, StreamChatResponse, TurnCancellationState,
};
use crate::chat::events::ChatEvents;
use crate::chat::settings::ContextSettings;
use crate::error::KokoroError;
use crate::ipc::wire::Response;
use std::sync::Arc;
use tauri::{command, Manager, State};

#[command]
#[specta::specta]
pub async fn approve_tool_approval(
    approval_request_id: String,
    approval_state: State<'_, Arc<PendingToolApprovalState>>,
) -> Result<(), KokoroError> {
    approve_tool_approval_inner(approval_state.inner().as_ref(), approval_request_id).await
}

#[command]
#[specta::specta]
pub async fn reject_tool_approval(
    approval_request_id: String,
    reason: Option<String>,
    approval_state: State<'_, Arc<PendingToolApprovalState>>,
) -> Result<(), KokoroError> {
    reject_tool_approval_inner(approval_state.inner().as_ref(), approval_request_id, reason).await
}

#[tauri::command]
#[specta::specta]
pub async fn cancel_chat_turn(
    turn_id: String,
    reason: Option<String>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    if let Some(chat) = app.try_state::<ChatService>() {
        return chat.cancel(turn_id, reason).await;
    }
    // Cancellation is still available when the AI database did not initialize.
    cancel_and_wait(
        turn_id,
        reason,
        &app.state::<Arc<crate::chat::runtime::ChatRuntimeState>>(),
        app.state::<Arc<TurnCancellationState>>().inner().clone(),
        &app.state::<Arc<PendingToolApprovalState>>(),
    )
    .await
}

#[tauri::command]
#[specta::specta]
pub fn is_chat_busy(state: State<'_, AIOrchestrator>) -> bool {
    state.is_chat_busy()
}

#[tauri::command]
#[specta::specta]
pub async fn get_context_settings(
    state: State<'_, AIOrchestrator>,
) -> Result<Response<ContextSettings>, KokoroError> {
    Ok(Response(ContextSettings::current(&state).await))
}

#[tauri::command]
#[specta::specta]
pub async fn set_context_settings(
    state: State<'_, AIOrchestrator>,
    settings: ContextSettings,
) -> Result<(), KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "chat", "set context settings")?;
    settings
        .save(
            &state,
            &crate::utils::paths::app_data_dir().join("context_settings.json"),
        )
        .await
}

#[tauri::command]
#[specta::specta]
pub(crate) fn finish_chat_playback(
    window: tauri::Window,
    request_id: String,
    error: Option<String>,
    media_lease: Option<String>,
    media_clean: Option<bool>,
    events: State<'_, ChatEvents>,
    media: State<'_, crate::voice_media::VoiceMediaRegistry>,
) {
    if let Some(token) = media_lease.as_deref() {
        if !media.finish_playback(
            window.label(),
            &request_id,
            token,
            media_clean == Some(true),
        ) {
            return; // stale or foreign media ACK cannot release chat playback
        }
    }
    events.finish_playback(&request_id, window.label(), media_lease.as_deref(), error);
}

#[tauri::command]
#[specta::specta]
pub async fn get_chat_runtime_snapshot(
    state: State<'_, AIOrchestrator>,
    runtime: State<'_, Arc<crate::chat::runtime::ChatRuntimeState>>,
) -> Result<Response<Vec<crate::chat::runtime::ChatTurnSnapshot>>, KokoroError> {
    let (conversation, _) = state.conversation_state_snapshot().await;
    Ok(Response(
        runtime.desktop_snapshots(conversation.as_deref()).1,
    ))
}

#[tauri::command]
#[specta::specta]
pub async fn get_chat_view(
    state: State<'_, AIOrchestrator>,
    runtime: State<'_, Arc<crate::chat::runtime::ChatRuntimeState>>,
    known_version: Option<crate::chat::runtime::ChatViewVersion>,
) -> Result<Response<Option<crate::chat::runtime::ChatViewSnapshot>>, KokoroError> {
    let _view = crate::ipc::admit_in(&state.lifecycle, "chat-ipc", "view")?;
    crate::chat::runtime::get_chat_view(&state, &runtime, known_version)
        .await
        .map(Response)
}

#[tauri::command]
#[specta::specta]
pub async fn recover_chat_draft_submission(
    state: State<'_, AIOrchestrator>,
    runtime: State<'_, Arc<crate::chat::runtime::ChatRuntimeState>>,
    character_id: String,
    client_request_id: String,
) -> Result<Response<ChatDraftSubmissionStatus>, KokoroError> {
    let _draft = crate::ipc::admit_in(&state.lifecycle, "chat-ipc", "recover-draft")?;
    recover_chat_draft_submission_inner(&state.db, &runtime, &character_id, &client_request_id)
        .await
        .map(Response)
}

/// The IPC future only waits on the application task; dropping a WebView cannot
/// drop execution. Every producer enters this same idempotent admission path.
#[tauri::command]
#[specta::specta]
pub async fn stream_chat(
    app: tauri::AppHandle,
    request: ChatRequest,
) -> Result<Response<StreamChatResponse>, KokoroError> {
    let chat = app
        .try_state::<ChatService>()
        .ok_or_else(|| KokoroError::Chat("AI is not available".into()))?;
    chat.submit(request, ChatPolicy::Desktop)
        .await
        .map(Response)
}

#[tauri::command]
#[specta::specta]
pub async fn retry_chat_persistence(
    app: tauri::AppHandle,
    client_request_id: String,
) -> Result<Response<StreamChatResponse>, KokoroError> {
    let chat = app
        .try_state::<ChatService>()
        .ok_or_else(|| KokoroError::Chat("AI is not available".into()))?;
    chat.retry_chat_persistence(client_request_id)
        .await
        .map(Response)
}
