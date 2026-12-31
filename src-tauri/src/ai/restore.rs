//! Restore app-wide preferences first. A committed character is authoritative for its own session.
use super::context::{history::load_history_window, AIOrchestrator};
use crate::characters::activation::ActivationCoordinator;
use crate::lifecycle::AppLifecycle;
use crate::vision::config::VisionConfig;
use std::path::Path;

pub(crate) async fn initialize(
    directory: &Path,
    vision: &VisionConfig,
    coordinator: &ActivationCoordinator,
    lifecycle: AppLifecycle,
) -> anyhow::Result<AIOrchestrator> {
    std::fs::create_dir_all(directory)?;
    let db_path = directory.join("kokoro.db");
    let state = AIOrchestrator::open_file_with_lifecycle(&db_path, lifecycle).await?;
    crate::chat::settings::restore_preferences(&state, directory).await;
    if let Some(prompt) =
        crate::config::load_jailbreak_prompt(&directory.join("jailbreak_prompt.json"))
            .filter(|prompt| !prompt.is_empty())
    {
        state.set_jailbreak_prompt(prompt).await;
    }
    state
        .set_vision_context_history_mode(vision.vision_context_history_mode.clone())
        .await;
    if let Some(profile) =
        crate::commands::context::load_user_profile_settings_from_app_data(directory)
    {
        state.set_user_name(profile.user_name).await;
    }

    match crate::commands::characters::recover_committed_character_runtime_for_startup(
        coordinator,
        &state,
        directory,
    )
    .await
    {
        Ok(Some(committed)) => {
            state.clear_runtime_degraded().await;
            tracing::info!(target: "ai", revision = committed.revision, "Restored committed character");
        }
        Ok(None) => {
            state.clear_runtime_degraded().await;
            if let Err(error) = restore_legacy_selection(&state, directory).await {
                tracing::warn!(target: "ai", %error, "Could not restore the legacy conversation");
            }
        }
        Err(error) => {
            let reason = format!("Failed to restore committed character runtime: {error}");
            tracing::error!(target: "ai", "{reason}");
            state.set_runtime_degraded(Some(reason)).await;
            state.reset_history_and_boundary().await;
        }
    }
    Ok(state)
}

async fn restore_legacy_selection(
    state: &AIOrchestrator,
    directory: &Path,
) -> Result<(), sqlx::Error> {
    let read_id = |file: &str, field: &str| {
        let json = crate::config::load_optional_json_config::<serde_json::Value>(
            &directory.join(file),
            "SELECTION",
        )?;
        json[field]
            .as_str()
            .filter(|id| !id.trim().is_empty())
            .map(str::to_owned)
    };
    if let Some(id) = read_id("active_character_id.json", "character_id") {
        state.set_character_id(id).await;
    }
    let Some(id) = read_id("current_conversation_id.json", "conversation_id") else {
        return Ok(());
    };
    let character = state.get_character_id().await;
    let mut tx = state.db.begin().await?;
    let owned: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM conversations WHERE id = ? AND character_id = ?)",
    )
    .bind(&id)
    .bind(character)
    .fetch_one(&mut *tx)
    .await?;
    if !owned {
        return Ok(());
    }
    let rows = load_history_window(&mut tx, &id).await?;
    tx.commit().await?;
    state.sync_history_from_rows(rows).await;
    *state.selection.current_conversation_id.lock().await = Some(id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn startup_opens_literal_profile_directory() {
        let root = tempfile::tempdir().unwrap();
        for name in ["ordinary profile", "literal%20profile"] {
            let profile = root.path().join(name);
            let state = initialize(
                &profile,
                &VisionConfig::default(),
                &ActivationCoordinator::default(),
                AppLifecycle::new(),
            )
            .await
            .unwrap();
            let exists: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'memories'",
            )
            .fetch_one(&state.db)
            .await
            .unwrap();
            assert_eq!(exists, 1);
            state.db.close().await;
            assert!(profile.join("kokoro.db").is_file());
        }
        assert!(!root.path().join("literal profile").exists());
    }

    #[tokio::test]
    async fn legacy_selection_only_restores_owned_history_and_keeps_the_latest_window() {
        let root = tempfile::tempdir().unwrap();
        let state = AIOrchestrator::new("sqlite::memory:").await.unwrap();
        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('chat','alice','test','','')")
            .execute(&state.db).await.unwrap();
        for i in 0..25 {
            sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, created_at) VALUES ('chat','user',?,'')")
                .bind(i.to_string()).execute(&state.db).await.unwrap();
        }
        let conversation = root.path().join("current_conversation_id.json");
        let character = root.path().join("active_character_id.json");
        std::fs::write(&character, r#"{"character_id":"bob"}"#).unwrap();
        for id in ["deleted", "chat"] {
            std::fs::write(
                &conversation,
                serde_json::json!({"conversation_id":id}).to_string(),
            )
            .unwrap();
            restore_legacy_selection(&state, root.path()).await.unwrap();
            assert!(state
                .selection
                .current_conversation_id
                .lock()
                .await
                .is_none());
            assert!(state.selection.history.lock().await.is_empty());
        }
        std::fs::write(&character, r#"{"character_id":"alice"}"#).unwrap();
        restore_legacy_selection(&state, root.path()).await.unwrap();
        assert_eq!(
            state
                .selection
                .current_conversation_id
                .lock()
                .await
                .as_deref(),
            Some("chat")
        );
        let history = state.selection.history.lock().await;
        assert_eq!(
            history.len(),
            super::super::context::MAX_IN_MEMORY_HISTORY_MESSAGES
        );
        assert_eq!(history.front().unwrap().content, "5");
        assert_eq!(history.back().unwrap().content, "24");
    }
}
