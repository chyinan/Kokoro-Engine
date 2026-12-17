use crate::error::KokoroError;
use crate::moderation;
use crate::vision::capture::{list_screens, CaptureOptions, ScreenInfo};
use crate::vision::config::VisionConfig;
use crate::vision::context::{VisionObservation, VisionObservationSource};
use crate::vision::server::VisionServer;
use crate::vision::watcher::VisionWatcher;
use std::sync::Arc;
use tauri::{AppHandle, State};
use tokio::sync::Mutex;

#[tauri::command]
#[specta::specta]
pub async fn upload_vision_image(
    app_handle: AppHandle,
    state: State<'_, Arc<Mutex<VisionServer>>>,
    file_bytes: Vec<u8>,
    filename: String,
) -> Result<String, KokoroError> {
    let _upload = crate::ipc::admit_operation(&app_handle, "vision", "local-upload")?;
    moderation::check_image(&file_bytes).await?;
    let server = state.lock().await;
    server
        .upload(&file_bytes, &filename)
        .map_err(KokoroError::ExternalService)
}

#[tauri::command]
#[specta::specta]
pub async fn get_vision_config(
    state: State<'_, VisionWatcher>,
) -> Result<VisionConfig, KokoroError> {
    let config = state.config.read().await;
    Ok(config.clone())
}

#[tauri::command]
#[specta::specta]
pub async fn list_vision_screens(
    state: State<'_, VisionWatcher>,
) -> Result<Vec<ScreenInfo>, KokoroError> {
    let mut task = state
        .work_scope()
        .spawn_blocking("enumerate-screens", list_screens)
        .map_err(|error| KokoroError::ExternalService(error.to_string()))?;
    task.join()
        .await
        .map_err(|error| KokoroError::ExternalService(error.to_string()))?
        .map_err(KokoroError::ExternalService)
}

#[tauri::command]
#[specta::specta]
pub async fn save_vision_config(
    app_handle: AppHandle,
    state: State<'_, VisionWatcher>,
    config: VisionConfig,
) -> Result<(), KokoroError> {
    let _save = state
        .work_scope()
        .lease("save-config")
        .map_err(|error| KokoroError::ExternalService(error.to_string()))?;
    let path = crate::utils::paths::app_data_dir().join("vision_config.json");
    state.save_and_apply(&path, config, app_handle).await
}

#[tauri::command]
#[specta::specta]
pub async fn start_vision_watcher(
    app_handle: AppHandle,
    state: State<'_, VisionWatcher>,
) -> Result<(), KokoroError> {
    state
        .start(app_handle)
        .await
        .map_err(KokoroError::ExternalService)
}

#[tauri::command]
#[specta::specta]
pub async fn stop_vision_watcher(state: State<'_, VisionWatcher>) -> Result<(), KokoroError> {
    state.stop().await.map_err(KokoroError::ExternalService)
}

#[tauri::command]
#[specta::specta]
pub async fn set_vision_text_input_focused(
    state: State<'_, VisionWatcher>,
    focused: bool,
) -> Result<(), KokoroError> {
    state.context.set_text_input_focus_state(focused).await;
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn capture_screen_now(
    state: State<'_, VisionWatcher>,
    llm_service: State<'_, crate::llm::service::LlmService>,
) -> Result<String, KokoroError> {
    let work = state.work_scope();
    let _analysis = work
        .lease("manual-analysis")
        .map_err(|error| KokoroError::ExternalService(error.to_string()))?;
    let stop = work.token();
    let config = state.config.read().await.clone();
    if !config.vlm_enabled {
        return Err(KokoroError::ExternalService(
            "Screen VLM is disabled".to_string(),
        ));
    }
    let captured = state
        .capture(CaptureOptions {
            display_id: config.display_id.clone(),
            region: config.vlm_region,
        })
        .await
        .map_err(KokoroError::ExternalService)?;
    if let Some(warning) = captured.warning.clone() {
        state.context.set_last_error(warning).await;
    }
    let client = state.client.clone();
    let captured_at = chrono::Utc::now();
    let description = tokio::select! {
        biased;
        _ = stop.cancelled() => {
            return Err(KokoroError::ExternalService(crate::lifecycle::Stopping.to_string()));
        }
        result = crate::vision::watcher::analyze_screenshot(
            &client,
            &config,
            &captured.jpeg_bytes,
            Some(&llm_service),
        ) => result.map_err(|message| {
            moderation::from_code(&message).unwrap_or(KokoroError::ExternalService(message))
        })?,
    };
    state
        .context
        .record_manual_observation(VisionObservation {
            id: uuid::Uuid::new_v4().to_string(),
            frame_id: None,
            captured_at,
            analyzed_at: chrono::Utc::now(),
            summary: description.clone(),
            source: VisionObservationSource::ManualTool,
        })
        .await;
    Ok(description)
}
