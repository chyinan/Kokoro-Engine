//! STT Service — manages providers and routes transcription requests.

use super::config::{default_providers_pub, save_config, SttConfig, SttProviderConfig};
use super::interface::{AudioSource, SttEngine, SttError, TranscriptionResult};
use super::openai::{FileDialect, OpenAIWhisperProvider};
use super::sensevoice::SenseVoiceProvider;
use super::sensevoice_local::SenseVoiceLocalProvider;
use super::whisper_cpp::WhisperCppProvider;
use crate::{error::KokoroError, lifecycle::TaskScope};
use std::path::Path;
use std::sync::Arc;
use tokio::sync::RwLock;

#[derive(Clone)]
pub struct SttService {
    providers: Arc<RwLock<Vec<Arc<dyn SttEngine>>>>,
    config: Arc<RwLock<SttConfig>>,
    scope: Option<TaskScope>,
}

fn only_match<T>(mut matches: impl Iterator<Item = T>) -> Option<T> {
    let first = matches.next()?;
    matches.next().is_none().then_some(first)
}

fn selected_provider<'a>(
    config: &SttConfig,
    providers: &'a [Arc<dyn SttEngine>],
) -> Option<&'a Arc<dyn SttEngine>> {
    if config.active_provider.trim().is_empty() {
        return None;
    }
    // Count even disabled or unbuildable entries: a reused id cannot identify a destination.
    let selected = only_match(
        config
            .providers
            .iter()
            .filter(|entry| entry.id == config.active_provider),
    )?;
    selected.enabled.then_some(())?;
    only_match(
        providers
            .iter()
            .filter(|provider| provider.id() == selected.id),
    )
}

#[derive(Clone, Copy)]
enum BackgroundMode<'a> {
    Continuous,
    WakePhrase(&'a str),
}

impl<'a> From<Option<&'a str>> for BackgroundMode<'a> {
    fn from(phrase: Option<&'a str>) -> Self {
        phrase.map_or(Self::Continuous, Self::WakePhrase)
    }
}

impl BackgroundMode<'_> {
    fn enabled(self, config: &SttConfig) -> bool {
        match self {
            Self::Continuous => config.continuous_listening,
            Self::WakePhrase(phrase) => {
                let normalized = normalize_wake_phrase(phrase);
                config.wake_word_enabled
                    && !normalized.is_empty()
                    && config
                        .wake_word
                        .as_deref()
                        .is_some_and(|word| normalize_wake_phrase(word) == normalized)
            }
        }
    }
}

pub(super) fn normalize_wake_phrase(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect()
}

impl Default for SttService {
    fn default() -> Self {
        Self::new()
    }
}

impl SttService {
    pub fn new() -> Self {
        Self {
            providers: Arc::new(RwLock::new(Vec::new())),
            config: Arc::new(RwLock::new(SttConfig::default())),
            scope: None,
        }
    }

    /// Initialize from config, building all enabled providers.
    pub async fn init_from_config(config: &SttConfig) -> Self {
        Self::initialize(config, None).await
    }

    pub(crate) async fn init_from_config_with_scope(config: &SttConfig, scope: TaskScope) -> Self {
        Self::initialize(config, Some(scope)).await
    }

    async fn initialize(config: &SttConfig, scope: Option<TaskScope>) -> Self {
        let service = Self {
            scope,
            ..Self::new()
        };
        {
            let mut cfg = service.config.write().await;
            *cfg = config.clone();
        }

        for provider_cfg in &config.providers {
            if provider_cfg.enabled {
                if let Some(provider) = service.build_provider(provider_cfg) {
                    service.providers.write().await.push(provider);
                }
            }
        }

        let count = service.providers.read().await.len();
        tracing::info!(target: "stt", "Initialized with {} provider(s)", count);
        service
    }

