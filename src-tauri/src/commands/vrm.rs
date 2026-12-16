//! Shared VRM library for both desktop windows and distribution channels.
use crate::ai::context::{acquire_database_operation_read_guard, AIOrchestrator};
use crate::error::KokoroError;
use crate::ipc::{admit_operation, events::VrmModelImported, wire::emit};
use crate::utils::paths::try_app_data_dir;
use crate::vrm::{self, VrmModelInfo};
use sqlx::SqlitePool;
use std::path::Path;
use tauri::{http, AppHandle, State};

#[tauri::command]
#[specta::specta]
pub async fn import_vrm_model(app: AppHandle, path: String) -> Result<VrmModelInfo, KokoroError> {
    let work = admit_operation(&app, "vrm-library", "import")?;
    let model = tokio::task::spawn_blocking(move || {
        let _work = work;
        vrm::import_model(&try_app_data_dir()?, Path::new(&path))
    })
    .await
    .map_err(|e| KokoroError::Internal(e.to_string()))??;
    // Reimporting a missing file repairs an existing selection without editing the character.
    let _ = emit(&app, VrmModelImported(model.id.clone()));
    Ok(model)
}

#[tauri::command]
#[specta::specta]
pub async fn list_vrm_models(app: AppHandle) -> Result<Vec<VrmModelInfo>, KokoroError> {
    let work = admit_operation(&app, "vrm-library", "list")?;
    tokio::task::spawn_blocking(move || {
        let _work = work;
        vrm::list_models(&try_app_data_dir()?)
    })
    .await
    .map_err(|e| KokoroError::Internal(e.to_string()))?
}

#[tauri::command]
#[specta::specta]
pub async fn delete_vrm_model(
    app: AppHandle,
    state: State<'_, AIOrchestrator>,
    id: String,
) -> Result<(), KokoroError> {
    let _work = admit_operation(&app, "vrm-library", "delete")?;
    let _guard = acquire_database_operation_read_guard().await;
    delete_unused_model(&state.db, &try_app_data_dir()?, &id).await
}

async fn delete_unused_model(pool: &SqlitePool, root: &Path, id: &str) -> Result<(), KokoroError> {
    if id == vrm::DEFAULT_MODEL_ID {
        return Err(KokoroError::Validation("vrm_model_built_in".into()));
    }
    // Check all characters under a write reservation, including inactive ones.
    let mut transaction = pool.begin_with("BEGIN IMMEDIATE").await?;
    let in_use: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM characters WHERE CASE WHEN json_valid(runtime_profile_json)
         THEN json_extract(runtime_profile_json, '$.vrm_model') END = ?)",
    )
    .bind(id)
    .fetch_one(&mut *transaction)
    .await?;
    if in_use {
        return Err(KokoroError::Validation("vrm_model_in_use".into()));
    }
    vrm::delete_model(root, id)?;
    transaction.commit().await?;
    Ok(())
}

// Keep large binary payloads off the JSON IPC transport and WebView event loop.
pub(crate) fn serve_model(
    context: tauri::UriSchemeContext<'_, tauri::Wry>,
    request: http::Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    if !crate::distribution::allows_avatar_request(context.webview_label(), request.method()) {
        responder.respond(
            http::Response::builder()
                .status(403)
                .body(Vec::<u8>::new())
                .unwrap(),
        );
        return;
    }
    let admission = admit_operation(context.app_handle(), "vrm-library", "read");
    tauri::async_runtime::spawn_blocking(move || {
        let id = request.uri().path().strip_prefix('/').unwrap_or_default();
        let response = http::Response::builder()
            .header("Access-Control-Allow-Origin", "*")
            .header("Cache-Control", "no-store");
        let reply = match admission {
            Ok(_work) if request.method() == http::Method::GET && vrm::is_valid_model_id(id) => {
                match try_app_data_dir().and_then(|root| vrm::read_model(&root, id)) {
                    Ok(bytes) => response
                        .header("Content-Type", "model/gltf-binary")
                        .body(bytes),
                    Err(_) => response.status(404).body(Default::default()),
                }
            }
            _ => response.status(403).body(Default::default()),
        };
        responder.respond(reply.expect("static VRM response headers"));
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn another_characters_selection_blocks_library_deletion() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query("CREATE TABLE characters (runtime_profile_json TEXT)")
            .execute(&pool)
            .await
            .unwrap();
        let id = "a".repeat(64);
        sqlx::query("INSERT INTO characters VALUES (''), ('{}'), (json_object('vrm_model', ?))")
            .bind(&id)
            .execute(&pool)
            .await
            .unwrap();
        let profile = tempfile::tempdir().unwrap();
        assert_eq!(
            delete_unused_model(&pool, profile.path(), &id).await,
            Err(KokoroError::Validation("vrm_model_in_use".into()))
        );
    }
}
