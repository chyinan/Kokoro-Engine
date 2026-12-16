use crate::ai::context::history::HistoryDeletionTarget;
use crate::ai::context::AIOrchestrator;
use crate::error::KokoroError;
use crate::ipc::wire::Response;
use crate::llm::messages::{system_message, user_text_message};
use crate::llm::provider::{build_openai_client, create_chat};
use crate::utils::paths::try_app_data_dir;
use tauri::{AppHandle, State};

pub use crate::config::MemoryUpgradeConfig;

fn memory_upgrade_config_path() -> std::path::PathBuf {
    crate::ai::memory::memory_upgrade_config_path()
}

const USER_PROFILE_SETTINGS_FILE: &str = "user_profile.json";

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, specta::Type)]
pub struct UserProfileSettings {
    pub user_name: String,
    pub user_persona: String,
}

impl Default for UserProfileSettings {
    fn default() -> Self {
        Self {
            user_name: "User".to_string(),
            user_persona: String::new(),
        }
    }
}

fn user_profile_settings_path(app_data: &std::path::Path) -> std::path::PathBuf {
    app_data.join(USER_PROFILE_SETTINGS_FILE)
}

pub fn load_user_profile_settings_from_app_data(
    app_data: &std::path::Path,
) -> Option<UserProfileSettings> {
    crate::config::load_optional_json_config(&user_profile_settings_path(app_data), "USER_PROFILE")
}

fn update_user_profile_settings(
    app_data: &std::path::Path,
    update: impl FnOnce(&mut UserProfileSettings),
) -> Result<(), KokoroError> {
    crate::config::update_json_config(
        &user_profile_settings_path(app_data),
        "USER_PROFILE",
        update,
    )
}

#[tauri::command]
#[specta::specta]
pub async fn set_memory_upgrade_config(config: MemoryUpgradeConfig) -> Result<(), KokoroError> {
    crate::config::save_memory_upgrade_config(&memory_upgrade_config_path(), &config)
}

#[tauri::command]
#[specta::specta]
pub async fn get_memory_upgrade_config() -> Result<Response<MemoryUpgradeConfig>, KokoroError> {
    Ok(Response(crate::config::load_memory_upgrade_config(
        &memory_upgrade_config_path(),
    )))
}

#[tauri::command]
#[specta::specta]
pub async fn get_memory_observability_summary(
    state: State<'_, AIOrchestrator>,
) -> Result<Response<crate::ai::memory::MemoryObservabilitySummary>, KokoroError> {
    let _admission = crate::ipc::admit_in(&state.lifecycle, "context", "read memory summary")?;
    state
        .memory_manager
        .memory_observability_summary()
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))
        .map(Response)
}

#[tauri::command]
#[specta::specta]
pub async fn get_latest_memory_write_event(
    state: State<'_, AIOrchestrator>,
) -> Result<Response<Option<crate::ai::memory::MemoryWriteEventRecord>>, KokoroError> {
    let _admission = crate::ipc::admit_in(&state.lifecycle, "context", "read memory write event")?;
    state
        .memory_manager
        .latest_memory_write_event()
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))
        .map(Response)
}

#[tauri::command]
#[specta::specta]
pub async fn get_latest_memory_retrieval_log(
    state: State<'_, AIOrchestrator>,
) -> Result<Response<Option<crate::ai::memory::MemoryRetrievalLogRecord>>, KokoroError> {
    let _admission =
        crate::ipc::admit_in(&state.lifecycle, "context", "read memory retrieval log")?;
    state
        .memory_manager
        .latest_memory_retrieval_log()
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))
        .map(Response)
}