    /// Build a provider from config.
    fn build_provider(&self, config: &SttProviderConfig) -> Option<Arc<dyn SttEngine>> {
        match config.provider_type.as_str() {
            "openai_transcribe" | "openai_whisper" | "faster_whisper" | "local_whisper" => {
                let api_key = config.resolve_api_key().unwrap_or_default();
                let dialect = if config.provider_type == "openai_transcribe" {
                    FileDialect::JsonLanguages
                } else {
                    FileDialect::WhisperVerbose
                };
                match OpenAIWhisperProvider::with_dialect(
                    config.id.clone(),
                    api_key,
                    config.base_url.clone(),
                    config.model.clone(),
                    dialect,
                ) {
                    Ok(provider) => Some(Arc::new(provider)),
                    Err(e) => {
                        tracing::error!(
                            target: "stt",
                            "Failed to build OpenAI Whisper provider '{}': {}",
                            config.id,
                            e
                        );
                        None
                    }
                }
            }
            "whisper_cpp" => Some(Arc::new(WhisperCppProvider::with_id(
                config.id.clone(),
                config.base_url.clone(),
            ))),
            "sensevoice" => {
                match SenseVoiceProvider::new(config.id.clone(), config.base_url.clone()) {
                    Ok(provider) => Some(Arc::new(provider)),
                    Err(e) => {
                        tracing::error!(
                            target: "stt",
                            "Failed to build SenseVoice provider '{}': {}",
                            config.id,
                            e
                        );
                        None
                    }
                }
            }
            "sensevoice_local" => Some(Arc::new(
                SenseVoiceLocalProvider::new(config, None).with_scope(self.scope.clone()),
            )),
            other => {
                tracing::error!(target: "stt", "Unknown provider type: {}", other);
                None
            }
        }
    }

    /// Transcribe audio using the active provider.
    /// If `language_override` is Some, use that; otherwise fall back to config language.
    pub async fn transcribe(
        &self,
        audio: &AudioSource,
        language_override: Option<&str>,
    ) -> Result<TranscriptionResult, SttError> {
        self.transcribe_selected(audio, language_override, None)
            .await
    }

    pub(crate) async fn allows_background(&self, phrase: Option<&str>) -> bool {
        let config = self.config.read().await;
        BackgroundMode::from(phrase).enabled(&config)
            && selected_provider(&config, &*self.providers.read().await).is_some()
    }

    // Called on the synchronous native worker, after device setup. Serialize play with settings writes.
    pub(crate) fn with_background_allowed<T>(
        &self,
        phrase: Option<&str>,
        start: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let config = self.config.blocking_read();
        if BackgroundMode::from(phrase).enabled(&config)
            && selected_provider(&config, &*self.providers.blocking_read()).is_some()
        {
            start()
        } else {
            Err("Background speech recognition is not enabled for this mode or provider".into())
        }
    }

    pub(crate) async fn transcribe_background(
        &self,
        audio: &AudioSource,
        phrase: Option<&str>,
    ) -> Result<TranscriptionResult, SttError> {
        self.transcribe_selected(audio, None, Some(BackgroundMode::from(phrase)))
            .await
    }

    async fn transcribe_selected(
        &self,
        audio: &AudioSource,
        language_override: Option<&str>,
        background: Option<BackgroundMode<'_>>,
    ) -> Result<TranscriptionResult, SttError> {
        let _work = self
            .scope
            .as_ref()
            .map(|scope| scope.lease("transcription"))
            .transpose()
            .map_err(|error| SttError::EngineUnavailable(error.to_string()))?;
        let config = self.config.read().await;
        if background.is_some_and(|mode| !mode.enabled(&config)) {
            return Err(SttError::ConfigError(
                "Background speech recognition is not enabled for this mode".into(),
            ));
        }
        let config_language = config.language.clone();

        let language = language_override.map(|s| s.to_string()).or(config_language);

        let provider = {
            let providers = self.providers.read().await;

            // Audio was authorized for this instance only. A missing, disabled,
            // or unbuildable selection must not route audio to a different endpoint.
            selected_provider(&config, &providers)
                .cloned()
                .ok_or_else(|| SttError::ProviderNotFound(config.active_provider.clone()))?
        };
        drop(config);

        // Lock is released here, so we can await safely without blocking
        let transcription = provider.transcribe(audio, language.as_deref());
        if let Some(scope) = &self.scope {
            let stop = scope.token();
            tokio::select! {
                biased;
                result = transcription => result,
                _ = stop.cancelled() => Err(SttError::EngineUnavailable("STT is shutting down".into())),
            }
        } else {
            transcription.await
        }
    }

