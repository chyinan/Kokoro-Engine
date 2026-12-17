use super::live2d::legacy_app_data_dir;
use crate::ai::context::AIOrchestrator;
use crate::characters::activation::ActivationCoordinator;
use crate::chat::event_payloads::CueEvent;
use crate::error::KokoroError;
use crate::ipc::wire::emit;
use crate::live2d::{Live2dCueMap, Live2dStore};
use serde::Serialize;
use tauri::State;

#[derive(Serialize, specta::Type)]
pub struct CharacterState {
    pub name: String,
    pub current_cue: String,
    pub mood: f32,
    pub is_speaking: bool,
}

#[derive(Serialize, specta::Type)]
pub struct ChatResponse {
    pub text: String,
    pub cue: String,
    pub mood_delta: f32,
}

async fn current_cues(
    state: &AIOrchestrator,
    coordinator: &ActivationCoordinator,
) -> Result<Live2dCueMap, KokoroError> {
    let library = Live2dStore::new(legacy_app_data_dir());
    if let Some(committed) = coordinator.get_committed(&state.db).await? {
        if committed.runtime.vrm_model.is_some() {
            return Ok(library
                .runtime_cue_map(&committed.runtime)
                .unwrap_or_default());
        }
    }
    Ok(library
        .active_profile()
        .map(|profile| profile.cue_map)
        .unwrap_or_default())
}

/// Returns the current character state for avatar sync.
#[tauri::command]
#[specta::specta]
pub async fn get_character_state(
    state: State<'_, AIOrchestrator>,
    coordinator: State<'_, ActivationCoordinator>,
) -> Result<CharacterState, KokoroError> {
    let name = state.get_character_id().await;
    let cues = current_cues(&state, &coordinator).await?;
    let current_cue = if cues.contains_key("neutral") {
        "neutral".to_string()
    } else {
        cues.into_keys().next().unwrap_or_else(|| "neutral".into())
    };

    Ok(CharacterState {
        name,
        current_cue,
        mood: 0.5,
        is_speaking: false,
    })
}

#[tauri::command]
#[specta::specta]
pub async fn play_cue(
    app: tauri::AppHandle,
    state: State<'_, AIOrchestrator>,
    coordinator: State<'_, ActivationCoordinator>,
    cue: String,
) -> Result<CharacterState, KokoroError> {
    let trimmed = cue.trim();
    if trimmed.is_empty() {
        return Err(KokoroError::Validation("Cue cannot be empty".to_string()));
    }

    let cues = current_cues(&state, &coordinator).await?;
    if !cues.contains_key(trimmed) {
        let available_cues = cues.keys().cloned().collect::<Vec<_>>().join(", ");
        return Err(KokoroError::Validation(format!(
            "Unknown cue '{}'. Available configured cues: {}",
            trimmed,
            if available_cues.is_empty() {
                "(none)"
            } else {
                &available_cues
            }
        )));
    }

    let _ = emit(
        &app,
        CueEvent {
            cue: trimmed.into(),
            source: Some("manual".into()),
            ..Default::default()
        },
    );

    let name = state.get_character_id().await;
    Ok(CharacterState {
        name,
        current_cue: trimmed.to_string(),
        mood: 0.5,
        is_speaking: false,
    })
}

/// Legacy command kept for compatibility.
/// Real chat flow must use `stream_chat`.
#[tauri::command]
#[specta::specta]
pub async fn send_message(message: String) -> Result<ChatResponse, KokoroError> {
    if message.trim().is_empty() {
        return Err(KokoroError::Validation(
            "Message cannot be empty".to_string(),
        ));
    }

    Err(KokoroError::Validation(
        "send_message is deprecated. Use stream_chat for real responses.".to_string(),
    ))
}