#[tauri::command]
#[specta::specta]
pub async fn get_latest_memory_retrieval_eval_summary(
    state: State<'_, AIOrchestrator>,
) -> Result<Response<Option<crate::ai::memory::MemoryRetrievalEvalSummary>>, KokoroError> {
    let _admission = crate::ipc::admit_in(&state.lifecycle, "context", "read memory evaluations")?;
    state
        .memory_manager
        .latest_memory_retrieval_eval_summary()
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))
        .map(Response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_profile_updates_keep_both_fields() {
        let temp_dir = tempfile::tempdir().unwrap();
        let app_data = temp_dir.path();
        let start = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                start.wait();
                update_user_profile_settings(app_data, |profile| profile.user_name = "Ada".into())
                    .unwrap();
            });
            start.wait();
            update_user_profile_settings(app_data, |profile| {
                profile.user_persona = "Writer".into()
            })
            .unwrap();
        });
        let profile = load_user_profile_settings_from_app_data(app_data).unwrap();
        assert_eq!(profile.user_name, "Ada");
        assert_eq!(profile.user_persona, "Writer");
    }

    #[test]
    fn partial_profile_update_preserves_unreadable_data() {
        let temp_dir = tempfile::tempdir().unwrap();
        let app_data = temp_dir.path();
        let path = user_profile_settings_path(app_data);
        std::fs::write(&path, r#"{"user_name":"Ada","#).unwrap();

        let result = update_user_profile_settings(app_data, |profile| {
            profile.user_persona = "Writer".into()
        });
        assert!(result.is_err());
        assert_eq!(
            std::fs::read_to_string(path).unwrap(),
            r#"{"user_name":"Ada","#
        );
    }

    #[test]
    fn memory_upgrade_config_roundtrip_uses_shared_path_rules() {
        let path = memory_upgrade_config_path();
        assert!(
            path.ends_with("com.chyin.kokoro/memory_upgrade_config.json")
                || path.ends_with("com.chyin.kokoro\\memory_upgrade_config.json")
        );
    }

    #[cfg(feature = "steam")]
    #[test]
    fn steam_rejects_jailbreak_access_and_leaves_shared_files_untouched() {
        assert!(matches!(
            jailbreak_prompt_path(),
            Err(KokoroError::Unauthorized(_))
        ));
        let profile = tempfile::tempdir().unwrap();
        let path = profile.path().join("jailbreak_prompt.json");
        let backup = profile.path().join(".jailbreak_prompt.json.backup");
        let saved = r#"{"prompt":"community only"}"#;
        std::fs::write(&backup, saved).unwrap();
        assert_eq!(crate::config::load_jailbreak_prompt(&path), None);
        assert!(!path.exists());
        for contents in [saved, "incomplete"] {
            std::fs::write(&path, contents).unwrap();
            assert_eq!(crate::config::load_jailbreak_prompt(&path), None);
            assert_eq!(std::fs::read_to_string(&path).unwrap(), contents);
            assert_eq!(std::fs::read_to_string(&backup).unwrap(), saved);
        }
    }

    #[cfg(not(feature = "steam"))]
    #[tokio::test]
    async fn jailbreak_prompt_recovers_from_backup_when_target_corrupted() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let jailbreak_path = temp_dir.path().join("jailbreak_prompt.json");
        let backup_path = temp_dir.path().join(".jailbreak_prompt.json.backup");

        // 1. Write corrupted content to target
        std::fs::write(&jailbreak_path, "INVALID_CORRUPTED_JSON{{{{").expect("write corrupted");

        // 2. Write valid prompt to backup
        let valid_json = serde_json::to_string(&crate::config::JailbreakConfig {
            prompt: "system prompt to be recovered".to_string(),
        })
        .unwrap();
        std::fs::write(&backup_path, valid_json).expect("write backup");

        // 3. Create orchestrator
        let orchestrator = AIOrchestrator::new("sqlite::memory:").await.unwrap();

        // 4. Perform load / startup recovery
        let prompt_opt = crate::config::load_jailbreak_prompt(&jailbreak_path);
        assert_eq!(
            prompt_opt,
            Some("system prompt to be recovered".to_string())
        );

        if let Some(ref prompt) = prompt_opt {
            orchestrator.set_jailbreak_prompt(prompt.clone()).await;
        }

        // Verify MEMORY is recovered
        assert_eq!(
            orchestrator.get_jailbreak_prompt().await,
            Some("system prompt to be recovered".to_string())
        );

        // Verify DISK target is recovered and parseable
        let disk_content = std::fs::read_to_string(&jailbreak_path).expect("read restored target");
        let disk_val: crate::config::JailbreakConfig =
            serde_json::from_str(&disk_content).expect("parse restored target");
        assert_eq!(disk_val.prompt, "system prompt to be recovered");

        // Verify NEXT STARTUP recovers cleanly from the now-restored target (even if backup is removed)
        std::fs::remove_file(&backup_path).expect("remove backup");
        let next_startup_prompt = crate::config::load_jailbreak_prompt(&jailbreak_path);
        assert_eq!(
            next_startup_prompt,
            Some("system prompt to be recovered".to_string())
        );
    }

    #[cfg(not(feature = "steam"))]
    #[test]
    fn jailbreak_prompt_recovers_from_backup_when_target_missing() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let jailbreak_path = temp_dir.path().join("jailbreak_prompt.json");
        let backup_path = temp_dir.path().join(".jailbreak_prompt.json.backup");

        let valid_json = serde_json::to_string(&crate::config::JailbreakConfig {
            prompt: "backup only prompt".to_string(),
        })
        .unwrap();
        std::fs::write(&backup_path, valid_json).expect("write backup");

        assert!(!jailbreak_path.exists());
        let prompt_opt = crate::config::load_jailbreak_prompt(&jailbreak_path);
        assert_eq!(prompt_opt, Some("backup only prompt".to_string()));
        assert!(jailbreak_path.exists());
    }
}