    /// Get the current config.
    pub async fn get_config(&self) -> SttConfig {
        self.config.read().await.clone()
    }

    /// Merge missing defaults without letting a stale disk read overwrite a save.
    pub async fn load_config_with_defaults(&self, path: &Path) -> SttConfig {
        self.try_load_config_with_defaults(path)
            .await
            .unwrap_or_else(|_| super::config::paused_config())
    }

    pub async fn try_load_config_with_defaults(
        &self,
        path: &Path,
    ) -> Result<SttConfig, KokoroError> {
        let mut current = self.config.write().await;
        let mut config = match crate::config::stt_store::load(path) {
            Ok(config) => config,
            Err(e) => {
                *current = super::config::paused_config();
                self.providers.write().await.clear();
                return Err(e);
            }
        };
        let mut changed = false;
        for mut provider in default_providers_pub() {
            if !config.providers.iter().any(|p| p.id == provider.id) {
                // Restore only an available preset, not permission to send audio to it.
                provider.enabled = false;
                config.providers.push(provider);
                changed = true;
            }
        }
        if changed {
            if let Err(error) = save_config(path, &config) {
                tracing::warn!(target: "stt", "Failed to persist merged default STT providers: {error}");
            }
        }
        Ok(config)
    }

    /// Called on the native mic worker. A settings commit and the actual
    /// interrupt start must observe one another, even after slow device setup.
    pub(crate) fn with_interrupt_enabled(
        &self,
        start: impl FnOnce() -> Result<bool, String>,
    ) -> Result<bool, String> {
        let config = self.config.blocking_read();
        if config.auto_send && selected_provider(&config, &self.providers.blocking_read()).is_some()
        {
            start()
        } else {
            Ok(false)
        }
    }

