use crate::error::KokoroError;
use crate::ipc::{
    events::Live2dProfileUpdated,
    wire::{emit, Response},
};
use crate::live2d::{
    cue_suggestions, Live2dCueMap, Live2dModelInfo, Live2dModelProfile, Live2dStore,
};
use crate::llm::service::LlmService;
use std::path::PathBuf;
use tauri::AppHandle;

#[tauri::command]
#[specta::specta]
pub async fn import_live2d_zip(app: AppHandle, zip_path: String) -> Result<String, KokoroError> {
    let _import = crate::ipc::admit_operation(&app, "live2d-library", "zip-import")?;
    model_store()
        .map_err(KokoroError::Internal)?
        .import_zip(zip_path)
}

#[tauri::command]
#[specta::specta]
pub async fn list_live2d_models(_app: AppHandle) -> Result<Vec<Live2dModelInfo>, KokoroError> {
    model_store().map_err(KokoroError::Internal)?.list_models()
}

#[tauri::command]
#[specta::specta]
pub async fn delete_live2d_model(app: AppHandle, model_name: String) -> Result<(), KokoroError> {
    let _remove = crate::ipc::admit_operation(&app, "live2d-library", "delete")?;
    model_store()
        .map_err(KokoroError::Internal)?
        .delete_model(model_name)
}

#[tauri::command]
#[specta::specta]
pub async fn rename_live2d_model(
    app: AppHandle,
    model_path: String,
    new_name: String,
) -> Result<String, String> {
    let _rename = crate::ipc::admit_operation(&app, "live2d-library", "rename")
        .map_err(|error| error.to_string())?;
    model_store()?.rename_model(model_path, new_name)
}

#[tauri::command]
#[specta::specta]
pub async fn import_live2d_folder(
    app: AppHandle,
    model_json_path: String,
) -> Result<String, KokoroError> {
    let _import = crate::ipc::admit_operation(&app, "live2d-library", "folder-import")?;
    model_store()
        .map_err(KokoroError::Internal)?
        .import_folder(model_json_path)
}

#[tauri::command]
#[specta::specta]
pub async fn export_live2d_model(
    app: AppHandle,
    model_path: String,
    export_path: String,
) -> Result<String, String> {
    let _export = crate::ipc::admit_operation(&app, "live2d-library", "export")
        .map_err(|error| error.to_string())?;
    model_store()?.export_model(model_path, export_path)
}

#[tauri::command]
#[specta::specta]
pub async fn get_live2d_model_profile(
    _app: AppHandle,
    model_path: String,
) -> Result<Response<Live2dModelProfile>, String> {
    model_store()?.profile(&model_path).map(Response)
}

#[tauri::command]
#[specta::specta]
pub async fn suggest_live2d_cues(
    app: AppHandle,
    llm_state: tauri::State<'_, LlmService>,
    model_path: String,
    language: String,
) -> Result<Response<Live2dCueMap>, String> {
    let _operation =
        crate::ipc::admit_operation(&app, "live2d", "suggest-cues").map_err(|_| "failed")?;
    let profile = model_store()?.profile(&model_path)?;
    let (config, _, provider) = llm_state.execution_snapshot().await;
    if !config.providers.iter().any(|provider| provider.enabled) {
        return Err("unavailable".into());
    }
    cue_suggestions::suggest(&profile, &language, provider.as_ref())
        .await
        .map(Response)
}

#[tauri::command]
#[specta::specta]
pub async fn save_live2d_model_profile(
    app: AppHandle,
    profile: Live2dModelProfile,
) -> Result<Response<Live2dModelProfile>, String> {
    let merged = model_store()?.save_profile(profile)?;
    let _ = emit(&app, Live2dProfileUpdated(merged.clone()));
    Ok(Response(merged))
}

#[tauri::command]
#[specta::specta]
pub async fn set_active_live2d_model(
    _app: AppHandle,
    model_path: Option<String>,
) -> Result<(), String> {
    model_store()?.set_active_model(model_path.as_deref())
}

fn model_store() -> Result<Live2dStore, String> {
    crate::utils::paths::try_app_data_dir()
        .map(Live2dStore::new)
        .map_err(|error| error.to_string())
}

pub(crate) fn legacy_app_data_dir() -> PathBuf {
    crate::utils::paths::app_data_dir()
}