#[tauri::command]
#[specta::specta]
pub async fn set_persona(
    prompt: String,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _ = (prompt, state);
    Err(KokoroError::Validation("Deprecated partial character update; use prepare_character_activation/apply/commit or character runtime overrides".into()))
}

#[tauri::command]
#[specta::specta]
pub async fn set_character_name(
    name: String,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _ = (name, state);
    Err(KokoroError::Validation("Deprecated partial character update; use prepare_character_activation/apply/commit or character runtime overrides".into()))
}

#[tauri::command]
#[specta::specta]
pub async fn set_active_character_id(
    id: String,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _ = (id, state);
    Err(KokoroError::Validation("Deprecated partial character update; use prepare_character_activation/apply/commit or character runtime overrides".into()))
}

#[tauri::command]
#[specta::specta]
pub async fn get_user_profile_settings(
    _app: AppHandle,
) -> Result<Option<UserProfileSettings>, KokoroError> {
    let app_data = try_app_data_dir()?;
    Ok(load_user_profile_settings_from_app_data(&app_data))
}

#[tauri::command]
#[specta::specta]
pub async fn set_user_name(
    name: String,
    _app: AppHandle,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _admission = crate::ipc::admit_in(&state.lifecycle, "context", "set user name")?;
    crate::moderation::check_text(&name)?;
    let _activation = state.acquire_activation_lock().await;
    update_user_profile_settings(&try_app_data_dir()?, |settings| {
        settings.user_name = name.clone();
    })?;
    state.set_user_name(name).await;
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn set_user_persona(persona: String, _app: AppHandle) -> Result<(), KokoroError> {
    crate::moderation::check_text(&persona)?;
    update_user_profile_settings(&try_app_data_dir()?, |settings| {
        settings.user_persona = persona;
    })?;
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn set_response_language(
    language: String,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _ = (language, state);
    Err(KokoroError::Validation("Deprecated partial character update; use prepare_character_activation/apply/commit or character runtime overrides".into()))
}

#[tauri::command]
#[specta::specta]
pub async fn set_user_language(
    language: String,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _admission = crate::ipc::admit_in(&state.lifecycle, "context", "set user language")?;
    crate::moderation::check_text(&language)?;
    let _activation = state.acquire_activation_lock().await;
    state.set_user_language(language).await;
    Ok(())
}

fn jailbreak_prompt_path() -> Result<std::path::PathBuf, KokoroError> {
    if !crate::distribution::ALLOW_JAILBREAK {
        return Err(KokoroError::Unauthorized(
            "Jailbreak prompts are disabled in this edition".into(),
        ));
    }
    Ok(try_app_data_dir()?.join("jailbreak_prompt.json"))
}

#[tauri::command]
#[specta::specta]
pub async fn set_jailbreak_prompt(
    prompt: String,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _admission = crate::ipc::admit_in(&state.lifecycle, "context", "set jailbreak prompt")?;
    let path = jailbreak_prompt_path()?;
    let _activation = state.acquire_activation_lock().await;
    // Persist to disk first to avoid split-brain if disk write fails
    crate::config::save_json_config(
        &path,
        &crate::config::JailbreakConfig {
            prompt: prompt.clone(),
        },
        "JAILBREAK",
    )?;

    state.set_jailbreak_prompt(prompt).await;
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn get_jailbreak_prompt(state: State<'_, AIOrchestrator>) -> Result<String, KokoroError> {
    let _admission = crate::ipc::admit_in(&state.lifecycle, "context", "load jailbreak prompt")?;
    let path = jailbreak_prompt_path()?;
    let _activation = state.acquire_activation_lock().await;
    if let Some(memory_prompt) = state.get_jailbreak_prompt().await {
        return Ok(memory_prompt);
    }

    // Fallback read from disk with backup recovery
    let prompt = crate::config::load_jailbreak_prompt(&path).unwrap_or_default();
    if !prompt.is_empty() {
        state.set_jailbreak_prompt(prompt.clone()).await;
    }
    Ok(prompt)
}

#[tauri::command]
#[specta::specta]
pub async fn set_proactive_enabled(
    enabled: bool,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _admission = crate::ipc::admit_in(&state.lifecycle, "context", "set proactive behavior")?;
    crate::chat::settings::save_proactive_enabled(&state, &try_app_data_dir()?, enabled).await
}

#[tauri::command]
#[specta::specta]
pub async fn get_proactive_enabled(state: State<'_, AIOrchestrator>) -> Result<bool, KokoroError> {
    Ok(state.is_proactive_enabled())
}

#[tauri::command]
#[specta::specta]
pub async fn set_memory_enabled(
    enabled: bool,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _admission = crate::ipc::admit_in(&state.lifecycle, "context", "set memory enabled")?;
    crate::chat::settings::save_memory_enabled(&state, &try_app_data_dir()?, enabled).await
}

#[tauri::command]
#[specta::specta]
pub async fn get_memory_enabled(state: State<'_, AIOrchestrator>) -> Result<bool, KokoroError> {
    Ok(state.is_memory_enabled())
}

#[tauri::command]
#[specta::specta]
pub async fn clear_history(state: State<'_, AIOrchestrator>) -> Result<(), KokoroError> {
    let _admission = crate::ipc::admit_in(&state.lifecycle, "context", "clear history")?;
    let _activation_guard = state.enter_chat_turn().map_err(KokoroError::Chat)?;
    state.clear_history().await;
    Ok(())
}

pub use crate::chat::tags::{is_visible_message_meta, is_visible_message_raw};

#[tauri::command]
#[specta::specta]
pub async fn delete_last_messages(
    count: usize,
    expected_conversation_id: Option<String>,
    expected_tail_message_id: Option<i64>,
    expected_history: Option<HistoryDeletionTarget>,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _admission = crate::ipc::admit_in(&state.lifecycle, "context", "delete last messages")?;
    state
        .delete_last_messages(
            count,
            expected_conversation_id.as_deref(),
            expected_tail_message_id,
            expected_history,
        )
        .await
}

/// End the current session: generate a summary from recent history, save it,
/// then clear conversation history. The summary generation runs in background.
#[derive(serde::Deserialize, specta::Type)]
pub struct EndSessionRequest {
    pub api_key: String,
    #[serde(default)]
    pub endpoint: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
}

#[tauri::command]
#[specta::specta]
pub async fn end_session(
    request: EndSessionRequest,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let tasks = state.chat_memory_work();
    let _admission = tasks
        .lease("end session")
        .map_err(|error| KokoroError::Chat(error.to_string()))?;
    let _activation_guard = state.enter_chat_turn().map_err(KokoroError::Chat)?;
    let _history_guard = state
        .try_acquire_chat_turn("history_mutation")
        .await
        .map_err(KokoroError::Chat)?;
    if !state.is_memory_enabled() {
        state.clear_history().await;
        return Ok(());
    }

    let history = state.get_recent_history(20).await;
    let char_id = state.get_character_id().await;
    let memory_mgr = state.memory_manager.clone();
    let scope = state.role_memory_write_scope(&char_id, "end-session");
    let summary_language = state.response_language.lock().await.clone();

    // Clear history immediately so the user can start fresh
    state.clear_history().await;

    // Generate session summary in the background
    if history.len() >= 2 {
        let _ = tasks.spawn_durable("session summary", async move {
            let shutdown = &scope.shutdown;
            let Some(database_operation_guard) = shutdown
                .run_until_cancelled(crate::ai::context::acquire_database_operation_read_guard())
                .await else {
                    return;
                };
            if !database_operation_guard.is_current() {
                tracing::info!(
                    target: "context",
                    "discarding session summary started before a database restore"
                );
                return;
            }
            let transcript = history
                .iter()
                .map(|m| format!("{}: {}", m.role, m.content))
                .collect::<Vec<_>>()
                .join("\n");
            if crate::moderation::is_blocked(&transcript)
                || crate::moderation::is_blocked(&summary_language)
            {
                return;
            }
            let language_rule = if summary_language.trim().is_empty() {
                "Write the summary in the language the users were speaking.".to_string()
            } else {
                let language = summary_language.trim();
                format!(
                    "Write the summary in {language}. If the conversation uses another language, translate or summarize it into {language}."
                )
            };

            let messages = vec![
                system_message(format!(
                    "You are a conversation summarizer. Write a brief 2-3 sentence summary of this conversation. \
                     {language_rule} Focus on key topics discussed, any emotional moments, and important \
                     information shared. Write from a third-person perspective.\n\
                     Output ONLY the summary, no labels or formatting."
                )),
                user_text_message(format!("Summarize this conversation:\n\n{}", transcript)),
            ];

            let client = build_openai_client(request.api_key, request.endpoint);
            let model = request.model.unwrap_or_else(|| "gpt-4".to_string());

            let Some(result) = shutdown.run_until_cancelled(
                create_chat(&client, &model, messages, None),
            ).await else {
                return;
            };
            match result {
                Ok(summary) => {
                    let summary = summary.trim().to_string();
                    if !summary.is_empty() && !crate::moderation::is_blocked(&summary) {
                        let Some(_commit) = scope.admit().await else {
                            return;
                        };
                        if let Err(e) = memory_mgr
                            .save_session_summary_unlocked(&char_id, &summary)
                            .await
                        {
                            tracing::error!(target: "ai", "Failed to save summary: {}", e);
                        } else {
                            tracing::info!(
                                target: "ai",
                                "Saved summary for '{}' ({} characters)",
                                char_id,
                                summary.chars().count()
                            );
                        }
                    }
                }
                Err(e) => {
                    tracing::error!(target: "ai", "Summary generation failed: {}", e);
                }
            }
        });
    }

    Ok(())
}