    /// Prepare providers before committing the settings to disk and runtime.
    pub async fn save_and_reload(&self, path: &Path, config: SttConfig) -> Result<(), KokoroError> {
        let _work = self
            .scope
            .as_ref()
            .map(|scope| scope.lease("save config"))
            .transpose()
            .map_err(|error| KokoroError::Stt(error.to_string()))?;
        let mut new_providers: Vec<Arc<dyn SttEngine>> = Vec::new();

        for provider_cfg in &config.providers {
            if provider_cfg.enabled {
                if let Some(provider) = self.build_provider(provider_cfg) {
                    new_providers.push(provider);
                }
            }
        }

        if new_providers.is_empty() && config.providers.iter().any(|provider| provider.enabled) {
            tracing::error!(
                target: "stt",
                "Reload skipped: no valid providers built; keeping existing runtime providers"
            );
            return Err(
                SttError::ConfigError("no valid STT providers built from config".into()).into(),
            );
        }

        let mut current_config = self.config.write().await;
        let mut providers = self.providers.write().await;
        if let Err(error) = save_config(path, &config) {
            if crate::config::stt_store::load(path).is_err() {
                *current_config = super::config::paused_config();
                providers.clear();
            }
            return Err(error);
        }
        *providers = new_providers;
        *current_config = config;
        tracing::info!(target: "stt", "Reloaded with {} provider(s)", providers.len());

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::{matchers::path, Mock, MockServer, ResponseTemplate};

    #[tokio::test]
    async fn reading_an_existing_settings_file_does_not_reactivate_a_deleted_default_instance() {
        let server = MockServer::start().await;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("stt.json");
        let config: SttConfig = serde_json::from_value(serde_json::json!({
            "active_provider":"openai_whisper",
            "providers":[{"id":"other", "provider_type":"whisper_cpp","base_url":server.uri()}],
        }))
        .unwrap();
        save_config(&path, &config).unwrap();
        let service = SttService::init_from_config(&config).await;
        let view = service.load_config_with_defaults(&path).await;
        assert_eq!(view.active_provider, "openai_whisper");
        // Stop before dispatch on the old implementation; never contact a real cloud endpoint.
        assert!(
            !view
                .providers
                .iter()
                .find(|p| p.id == "openai_whisper")
                .unwrap()
                .enabled
        );
        let persisted = crate::stt::config::load_config(&path);
        assert!(
            !persisted
                .providers
                .iter()
                .find(|p| p.id == "openai_whisper")
                .unwrap()
                .enabled
        );
        let restarted = SttService::init_from_config(&persisted).await;
        let audio = AudioSource::Encoded {
            data: vec![0],
            format: "wav".into(),
        };
        assert!(matches!(
            restarted.transcribe(&audio, None).await,
            Err(SttError::ProviderNotFound(_))
        ));
        assert_eq!(server.received_requests().await.unwrap().len(), 0);
        let first_run = service
            .load_config_with_defaults(&directory.path().join("new-profile.json"))
            .await;
        assert!(first_run
            .providers
            .iter()
            .any(|p| p.id == first_run.active_provider && p.enabled));
    }

    #[tokio::test]
    async fn automatic_mode_is_checked_again_after_device_setup_and_for_each_clip() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("stt_config.json");
        let server = MockServer::start().await;
        Mock::given(path("/inference"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(serde_json::json!({"text":"ok"})),
            )
            .mount(&server)
            .await;
        let mut config: SttConfig = serde_json::from_value(serde_json::json!({
            "active_provider":"local","wake_word":"Hello Kokoro","wake_word_enabled":true,
            "providers":[{"id":"local","provider_type":"whisper_cpp","base_url":server.uri()}]
        }))
        .unwrap();
        let service = SttService::init_from_config(&config).await;
        let audio = AudioSource::Encoded {
            data: vec![0],
            format: "wav".into(),
        };
        assert!(service.allows_background(Some("hello kokoro")).await);
        assert!(!service.allows_background(Some("  ")).await);
        assert!(!service.allows_background(None).await);
        assert!(service.transcribe_background(&audio, None).await.is_err());
        config.wake_word_enabled = false;
        service
            .save_and_reload(&file, config.clone())
            .await
            .unwrap();
        let worker = service.clone();
        assert!(tokio::task::spawn_blocking(move || worker
            .with_background_allowed(Some("Hello Kokoro"), || -> Result<(), String> {
                panic!("revoked microphone must not play")
            }))
        .await
        .unwrap()
        .is_err());
        assert!(service
            .transcribe_background(&audio, Some("Hello Kokoro"))
            .await
            .is_err());
        assert_eq!(server.received_requests().await.unwrap().len(), 0);
        config.continuous_listening = true;
        service
            .save_and_reload(&file, config.clone())
            .await
            .unwrap();
        let worker = service.clone();
        assert_eq!(
            tokio::task::spawn_blocking(move || worker.with_background_allowed(None, || Ok(42)))
                .await
                .unwrap(),
            Ok(42)
        );
        assert_eq!(
            service
                .transcribe_background(&audio, None)
                .await
                .unwrap()
                .text,
            "ok"
        );
        assert_eq!(service.transcribe(&audio, None).await.unwrap().text, "ok");
        config.providers.push(config.providers[0].clone());
        service.save_and_reload(&file, config).await.unwrap();
        assert!(!service.allows_background(None).await);
        assert!(service.transcribe_background(&audio, None).await.is_err());
        assert_eq!(server.received_requests().await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn interrupt_capture_requires_a_single_routable_selected_instance() {
        for (kind, enabled, allow) in [
            ("unknown-engine", true, false),
            ("whisper_cpp", false, false),
            ("whisper_cpp", true, true),
        ] {
            let config: SttConfig = serde_json::from_value(serde_json::json!({
                "active_provider":"selected","auto_send":true,
                "providers":[{"id":"selected","provider_type":kind,"enabled":enabled}]
            }))
            .unwrap();
            let service = SttService::init_from_config(&config).await;
            assert_eq!(
                tokio::task::spawn_blocking(move || service.with_interrupt_enabled(|| Ok(true)))
                    .await
                    .unwrap()
                    .unwrap(),
                allow
            );
        }
    }

    #[tokio::test]
    async fn blank_or_ambiguous_instance_ids_never_receive_audio() {
        let server = MockServer::start().await;
        let audio = AudioSource::Encoded {
            data: vec![0],
            format: "wav".into(),
        };
        let directory = tempfile::tempdir().unwrap();
        let mut rejected = Vec::new();
        for (selected, other_kind, other_enabled) in [
            ("same", "whisper_cpp", false),
            ("same", "unknown-engine", true),
            ("same", "whisper_cpp", true),
            ("", "whisper_cpp", false),
            (" ", "whisper_cpp", false),
        ] {
            let mut list = vec![
                serde_json::json!({"id":selected, "provider_type":"whisper_cpp", "base_url":server.uri()}),
            ];
            if !selected.trim().is_empty() {
                list.push(serde_json::json!({"id":selected, "provider_type":other_kind, "enabled":other_enabled, "base_url":server.uri()}));
            }
            let config: SttConfig = serde_json::from_value(
                serde_json::json!({"active_provider":selected,"providers":list}),
            )
            .unwrap();
            let service = SttService::init_from_config(&config).await;
            rejected.push(matches!(
                service.transcribe(&audio, None).await,
                Err(SttError::ProviderNotFound(_))
            ));
            service
                .save_and_reload(&directory.path().join("stt.json"), config)
                .await
                .unwrap();
            rejected.push(matches!(
                service.transcribe(&audio, None).await,
                Err(SttError::ProviderNotFound(_))
            ));
        }
        assert_eq!(server.received_requests().await.unwrap().len(), 0);
        assert!(rejected.into_iter().all(|ok| ok));
    }

    #[tokio::test]
    async fn unavailable_active_instance_never_reroutes_audio() {
        let server = MockServer::start().await;
        Mock::given(path("/other/inference"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(serde_json::json!({"text":"other"})),
            )
            .expect(0)
            .mount(&server)
            .await;
        let audio = AudioSource::Encoded {
            data: vec![0],
            format: "wav".into(),
        };
        let directory = tempfile::tempdir().unwrap();
        let persisted = directory.path().join("stt.json");
        let mut rejected = Vec::new();

        // Use application config deserialization, engine construction, and the
        // actual HTTP adapter; the other enabled instance must see no requests.
        for (label, selected, kind, enabled) in [
            ("missing active", "missing", "whisper_cpp", true),
            ("disabled active", "selected", "whisper_cpp", false),
            ("unbuilt active", "selected", "unknown-engine", true),
            ("blank active", "", "whisper_cpp", true),
        ] {
            let config: SttConfig = serde_json::from_value(serde_json::json!({
                "active_provider": selected,
                "providers": [
                    {"id":"other", "provider_type":"whisper_cpp", "base_url":format!("{}/other", server.uri())},
                    {"id":"selected","enabled":enabled,"provider_type":kind,"base_url":format!("{}/selected",server.uri())}
                ]
            })).unwrap();
            let service = SttService::init_from_config(&config).await;
            rejected.push((
                label,
                matches!(
                    service.transcribe(&audio, None).await,
                    Err(SttError::ProviderNotFound(_))
                ),
            ));
            service.save_and_reload(&persisted, config).await.unwrap();
            rejected.push((
                label,
                matches!(
                    service.transcribe(&audio, None).await,
                    Err(SttError::ProviderNotFound(_))
                ),
            ));
        }
        let requests = server.received_requests().await.unwrap();
        assert_eq!(
            requests.len(),
            0,
            "no recorder input may reach another provider"
        );
        assert!(rejected.iter().all(|(_, refused)| *refused), "{rejected:?}");
    }

    #[tokio::test]
    async fn no_enabled_providers_and_no_active_instance_do_not_transcribe() {
        let config: SttConfig = serde_json::from_value(serde_json::json!({
            "active_provider":"selected",
            "providers":[{"id":"selected","provider_type":"whisper_cpp","enabled":false}]
        }))
        .unwrap();
        let audio = AudioSource::Encoded {
            data: vec![0],
            format: "wav".into(),
        };
        let service = SttService::init_from_config(&config).await;
        assert!(matches!(
            service.transcribe(&audio, None).await,
            Err(SttError::ProviderNotFound(_))
        ));
        let config: SttConfig =
            serde_json::from_value(serde_json::json!({"providers":[]})).unwrap();
        let directory = tempfile::tempdir().unwrap();
        service
            .save_and_reload(&directory.path().join("stt.json"), config)
            .await
            .unwrap();
        assert!(matches!(
            service.transcribe(&audio, None).await,
            Err(SttError::ProviderNotFound(_))
        ));
    }

    #[tokio::test]
    async fn omitted_active_setting_keeps_historical_default_instance() {
        let server = MockServer::start().await;
        Mock::given(path("/v1/audio/transcriptions"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(serde_json::json!({"text":"default"})),
            )
            .expect(2)
            .mount(&server)
            .await;
        let config: SttConfig = serde_json::from_value(serde_json::json!({
            "providers":[
                {"id":"other","provider_type":"whisper_cpp","base_url":format!("{}/other", server.uri())},
                {"id":"openai_whisper","provider_type":"openai_whisper","base_url":format!("{}/v1", server.uri())}
            ]
        })).unwrap();
        let audio = AudioSource::Encoded {
            data: vec![0],
            format: "wav".into(),
        };
        let service = SttService::init_from_config(&config).await;
        assert_eq!(
            service.transcribe(&audio, None).await.unwrap().text,
            "default"
        );
        let directory = tempfile::tempdir().unwrap();
        service
            .save_and_reload(&directory.path().join("stt.json"), config)
            .await
            .unwrap();
        assert_eq!(
            service.transcribe(&audio, None).await.unwrap().text,
            "default"
        );
    }

    #[tokio::test]
    async fn custom_whisper_cpp_ids_select_the_same_endpoint_before_and_after_reload() {
        let server = MockServer::start().await;
        Mock::given(path("/second/inference"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(serde_json::json!({"text": "second"})),
            )
            .expect(2)
            .mount(&server)
            .await;
        let config: SttConfig = serde_json::from_value(serde_json::json!({
            "active_provider": "custom-b",
            "providers": [
                {"id": "custom-a", "provider_type": "whisper_cpp", "base_url": format!("{}/first", server.uri())},
                {"id": "custom-b", "provider_type": "whisper_cpp", "base_url": format!("{}/second", server.uri())}
            ]
        })).unwrap();
        let service = SttService::init_from_config(&config).await;
        let audio = AudioSource::Encoded {
            data: vec![0],
            format: "wav".into(),
        };
        assert_eq!(
            service.transcribe(&audio, None).await.unwrap().text,
            "second"
        );
        let directory = tempfile::tempdir().unwrap();
        service
            .save_and_reload(&directory.path().join("stt.json"), config)
            .await
            .unwrap();
        assert_eq!(
            service.transcribe(&audio, None).await.unwrap().text,
            "second"
        );
    }

    #[tokio::test]
    async fn current_file_preset_is_opt_in_and_has_its_own_wire_contract() {
        let server = MockServer::start().await;
        Mock::given(path("/current/audio/transcriptions"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "text":"new", "languages":[{"code":"zh"}]
            })))
            .expect(6)
            .mount(&server)
            .await;
        Mock::given(path("/custom/audio/transcriptions"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "text":"old", "segments":[{"start":0.0,"end":1.0,"text":"old","no_speech_prob":0.1}]
            })))
            .expect(1)
            .mount(&server)
            .await;
        // Empty hints are omitted; documented ISO 639-3/zh regional codes are not truncated.
        let mut defaults = SttConfig::default();
        assert_eq!(defaults.active_provider, "openai_whisper");
        let legacy = defaults
            .providers
            .iter()
            .find(|p| p.id == "openai_whisper")
            .unwrap();
        assert_eq!(legacy.model.as_deref(), Some("whisper-1"));
        let mut current = defaults
            .providers
            .iter()
            .find(|p| p.id == "openai_transcribe")
            .expect("opt-in current preset")
            .clone();
        assert!(!current.enabled);
        assert_eq!(current.model.as_deref(), Some("gpt-transcribe"));
        current.id = "chosen".into();
        current.base_url = Some(format!("{}/current", server.uri()));
        current.enabled = true;
        let mut compatible = defaults
            .providers
            .iter()
            .find(|p| p.id == "faster_whisper")
            .unwrap()
            .clone();
        compatible.id = "server".into();
        compatible.base_url = Some(format!("{}/custom", server.uri()));
        compatible.model = Some("my-model".into());
        compatible.enabled = true;
        defaults.providers = vec![compatible, current];
        defaults.active_provider = "chosen".into();
        let service = SttService::init_from_config(&defaults).await;
        let audio = AudioSource::Encoded {
            data: vec![0],
            format: "wav".into(),
        };
        let result = service.transcribe(&audio, Some("zh")).await.unwrap();
        assert_eq!(result.text, "new");
        assert!(result.segments.is_empty()); // Don't fabricate timing from a text-only response.
        assert_eq!(service.transcribe(&audio, None).await.unwrap().text, "new");
        assert_eq!(
            service.transcribe(&audio, Some("  ")).await.unwrap().text,
            "new"
        );
        assert_eq!(
            service
                .transcribe(&audio, Some(" zh-TW "))
                .await
                .unwrap()
                .text,
            "new"
        );
        assert_eq!(
            service.transcribe(&audio, Some("YUE")).await.unwrap().text,
            "new"
        );
        assert_eq!(
            service
                .transcribe(&audio, Some(" AuTo "))
                .await
                .unwrap()
                .text,
            "new"
        );
        assert!(matches!(
            service.transcribe(&audio, Some("en_US!")).await,
            Err(SttError::ConfigError(_))
        ));
        defaults.active_provider = "server".into();
        let tmp = tempfile::tempdir().unwrap();
        service
            .save_and_reload(&tmp.path().join("stt.json"), defaults)
            .await
            .unwrap();
        let old = service.transcribe(&audio, Some("zh")).await.unwrap();
        assert_eq!(old.text, "old");
        assert_eq!(old.segments.len(), 1);
        let requests = server.received_requests().await.unwrap();
        let body = |n: usize| String::from_utf8_lossy(&requests[n].body);
        assert!(body(0).contains("name=\"model\"\r\n\r\ngpt-transcribe"));
        assert!(body(0).contains("name=\"response_format\"\r\n\r\njson"));
        assert!(body(0).contains("name=\"languages[]\"\r\n\r\nzh"));
        assert!(!body(0).contains("name=\"language\""));
        assert!(!body(1).contains("name=\"languages[]\""));
        assert!(!body(1).contains("name=\"language\""));
        assert!(!body(2).contains("name=\"languages[]\""));
        assert!(body(3).contains("name=\"languages[]\"\r\n\r\nzh-tw"));
        assert!(body(4).contains("name=\"languages[]\"\r\n\r\nyue"));
        assert!(!body(5).contains("name=\"languages[]\""));
        assert!(body(6).contains("name=\"model\"\r\n\r\nmy-model"));
        assert!(body(6).contains("name=\"response_format\"\r\n\r\nverbose_json"));
        assert!(body(6).contains("name=\"language\"\r\n\r\nzh"));
        assert!(!body(6).contains("name=\"languages[]\""));
    }
}
