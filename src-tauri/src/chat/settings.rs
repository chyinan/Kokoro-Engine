use crate::ai::context::{AIOrchestrator, DEFAULT_CONTEXT_STRATEGY, DEFAULT_MAX_MESSAGE_CHARS};
use crate::config::{load_optional_json_config, save_json_config};
use crate::error::KokoroError;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Serialize, Deserialize, specta::Type)]
pub struct ContextSettings {
    pub strategy: String,
    pub max_message_chars: usize,
}

impl ContextSettings {
    pub(crate) async fn current(state: &AIOrchestrator) -> Self {
        let _write = state.owners.settings_write.lock().await;
        let (strategy, max_message_chars) = state.get_context_settings().await;
        Self {
            strategy,
            max_message_chars,
        }
    }

    fn normalized(mut self) -> Self {
        // A saved legacy window value may be intentional; older builds also
        // wrote it when the length limit changed. There is no provenance bit.
        if !matches!(self.strategy.as_str(), "window" | DEFAULT_CONTEXT_STRATEGY) {
            self.strategy = DEFAULT_CONTEXT_STRATEGY.into();
        }
        self.max_message_chars = self.max_message_chars.clamp(100, 50_000);
        self
    }

    pub(crate) async fn save(self, state: &AIOrchestrator, path: &Path) -> Result<(), KokoroError> {
        let settings = self.normalized();
        let _write = state.owners.settings_write.lock().await;
        save_json_config(path, &settings, "CONTEXT")?;
        state
            .set_context_settings(settings.strategy, settings.max_message_chars)
            .await;
        Ok(())
    }
}

#[derive(Serialize, Deserialize)]
struct FeatureState {
    enabled: bool,
}

const MEMORY_FILE: &str = "memory_system_config.json";
const PROACTIVE_FILE: &str = "proactive_enabled.json";

pub(crate) async fn restore_preferences(state: &AIOrchestrator, directory: &Path) {
    if let Some(config) =
        load_optional_json_config::<FeatureState>(&directory.join(PROACTIVE_FILE), "PROACTIVE")
    {
        state.set_proactive_enabled(config.enabled);
    }
    if let Some(config) =
        load_optional_json_config::<FeatureState>(&directory.join(MEMORY_FILE), "MEMORY")
    {
        state.set_memory_enabled(config.enabled).await;
    }
    // Older profiles may specify only one of the two context options.
    if let Some(value) = load_optional_json_config::<serde_json::Value>(
        &directory.join("context_settings.json"),
        "CONTEXT",
    ) {
        let settings = ContextSettings {
            strategy: value["strategy"]
                .as_str()
                .unwrap_or(DEFAULT_CONTEXT_STRATEGY)
                .to_owned(),
            max_message_chars: value["max_message_chars"]
                .as_u64()
                .and_then(|max| usize::try_from(max).ok())
                .unwrap_or(DEFAULT_MAX_MESSAGE_CHARS),
        }
        .normalized();
        state
            .set_context_settings(settings.strategy, settings.max_message_chars)
            .await;
    }
}

pub(crate) async fn save_memory_enabled(
    state: &AIOrchestrator,
    directory: &Path,
    enabled: bool,
) -> Result<(), KokoroError> {
    let _write = state.owners.settings_write.lock().await;
    save_json_config(
        &directory.join(MEMORY_FILE),
        &FeatureState { enabled },
        "MEMORY",
    )?;
    state.set_memory_enabled(enabled).await;
    Ok(())
}

pub(crate) async fn save_proactive_enabled(
    state: &AIOrchestrator,
    directory: &Path,
    enabled: bool,
) -> Result<(), KokoroError> {
    // Character activation can also publish the proactive flag.
    let _activation = state.acquire_activation_lock().await;
    save_json_config(
        &directory.join(PROACTIVE_FILE),
        &FeatureState { enabled },
        "PROACTIVE",
    )?;
    state.set_proactive_enabled(enabled);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn context_default_and_compatibility_do_not_rewrite_preferences() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("context_settings.json");
        let state = AIOrchestrator::new("sqlite::memory:").await.unwrap();
        restore_preferences(&state, dir.path()).await;
        assert_eq!(
            state.get_context_settings().await,
            (DEFAULT_CONTEXT_STRATEGY.into(), DEFAULT_MAX_MESSAGE_CHARS)
        );
        assert!(!path.exists());

        for (stored, expected) in [
            (r#"{"max_message_chars":8000}"#, DEFAULT_CONTEXT_STRATEGY),
            (
                r#"{"strategy":"unknown","max_message_chars":8000}"#,
                DEFAULT_CONTEXT_STRATEGY,
            ),
            (
                r#"{"strategy":"window","max_message_chars":8000}"#,
                "window",
            ),
            (
                r#"{"strategy":"summary","max_message_chars":8000}"#,
                "summary",
            ),
        ] {
            std::fs::write(&path, stored).unwrap();
            restore_preferences(&state, dir.path()).await;
            assert_eq!(state.get_context_settings().await, (expected.into(), 8000));
            assert_eq!(std::fs::read_to_string(&path).unwrap(), stored);
        }
    }

    #[tokio::test]
    async fn failed_writes_preserve_all_running_preferences() {
        let dir = tempfile::tempdir().unwrap();
        let invalid = dir.path().join("file");
        std::fs::write(&invalid, "original").unwrap();
        let state = AIOrchestrator::new("sqlite::memory:").await.unwrap();
        let previous = state.get_context_settings().await;
        let memory = state.is_memory_enabled();
        let proactive = state.is_proactive_enabled();
        assert!(save_memory_enabled(&state, &invalid, !memory)
            .await
            .is_err());
        assert!(save_proactive_enabled(&state, &invalid, !proactive)
            .await
            .is_err());
        let change = ContextSettings {
            strategy: "summary".into(),
            max_message_chars: 128,
        };
        assert!(change
            .save(&state, &invalid.join("context_settings.json"))
            .await
            .is_err());
        assert_eq!(state.get_context_settings().await, previous);
        assert_eq!(state.is_memory_enabled(), memory);
        assert_eq!(state.is_proactive_enabled(), proactive);
        assert_eq!(std::fs::read_to_string(invalid).unwrap(), "original");
    }

    #[tokio::test]
    async fn saved_preferences_survive_restart_and_recover_a_missing_flag() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let state = AIOrchestrator::new("sqlite::memory:").await.unwrap();
        let change = ContextSettings {
            strategy: "summary".into(),
            max_message_chars: 0,
        };
        change
            .save(&state, &root.join("context_settings.json"))
            .await
            .unwrap();
        save_memory_enabled(&state, root, false).await.unwrap();
        save_proactive_enabled(&state, root, false).await.unwrap();
        std::fs::rename(
            root.join(PROACTIVE_FILE),
            root.join(format!(".{PROACTIVE_FILE}.backup")),
        )
        .unwrap();
        let restarted = AIOrchestrator::new("sqlite::memory:").await.unwrap();
        restore_preferences(&restarted, root).await;
        assert!(!restarted.is_memory_enabled());
        assert!(!restarted.is_proactive_enabled());
        assert!(root.join(PROACTIVE_FILE).is_file());
        assert_eq!(
            restarted.get_context_settings().await,
            ("summary".to_string(), 100)
        );
    }
}
