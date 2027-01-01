//! LLM Service — managed Tauri state holding the active LLM provider.
// pattern: Imperative Shell

use crate::error::KokoroError;
use crate::lifecycle::AppLifecycle;
use crate::llm::anthropic::AnthropicProvider;
use crate::llm::codex_runtime::CodexRuntimeProvider;
use crate::llm::llama_cpp::LlamaCppProvider;
use crate::llm::llm_config::{LlmConfig, LlmPreset, LlmProviderConfig};
use crate::llm::messages::user_text_message;
use crate::llm::ollama::OllamaProvider;
use crate::llm::provider::{LlmParams, LlmProvider, OpenAIProvider};
use crate::llm::responses::OpenAIResponsesProvider;
use async_openai::types::chat::ChatCompletionRequestMessage;
use async_trait::async_trait;
use futures::Stream;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;

const CONNECTION_TEST_PROMPT: &str = "Reply with the single word OK.";

/// Managed state for LLM access. Holds provider map + active provider id + config.
#[derive(Clone)]
pub struct LlmService {
    pub(crate) lifecycle: AppLifecycle,
    providers: Arc<RwLock<HashMap<String, Arc<dyn LlmProvider>>>>,
    active_provider_id: Arc<RwLock<String>>,
    config: Arc<RwLock<LlmConfig>>,
    /// Serializes the multi-field runtime snapshot. Individual fields remain
    /// separately owned for compatibility, but readers must hold this guard
    /// while observing more than one field.
    state_snapshot: Arc<RwLock<()>>,
    config_path: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
pub struct LlmConnectionTestedTarget {
    pub role: String,
    pub provider_id: String,
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
pub struct LlmConnectionTestResult {
    pub tested_targets: Vec<LlmConnectionTestedTarget>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ConnectionTestRole {
    Active,
    System,
}

impl ConnectionTestRole {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::System => "system",
        }
    }

    fn label(&self) -> &'static str {
        match self {
            Self::Active => "Active",
            Self::System => "System",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
struct ConnectionTestTarget {
    role: ConnectionTestRole,
    provider_id: String,
    provider_config: LlmProviderConfig,
}

impl LlmService {
    #[cfg(test)]
    pub(crate) fn for_test(provider: Arc<dyn LlmProvider>) -> Self {
        let id = provider.id().to_owned();
        let config = LlmConfig {
            active_provider: id.clone(),
            ..LlmConfig::default()
        };
        Self {
            lifecycle: AppLifecycle::new(),
            providers: Arc::new(RwLock::new(HashMap::from([(id.clone(), provider)]))),
            active_provider_id: Arc::new(RwLock::new(id)),
            config: Arc::new(RwLock::new(config)),
            state_snapshot: Arc::new(RwLock::new(())),
            config_path: PathBuf::new(),
        }
    }

    #[cfg(all(test, target_os = "windows"))]
    pub(crate) async fn replace_test_provider(&self, provider: Arc<dyn LlmProvider>) {
        let _snapshot = self.state_snapshot.write().await;
        let id = provider.id().to_owned();
        self.providers.write().await.insert(id.clone(), provider);
        *self.active_provider_id.write().await = id.clone();
        self.config.write().await.active_provider = id;
    }

    /// Create a new LlmService from a persisted config.
    #[cfg(test)]
    fn from_config(config: LlmConfig, config_path: PathBuf) -> Self {
        Self::from_config_with_lifecycle(config, config_path, AppLifecycle::new())
    }

    pub(crate) fn from_config_with_lifecycle(
        config: LlmConfig,
        config_path: PathBuf,
        lifecycle: AppLifecycle,
    ) -> Self {
        let original_config = config.clone();
        let invalid_identity = validate_config_provider_ids(&config).is_err();
        let normalized_config = if invalid_identity {
            // Keep malformed persisted data available for an explicit repair.
            // Do not normalize it into a different selected endpoint.
            tracing::warn!(target: "llm", "Invalid LLM provider IDs; ambiguous routes are unavailable. Repair the configuration in Settings.");
            config
        } else {
            normalize_config(config)
        };
        if normalized_config != original_config {
            tracing::warn!(
                target: "llm",
                "Normalized inconsistent LLM config: ensured selected providers are enabled and provider IDs are valid"
            );
            if let Err(error) =
                crate::llm::llm_config::save_config(&config_path, &normalized_config)
            {
                tracing::warn!(
                    target: "llm",
                    "Failed to persist normalized LLM config to {}: {}",
                    config_path.display(),
                    error
                );
            }
        }

        let providers = build_provider_map(&normalized_config, &lifecycle);
        let active_provider_id = if invalid_identity {
            normalized_config.active_provider.clone()
        } else {
            resolve_active_provider_id(&normalized_config)
                .map(str::to_owned)
                .unwrap_or_else(|| "openai".to_string())
        };

        Self {
            lifecycle,
            providers: Arc::new(RwLock::new(providers)),
            active_provider_id: Arc::new(RwLock::new(active_provider_id)),
            config: Arc::new(RwLock::new(normalized_config)),
            state_snapshot: Arc::new(RwLock::new(())),
            config_path,
        }
    }

    /// Try get a clone of the active provider (Arc'd for async use).
    pub async fn try_provider(&self) -> Result<Arc<dyn LlmProvider>, KokoroError> {
        let _snapshot_guard = self.state_snapshot.read().await;
        let config = self.config.read().await;
        let active_id = self.active_provider_id.read().await;
        let providers = self.providers.read().await;
        try_provider_by_id(&providers, &active_id)
            .map_err(|error| validate_config_provider_ids(&config).err().unwrap_or(error))
    }

    /// Get a clone of the active provider (Arc'd for async use).
    pub async fn provider(&self) -> Arc<dyn LlmProvider> {
        let _snapshot_guard = self.state_snapshot.read().await;
        let config = self.config.read().await;
        let active_id = self.active_provider_id.read().await;
        let providers = self.providers.read().await;
        provider_or_fallback(&config, &providers, &active_id, default_provider)
    }

    /// Get a clone of the current config.
    pub async fn config(&self) -> LlmConfig {
        let _snapshot_guard = self.state_snapshot.read().await;
        self.config.read().await.clone()
    }

    /// Read one committed provider generation for the entire chat turn.
    pub(crate) async fn execution_snapshot(
        &self,
    ) -> (LlmConfig, Arc<dyn LlmProvider>, Arc<dyn LlmProvider>) {
        let _snapshot_guard = self.state_snapshot.read().await;
        let config = self.config.read().await.clone();
        let active_id = self.active_provider_id.read().await.clone();
        let providers = self.providers.read().await;
        let chat = provider_or_fallback(&config, &providers, &active_id, default_provider);
        let system_id = selected_system_id(&config, &providers, &active_id);
        let mut system = provider_or_fallback(&config, &providers, system_id, || chat.clone());
        if let Some(model) = config
            .system_model
            .as_ref()
            .filter(|_| providers.contains_key(system_id))
        {
            if let Some(provider) = config
                .providers
                .iter()
                .find(|provider| provider.id == system_id && provider.enabled)
            {
                let mut provider = provider.clone();
                provider.model = Some(model.clone());
                system = Arc::from(build_from_provider_config(&provider, &self.lifecycle));
            }
        }
        (config, chat, system)
    }

    /// Update config, persist to disk, and hot-swap the active provider.
    pub async fn update_config(&self, new_config: LlmConfig) -> Result<(), KokoroError> {
        let _snapshot_guard = self.state_snapshot.write().await;
        let normalized_config = normalize_config(new_config);
        // Rebuild providers + active id first
        let rebuilt_providers = try_build_provider_map(&normalized_config, &self.lifecycle)?;
        let rebuilt_active_provider_id = resolve_active_provider_id(&normalized_config)
            .map(str::to_owned)
            .unwrap_or_else(|| "openai".to_string());

        // Persist only after successful rebuild
        crate::llm::llm_config::save_config(&self.config_path, &normalized_config)?;

        // Swap only after successful rebuild + persistence
        *self.providers.write().await = rebuilt_providers;
        *self.active_provider_id.write().await = rebuilt_active_provider_id;
        *self.config.write().await = normalized_config;

        Ok(())
    }
    /// Get the system provider (or fallback to active).
    pub async fn system_provider(&self) -> Arc<dyn LlmProvider> {
        let _snapshot_guard = self.state_snapshot.read().await;
        let config = self.config.read().await.clone();
        let active_id = self.active_provider_id.read().await.clone();
        let providers = self.providers.read().await;

        let resolved_id = selected_system_id(&config, &providers, &active_id).to_owned();
        let resolved_provider =
            provider_or_fallback(&config, &providers, &resolved_id, default_provider);

        if let Some(model_override) = config
            .system_model
            .filter(|_| providers.contains_key(&resolved_id))
        {
            if let Some(provider_config) = config
                .providers
                .iter()
                .find(|cfg| cfg.id == resolved_id && cfg.enabled)
            {
                let mut temporary_provider_config = provider_config.clone();
                temporary_provider_config.model = Some(model_override);
                return Arc::from(build_from_provider_config(
                    &temporary_provider_config,
                    &self.lifecycle,
                ));
            }
        }

        resolved_provider
    }
}

pub(crate) async fn test_config_connection(
    config: LlmConfig,
    lifecycle: &AppLifecycle,
) -> Result<LlmConnectionTestResult, KokoroError> {
    let normalized_config = normalize_config(config);
    let test_targets = build_connection_test_targets(&normalized_config)?;
    let mut tested_targets = Vec::with_capacity(test_targets.len());

    for target in test_targets {
        let provider = try_build_from_provider_config(&target.provider_config, lifecycle)?;
        let response = provider.chat(vec![user_text_message(CONNECTION_TEST_PROMPT)], None);
        let response = tokio::time::timeout(Duration::from_secs(15), response)
            .await
            .map_err(|_| {
                KokoroError::Llm(format!(
                    "{} provider '{}' connection test timed out after 15 seconds",
                    target.role.label(),
                    target.provider_id
                ))
            })?
            .map_err(|error| {
                KokoroError::Llm(format!(
                    "{} provider '{}' connection test failed: {}",
                    target.role.label(),
                    target.provider_id,
                    error
                ))
            })?;

        if response.trim().is_empty() {
            return Err(KokoroError::Llm(format!(
                "{} provider '{}' returned an empty response during connection test",
                target.role.label(),
                target.provider_id
            )));
        }

        tested_targets.push(LlmConnectionTestedTarget {
            role: target.role.as_str().to_string(),
            provider_id: target.provider_id,
            model: normalized_model_value(target.provider_config.model),
        });
    }

    Ok(LlmConnectionTestResult { tested_targets })
}

fn try_provider_by_id(
    providers: &HashMap<String, Arc<dyn LlmProvider>>,
    provider_id: &str,
) -> Result<Arc<dyn LlmProvider>, KokoroError> {
    if providers.is_empty() {
        return Err(KokoroError::Config(
            "No available LLM provider: provider map is empty".to_string(),
        ));
    }

    providers.get(provider_id).cloned().ok_or_else(|| {
        KokoroError::Config(format!(
            "No available LLM provider: target provider '{}' is not configured",
            provider_id
        ))
    })
}

fn duplicate_provider_ids(providers: &[LlmProviderConfig]) -> HashSet<&str> {
    let mut seen = HashSet::new();
    let mut duplicates = HashSet::new();
    for provider in providers {
        if !seen.insert(provider.id.as_str()) {
            duplicates.insert(provider.id.as_str());
        }
    }
    duplicates
}

fn validate_config_provider_ids(config: &LlmConfig) -> Result<(), KokoroError> {
    // Reusing an ID across distinct presets and the current list is valid.
    // Only competing definitions in the *same* list are ambiguous.
    for list in std::iter::once(config.providers.as_slice()).chain(
        config
            .presets
            .iter()
            .map(|preset| preset.providers.as_slice()),
    ) {
        if list.iter().any(|provider| provider.id.trim().is_empty()) {
            return Err(KokoroError::Config(
                "Blank LLM provider ID. Remove invalid providers or delete the malformed preset in Settings.".into(),
            ));
        }
        let duplicates = duplicate_provider_ids(list);
        if let Some(provider) = list
            .iter()
            .find(|provider| duplicates.contains(provider.id.as_str()))
        {
            return Err(KokoroError::Config(format!(
                "Duplicate LLM provider ID '{}'. Remove conflicting providers or delete the malformed preset in Settings.",
                provider.id
            )));
        }
    }
    Ok(())
}

/// An error-only result for the historical Arc-returning APIs. It never owns a
/// network client and cannot submit a request through any LLM method.
struct UnavailableProvider {
    id: String,
    message: String,
}

#[async_trait]
impl LlmProvider for UnavailableProvider {
    async fn chat(
        &self,
        _messages: Vec<ChatCompletionRequestMessage>,
        _options: Option<LlmParams>,
    ) -> Result<String, String> {
        Err(self.message.clone())
    }

    async fn chat_stream(
        &self,
        _messages: Vec<ChatCompletionRequestMessage>,
        _options: Option<LlmParams>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<String, String>> + Send>>, String> {
        Err(self.message.clone())
    }

    fn id(&self) -> &str {
        &self.id
    }
}

fn provider_or_fallback(
    config: &LlmConfig,
    providers: &HashMap<String, Arc<dyn LlmProvider>>,
    id: &str,
    fallback: impl FnOnce() -> Arc<dyn LlmProvider>,
) -> Arc<dyn LlmProvider> {
    try_provider_by_id(providers, id).unwrap_or_else(|error| {
        if let Err(identity_error) = validate_config_provider_ids(config) {
            // Do not replace an unresolved selection from a malformed profile
            // with a different endpoint or the legacy default cloud client.
            return Arc::new(UnavailableProvider {
                id: id.to_owned(),
                message: identity_error.to_string(),
            });
        }
        tracing::error!(target: "llm", "Failed to resolve LLM provider: {}", error);
        fallback()
    })
}

fn selected_system_id<'a>(
    config: &'a LlmConfig,
    providers: &HashMap<String, Arc<dyn LlmProvider>>,
    active_id: &'a str,
) -> &'a str {
    if validate_config_provider_ids(config).is_err() {
        return config.system_provider.as_deref().unwrap_or(active_id);
    }
    config
        .system_provider
        .as_deref()
        .filter(|id| providers.contains_key(*id))
        .unwrap_or(active_id)
}

fn normalize_config(mut config: LlmConfig) -> LlmConfig {
    for provider in &mut config.providers {
        normalize_provider_identity(provider);
    }
    normalize_provider_selection(
        &mut config.active_provider,
        &mut config.system_provider,
        &mut config.providers,
    );

    for preset in &mut config.presets {
        for provider in &mut preset.providers {
            normalize_provider_identity(provider);
        }
        normalize_preset(preset);
    }

    config
}

fn normalize_preset(preset: &mut LlmPreset) {
    normalize_provider_selection(
        &mut preset.active_provider,
        &mut preset.system_provider,
        &mut preset.providers,
    );
}

fn normalize_provider_selection(
    active_provider: &mut String,
    system_provider: &mut Option<String>,
    providers: &mut [LlmProviderConfig],
) {
    if let Some(active_index) = providers
        .iter()
        .position(|provider| provider.id == *active_provider)
    {
        providers[active_index].enabled = true;
    } else if let Some(resolved_id) = providers
        .iter()
        .find(|provider| provider.enabled)
        // A system selection is explicitly enabled below. Never turn an unrelated
        // disabled provider into an explicit selection on the next restart.
        .or_else(|| {
            providers
                .iter()
                .find(|provider| system_provider.as_ref() == Some(&provider.id))
        })
        .map(|provider| provider.id.clone())
    {
        *active_provider = resolved_id;
    }

    if let Some(system_id) = system_provider.clone() {
        if let Some(system_index) = providers
            .iter()
            .position(|provider| provider.id == system_id)
        {
            providers[system_index].enabled = true;
        } else {
            *system_provider = None;
        }
    }
}

fn normalize_provider_identity(provider: &mut LlmProviderConfig) {
    if provider.id == "codex-runtime" && provider.provider_type != "codex_runtime" {
        tracing::warn!(
            target: "llm",
            "Repairing stale Codex Runtime provider identity (stored type: {})",
            provider.provider_type
        );
        provider.provider_type = "codex_runtime".to_string();
        provider.api_key = None;
        provider.api_key_env = None;
        provider.base_url = None;
        provider.model = None;
    }
}

fn resolve_active_provider_id(config: &LlmConfig) -> Option<&str> {
    if config
        .providers
        .iter()
        .any(|p| p.id == config.active_provider && p.enabled)
    {
        Some(config.active_provider.as_str())
    } else {
        config
            .providers
            .iter()
            .find(|p| p.enabled)
            .map(|p| p.id.as_str())
    }
}

fn build_connection_test_targets(
    config: &LlmConfig,
) -> Result<Vec<ConnectionTestTarget>, KokoroError> {
    validate_config_provider_ids(config)?;
    let active_provider_id = resolve_active_provider_id(config)
        .ok_or_else(|| {
            KokoroError::Config("No enabled LLM provider available to test".to_string())
        })?
        .to_string();
    let active_provider_config = find_enabled_provider_config(config, &active_provider_id)?;

    let mut targets = vec![ConnectionTestTarget {
        role: ConnectionTestRole::Active,
        provider_id: active_provider_id.clone(),
        provider_config: active_provider_config.clone(),
    }];

    let resolved_system_provider_id = config
        .system_provider
        .as_ref()
        .filter(|provider_id| {
            config
                .providers
                .iter()
                .any(|provider| provider.enabled && provider.id == **provider_id)
        })
        .cloned()
        .unwrap_or_else(|| active_provider_id.clone());

    let mut system_provider_config =
        find_enabled_provider_config(config, &resolved_system_provider_id)?;
    if let Some(system_model) = normalized_model_value(config.system_model.clone()) {
        system_provider_config.model = Some(system_model);
    }

    let should_test_system = resolved_system_provider_id != active_provider_id
        || normalized_model_value(system_provider_config.model.clone())
            != normalized_model_value(active_provider_config.model.clone());

    if should_test_system {
        targets.push(ConnectionTestTarget {
            role: ConnectionTestRole::System,
            provider_id: resolved_system_provider_id,
            provider_config: system_provider_config,
        });
    }

    Ok(targets)
}

fn find_enabled_provider_config(
    config: &LlmConfig,
    provider_id: &str,
) -> Result<LlmProviderConfig, KokoroError> {
    config
        .providers
        .iter()
        .find(|provider| provider.enabled && provider.id == provider_id)
        .cloned()
        .ok_or_else(|| {
            KokoroError::Config(format!(
                "LLM provider '{}' is not enabled or missing from the current configuration",
                provider_id
            ))
        })
}

fn normalized_model_value(model: Option<String>) -> Option<String> {
    model.and_then(|value| {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn build_provider_map(
    config: &LlmConfig,
    lifecycle: &AppLifecycle,
) -> HashMap<String, Arc<dyn LlmProvider>> {
    let duplicates = duplicate_provider_ids(&config.providers);
    let invalid_identity = validate_config_provider_ids(config).is_err();
    config
        .providers
        .iter()
        .filter(|cfg| {
            cfg.enabled && !cfg.id.trim().is_empty() && !duplicates.contains(cfg.id.as_str())
        })
        .filter_map(|cfg| {
            let provider = if invalid_identity {
                // The stored configuration was not normalized. Construct only
                // unambiguous, already-enabled and supported definitions.
                if cfg.id == "codex-runtime" && cfg.provider_type != "codex_runtime" {
                    return None;
                }
                try_build_from_provider_config(cfg, lifecycle).ok()?
            } else {
                build_from_provider_config(cfg, lifecycle)
            };
            Some((cfg.id.clone(), Arc::<dyn LlmProvider>::from(provider)))
        })
        .collect()
}

fn default_provider() -> Arc<dyn LlmProvider> {
    Arc::new(OpenAIProvider::new(
        String::new(),
        Some("https://api.openai.com/v1".to_string()),
        Some("gpt-4".to_string()),
    ))
}

fn try_build_provider_map(
    config: &LlmConfig,
    lifecycle: &AppLifecycle,
) -> Result<HashMap<String, Arc<dyn LlmProvider>>, KokoroError> {
    validate_config_provider_ids(config)?;
    config
        .providers
        .iter()
        .filter(|cfg| cfg.enabled)
        .map(|cfg| {
            Ok((
                cfg.id.clone(),
                Arc::<dyn LlmProvider>::from(try_build_from_provider_config(cfg, lifecycle)?),
            ))
        })
        .collect()
}

fn build_from_provider_config(
    cfg: &LlmProviderConfig,
    lifecycle: &AppLifecycle,
) -> Box<dyn LlmProvider> {
    try_build_from_provider_config(cfg, lifecycle).unwrap_or_else(|error| {
        tracing::warn!(
            target: "llm",
            "Failed to build provider {}: {}. Falling back to OpenAI-compatible provider",
            cfg.id,
            error
        );

        let api_key = cfg.resolve_api_key().unwrap_or_default();
        let model = cfg.model.clone().unwrap_or_else(|| "gpt-4".to_string());
        Box::new(
            OpenAIProvider::new(api_key, cfg.base_url.clone(), Some(model)).with_id(cfg.id.clone()),
        )
    })
}

fn try_build_from_provider_config(
    cfg: &LlmProviderConfig,
    lifecycle: &AppLifecycle,
) -> Result<Box<dyn LlmProvider>, KokoroError> {
    match cfg.provider_type.as_str() {
        "anthropic" => {
            let api_key = cfg.resolve_api_key().unwrap_or_default();
            let model = cfg
                .model
                .clone()
                .unwrap_or_else(|| "claude-sonnet-4-20250514".to_string());
            tracing::info!(
                target: "llm",
                "Initializing Anthropic provider: base_url={}, model={}",
                cfg.base_url
                    .as_deref()
                    .unwrap_or("https://api.anthropic.com/v1"),
                model
            );
            Ok(Box::new(
                AnthropicProvider::new(api_key, cfg.base_url.clone(), Some(model))
                    .with_id(cfg.id.clone()),
            ))
        }
        "ollama" => {
            let model = cfg.model.clone().unwrap_or_else(|| "llama3".to_string());
            tracing::info!(target: "llm", "Initializing Ollama provider: model={}", model);
            Ok(Box::new(
                OllamaProvider::new(cfg.base_url.clone(), model).with_id(cfg.id.clone()),
            ))
        }
        "llama_cpp" => {
            let model = cfg.model.clone().or_else(|| {
                cfg.extra
                    .get("llama_cpp_current_model")
                    .and_then(|value| value.as_str().map(str::to_string))
            });
            tracing::info!(
                target: "llm",
                "Initializing llama.cpp provider: base_url={}, model={}",
                cfg.base_url
                    .as_deref()
                    .unwrap_or("http://127.0.0.1:8080"),
                model.as_deref().unwrap_or("<unset>")
            );
            Ok(Box::new(LlamaCppProvider::new(
                cfg.base_url.clone(),
                model,
                cfg.id.clone(),
            )))
        }
        "codex_runtime" => {
            tracing::info!(target: "llm", "Initializing experimental Codex runtime provider");
            Ok(Box::new(CodexRuntimeProvider::new(
                cfg.id.clone(),
                cfg.model.clone(),
                lifecycle,
            )))
        }
        "openai" => {
            let api_key = cfg.resolve_api_key().unwrap_or_default();
            let model = cfg.model.clone().unwrap_or_else(|| "gpt-4".to_string());
            tracing::info!(
                target: "llm",
                "Initializing OpenAI provider: base_url={}, model={}",
                cfg.base_url
                    .as_deref()
                    .unwrap_or("https://api.openai.com/v1"),
                model
            );
            Ok(Box::new(
                OpenAIProvider::new(api_key, cfg.base_url.clone(), Some(model))
                    .with_id(cfg.id.clone()),
            ))
        }
        "openai_responses" => {
            let api_key = cfg.resolve_api_key().unwrap_or_default();
            let model = cfg.model.clone().unwrap_or_else(|| "gpt-4o".to_string());
            tracing::info!(
                target: "llm",
                "Initializing OpenAI Responses provider: base_url={}, model={}",
                cfg.base_url
                    .as_deref()
                    .unwrap_or("https://api.openai.com/v1"),
                model
            );
            Ok(Box::new(
                OpenAIResponsesProvider::new(api_key, cfg.base_url.clone(), Some(model))
                    .with_id(cfg.id.clone()),
            ))
        }
        unsupported => Err(KokoroError::Config(format!(
            "Unsupported LLM provider type: {}",
            unsupported
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn from_config_builds_provider_map_and_returns_active_provider() {
        let (config, path) = test_llm_config_with_two_enabled_providers();
        let service = LlmService::from_config(config.clone(), path);

        let provider = service.provider().await;
        assert_eq!(provider.id(), config.active_provider);

        let providers = service.providers.read().await;
        assert_eq!(providers.len(), 2);
        assert!(providers.contains_key(&config.active_provider));

        let active_provider_id = service.active_provider_id.read().await.clone();
        assert_eq!(active_provider_id, config.active_provider);
    }

    #[test]
    fn try_build_provider_supports_openai_responses_without_changing_openai() {
        let responses = LlmProviderConfig {
            id: "responses".to_string(),
            provider_type: "openai_responses".to_string(),
            enabled: true,
            supports_native_tools: true,
            api_key: Some("test-key".to_string()),
            api_key_env: None,
            base_url: Some("https://api.openai.com/v1".to_string()),
            model: Some("gpt-4o".to_string()),
            extra: std::collections::HashMap::new(),
        };
        let openai = LlmProviderConfig {
            id: "openai".to_string(),
            provider_type: "openai".to_string(),
            enabled: true,
            supports_native_tools: true,
            api_key: Some("test-key".to_string()),
            api_key_env: None,
            base_url: Some("https://api.openai.com/v1".to_string()),
            model: Some("gpt-4o".to_string()),
            extra: std::collections::HashMap::new(),
        };

        let responses_provider = try_build_from_provider_config(&responses, &AppLifecycle::new())
            .expect("Responses provider should be supported");
        let openai_provider = try_build_from_provider_config(&openai, &AppLifecycle::new())
            .expect("OpenAI provider should remain supported");

        assert_eq!(responses_provider.id(), "responses");
        assert_eq!(openai_provider.id(), "openai");
    }

    #[tokio::test]
    async fn from_config_uses_first_enabled_when_active_provider_is_missing() {
        let config = LlmConfig {
            active_provider: "missing-provider".to_string(),
            system_provider: None,
            system_model: None,
            providers: vec![
                LlmProviderConfig {
                    id: "disabled-provider".to_string(),
                    provider_type: "openai".to_string(),
                    enabled: false,
                    supports_native_tools: true,
                    api_key: Some("test-key-disabled".to_string()),
                    api_key_env: None,
                    base_url: Some("https://api.openai.com/v1".to_string()),
                    model: Some("gpt-4o-mini".to_string()),
                    extra: std::collections::HashMap::new(),
                },
                LlmProviderConfig {
                    id: "enabled-provider".to_string(),
                    provider_type: "openai".to_string(),
                    enabled: true,
                    supports_native_tools: true,
                    api_key: Some("test-key-enabled".to_string()),
                    api_key_env: None,
                    base_url: Some("https://api.openai.com/v1".to_string()),
                    model: Some("gpt-4o".to_string()),
                    extra: std::collections::HashMap::new(),
                },
            ],
            presets: vec![],
        };

        let config_path = temp_config_path("llm_config_missing_active_provider");
        let service = LlmService::from_config(config, config_path.clone());

        let provider = service.provider().await;
        assert_eq!(provider.id(), "enabled-provider");

        let normalized_config = service.config().await;
        assert_eq!(normalized_config.active_provider, "enabled-provider");

        let persisted_config = crate::llm::llm_config::load_config(&config_path);
        assert_eq!(persisted_config.active_provider, "enabled-provider");

        let _ = std::fs::remove_file(config_path);
    }

    #[tokio::test]
    async fn a_missing_selection_does_not_activate_disabled_providers_on_restart() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("llm_config.json");
        let mut config = test_config_with_named_providers();
        config.active_provider = "deleted".into();
        config.system_provider = None;
        for provider in &mut config.providers {
            provider.enabled = false;
        }
        let service = LlmService::from_config(test_config_with_named_providers(), path.clone());
        service.update_config(config.clone()).await.unwrap();
        let saved = crate::llm::llm_config::load_config(&path);
        assert_eq!(saved, config);
        let restarted = LlmService::from_config(saved, path);
        assert_eq!(restarted.config().await, config);
        assert!(restarted.try_provider().await.is_err());
    }

    #[tokio::test]
    async fn build_provider_map_excludes_disabled_providers() {
        let config = LlmConfig {
            active_provider: "enabled-provider".to_string(),
            system_provider: None,
            system_model: None,
            providers: vec![
                LlmProviderConfig {
                    id: "disabled-provider".to_string(),
                    provider_type: "openai".to_string(),
                    enabled: false,
                    supports_native_tools: true,
                    api_key: Some("test-key-disabled".to_string()),
                    api_key_env: None,
                    base_url: Some("https://api.openai.com/v1".to_string()),
                    model: Some("gpt-4o-mini".to_string()),
                    extra: std::collections::HashMap::new(),
                },
                LlmProviderConfig {
                    id: "enabled-provider".to_string(),
                    provider_type: "openai".to_string(),
                    enabled: true,
                    supports_native_tools: true,
                    api_key: Some("test-key-enabled".to_string()),
                    api_key_env: None,
                    base_url: Some("https://api.openai.com/v1".to_string()),
                    model: Some("gpt-4o".to_string()),
                    extra: std::collections::HashMap::new(),
                },
            ],
            presets: vec![],
        };

        let providers = build_provider_map(&config, &AppLifecycle::new());

        assert_eq!(providers.len(), 1);
        assert!(providers.contains_key("enabled-provider"));
        assert!(!providers.contains_key("disabled-provider"));
    }

    #[tokio::test]
    async fn try_build_provider_map_excludes_disabled_providers() {
        let config = LlmConfig {
            active_provider: "enabled-provider".to_string(),
            system_provider: None,
            system_model: None,
            providers: vec![
                LlmProviderConfig {
                    id: "disabled-provider".to_string(),
                    provider_type: "unsupported-provider".to_string(),
                    enabled: false,
                    supports_native_tools: true,
                    api_key: None,
                    api_key_env: None,
                    base_url: None,
                    model: None,
                    extra: std::collections::HashMap::new(),
                },
                LlmProviderConfig {
                    id: "enabled-provider".to_string(),
                    provider_type: "openai".to_string(),
                    enabled: true,
                    supports_native_tools: true,
                    api_key: Some("test-key-enabled".to_string()),
                    api_key_env: None,
                    base_url: Some("https://api.openai.com/v1".to_string()),
                    model: Some("gpt-4o".to_string()),
                    extra: std::collections::HashMap::new(),
                },
            ],
            presets: vec![],
        };

        let providers = try_build_provider_map(&config, &AppLifecycle::new()).unwrap();

        assert_eq!(providers.len(), 1);
        assert!(providers.contains_key("enabled-provider"));
        assert!(!providers.contains_key("disabled-provider"));
    }

    #[tokio::test]
    async fn system_provider_prefers_system_provider_id_when_present() {
        let service = make_service_with_active_and_system_provider();
        let expected = {
            let providers = service.providers.read().await;
            providers.get("system-provider").cloned().unwrap()
        };

        let provider = service.system_provider().await;

        assert_eq!(provider.id(), "system-provider");
        assert!(Arc::ptr_eq(&provider, &expected));
    }

    #[tokio::test]
    async fn system_provider_falls_back_to_active_when_system_missing() {
        let service = make_service_with_missing_system_provider();
        let expected_active = {
            let providers = service.providers.read().await;
            providers.get("active-provider").cloned().unwrap()
        };

        let provider = service.system_provider().await;

        assert_eq!(provider.id(), "active-provider");
        assert!(Arc::ptr_eq(&provider, &expected_active));
    }

    #[tokio::test]
    async fn returns_explicit_error_when_no_available_provider() {
        let service = make_service_with_no_enabled_provider();

        let result = service.try_provider().await;

        assert!(result.is_err());
        let error_message = result.err().unwrap().to_string();
        assert!(error_message.contains("No available LLM provider"));
    }

    #[tokio::test]
    async fn provider_falls_back_to_default_when_no_available_provider() {
        let service = make_service_with_no_enabled_provider();

        let provider = service.provider().await;

        assert_eq!(provider.id(), "openai");
    }

    #[tokio::test]
    async fn system_provider_falls_back_to_default_when_no_available_provider() {
        let service = make_service_with_no_enabled_provider();

        let provider = service.system_provider().await;

        assert_eq!(provider.id(), "openai");
    }

    #[tokio::test]
    async fn from_config_normalizes_disabled_selected_providers_and_presets() {
        let config_path = temp_config_path("llm_config_from_config_normalization");
        let config = LlmConfig {
            active_provider: "ollama".to_string(),
            system_provider: Some("openai".to_string()),
            system_model: Some("qwen3-coder:30b".to_string()),
            providers: vec![
                LlmProviderConfig {
                    id: "openai".to_string(),
                    provider_type: "openai".to_string(),
                    enabled: false,
                    supports_native_tools: true,
                    api_key: Some("test-key-openai".to_string()),
                    api_key_env: None,
                    base_url: Some("https://api.openai.com/v1".to_string()),
                    model: Some("gpt-4o-mini".to_string()),
                    extra: std::collections::HashMap::new(),
                },
                LlmProviderConfig {
                    id: "ollama".to_string(),
                    provider_type: "ollama".to_string(),
                    enabled: false,
                    supports_native_tools: true,
                    api_key: None,
                    api_key_env: None,
                    base_url: Some("http://localhost:11434".to_string()),
                    model: Some("qwen3-coder:30b".to_string()),
                    extra: std::collections::HashMap::new(),
                },
            ],
            presets: vec![LlmPreset {
                id: "preset-1".to_string(),
                name: "Broken preset".to_string(),
                active_provider: "ollama".to_string(),
                system_provider: Some("openai".to_string()),
                system_model: None,
                providers: vec![
                    LlmProviderConfig {
                        id: "openai".to_string(),
                        provider_type: "openai".to_string(),
                        enabled: false,
                        supports_native_tools: true,
                        api_key: Some("test-key-openai".to_string()),
                        api_key_env: None,
                        base_url: Some("https://api.openai.com/v1".to_string()),
                        model: Some("gpt-4o-mini".to_string()),
                        extra: std::collections::HashMap::new(),
                    },
                    LlmProviderConfig {
                        id: "ollama".to_string(),
                        provider_type: "ollama".to_string(),
                        enabled: false,
                        supports_native_tools: true,
                        api_key: None,
                        api_key_env: None,
                        base_url: Some("http://localhost:11434".to_string()),
                        model: Some("qwen3-coder:30b".to_string()),
                        extra: std::collections::HashMap::new(),
                    },
                ],
            }],
        };

        let service = LlmService::from_config(config, config_path.clone());

        let provider = service.provider().await;
        assert_eq!(provider.id(), "ollama");

        let system_provider = service.system_provider().await;
        assert_eq!(system_provider.id(), "openai");

        let normalized_config = service.config().await;
        assert!(
            normalized_config
                .providers
                .iter()
                .find(|provider| provider.id == "ollama")
                .unwrap()
                .enabled
        );
        assert!(
            normalized_config
                .providers
                .iter()
                .find(|provider| provider.id == "openai")
                .unwrap()
                .enabled
        );
        assert!(
            normalized_config.presets[0]
                .providers
                .iter()
                .find(|provider| provider.id == "ollama")
                .unwrap()
                .enabled
        );
        assert!(
            normalized_config.presets[0]
                .providers
                .iter()
                .find(|provider| provider.id == "openai")
                .unwrap()
                .enabled
        );

        let persisted_config = crate::llm::llm_config::load_config(&config_path);
        assert!(
            persisted_config
                .providers
                .iter()
                .find(|provider| provider.id == "ollama")
                .unwrap()
                .enabled
        );
        assert!(
            persisted_config.presets[0]
                .providers
                .iter()
                .find(|provider| provider.id == "openai")
                .unwrap()
                .enabled
        );

        let _ = std::fs::remove_file(config_path);
    }

    #[tokio::test]
    async fn from_config_repairs_stale_codex_runtime_provider_identity() {
        let config_path = temp_config_path("llm_config_repairs_stale_codex_runtime");
        let config = LlmConfig {
            active_provider: "codex-runtime".to_string(),
            system_provider: None,
            system_model: None,
            providers: vec![LlmProviderConfig {
                id: "codex-runtime".to_string(),
                provider_type: "ollama".to_string(),
                enabled: true,
                supports_native_tools: true,
                api_key: None,
                api_key_env: None,
                base_url: Some("http://localhost:11434".to_string()),
                model: Some("llama3".to_string()),
                extra: std::collections::HashMap::new(),
            }],
            presets: vec![],
        };

        let service = LlmService::from_config(config, config_path.clone());
        let normalized = service.config().await;
        let provider = normalized
            .providers
            .iter()
            .find(|provider| provider.id == "codex-runtime")
            .expect("Codex Runtime provider should remain configured");

        assert_eq!(provider.provider_type, "codex_runtime");
        assert!(provider.base_url.is_none());
        assert!(provider.model.is_none());
        assert_eq!(service.provider().await.id(), "codex-runtime");

        let persisted = crate::llm::llm_config::load_config(&config_path);
        let persisted_provider = persisted
            .providers
            .iter()
            .find(|provider| provider.id == "codex-runtime")
            .expect("repaired provider should be persisted");
        assert_eq!(persisted_provider.provider_type, "codex_runtime");
        assert!(persisted_provider.base_url.is_none());
        assert!(persisted_provider.model.is_none());

        let _ = std::fs::remove_file(config_path);
    }

    #[tokio::test]
    async fn update_config_rebuilds_provider_map_and_switches_active_consistently() {
        let config_path = std::env::temp_dir().join(format!(
            "llm_config_update_config_atomic_{}.json",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));

        let service =
            LlmService::from_config(test_config_with_named_providers(), config_path.clone());

        let mut new_config = test_config_with_named_providers();
        new_config.active_provider = "system-provider".to_string();
        new_config.providers.retain(|p| p.id != "other-provider");

        service.update_config(new_config.clone()).await.unwrap();

        let updated_provider = service.provider().await;
        assert_eq!(updated_provider.id(), "system-provider");

        let updated_config = service.config().await;
        assert_eq!(updated_config.active_provider, "system-provider");

        let updated_providers = service.providers.read().await;
        assert_eq!(updated_providers.len(), 2);
        assert!(updated_providers.contains_key("system-provider"));
        assert!(!updated_providers.contains_key("other-provider"));
        drop(updated_providers);

        let mut invalid_config = new_config;
        invalid_config.active_provider = "broken-provider".to_string();
        invalid_config.providers = vec![LlmProviderConfig {
            id: "broken-provider".to_string(),
            provider_type: "unsupported-provider".to_string(),
            enabled: true,
            supports_native_tools: true,
            api_key: None,
            api_key_env: None,
            base_url: None,
            model: None,
            extra: std::collections::HashMap::new(),
        }];

        let result = service.update_config(invalid_config).await;
        assert!(result.is_err());

        let provider_after_failed_update = service.provider().await;
        assert_eq!(provider_after_failed_update.id(), "system-provider");

        let config_after_failed_update = service.config().await;
        assert_eq!(
            config_after_failed_update.active_provider,
            "system-provider"
        );

        let providers_after_failed_update = service.providers.read().await;
        assert_eq!(providers_after_failed_update.len(), 2);
        assert!(providers_after_failed_update.contains_key("system-provider"));
        assert!(!providers_after_failed_update.contains_key("broken-provider"));

        let persisted_config = crate::llm::llm_config::load_config(&config_path);
        assert_eq!(persisted_config.active_provider, "system-provider");

        let _ = std::fs::remove_file(config_path);
    }

    #[tokio::test]
    async fn update_config_enables_selected_providers_before_persisting() {
        let config_path = temp_config_path("llm_config_update_config_normalization");
        let service =
            LlmService::from_config(test_config_with_named_providers(), config_path.clone());

        let mut new_config = test_config_with_named_providers();
        new_config.active_provider = "other-provider".to_string();
        new_config.system_provider = Some("system-provider".to_string());
        for provider in &mut new_config.providers {
            if provider.id == "other-provider" || provider.id == "system-provider" {
                provider.enabled = false;
            }
        }

        service.update_config(new_config).await.unwrap();

        let provider = service.provider().await;
        assert_eq!(provider.id(), "other-provider");

        let system_provider = service.system_provider().await;
        assert_eq!(system_provider.id(), "system-provider");

        let updated_config = service.config().await;
        assert!(
            updated_config
                .providers
                .iter()
                .find(|provider| provider.id == "other-provider")
                .unwrap()
                .enabled
        );
        assert!(
            updated_config
                .providers
                .iter()
                .find(|provider| provider.id == "system-provider")
                .unwrap()
                .enabled
        );

        let persisted_config = crate::llm::llm_config::load_config(&config_path);
        assert!(
            persisted_config
                .providers
                .iter()
                .find(|provider| provider.id == "other-provider")
                .unwrap()
                .enabled
        );
        assert!(
            persisted_config
                .providers
                .iter()
                .find(|provider| provider.id == "system-provider")
                .unwrap()
                .enabled
        );

        let _ = std::fs::remove_file(config_path);
    }

    #[test]
    fn try_build_from_provider_config_supports_llama_cpp() {
        let cfg = LlmProviderConfig {
            id: "local-llama".to_string(),
            provider_type: "llama_cpp".to_string(),
            enabled: true,
            supports_native_tools: true,
            api_key: None,
            api_key_env: None,
            base_url: Some("http://127.0.0.1:8080".to_string()),
            model: Some("Qwen2.5-7B-Instruct".to_string()),
            extra: std::collections::HashMap::new(),
        };

        let provider = try_build_from_provider_config(&cfg, &AppLifecycle::new())
            .expect("llama.cpp should be supported");

        assert_eq!(provider.id(), "local-llama");
        assert!(provider.supports_native_tools());
    }

    #[test]
    fn try_build_from_provider_config_supports_anthropic() {
        let cfg = LlmProviderConfig {
            id: "claude".to_string(),
            provider_type: "anthropic".to_string(),
            enabled: true,
            supports_native_tools: true,
            api_key: Some("test-key".to_string()),
            api_key_env: None,
            base_url: Some("https://api.anthropic.com/v1".to_string()),
            model: Some("claude-sonnet-4-20250514".to_string()),
            extra: std::collections::HashMap::new(),
        };

        let provider = try_build_from_provider_config(&cfg, &AppLifecycle::new())
            .expect("anthropic should be supported");

        assert_eq!(provider.id(), "claude");
        assert!(provider.supports_native_tools());
    }

    #[test]
    fn try_build_from_provider_config_supports_codex_runtime_with_native_tools() {
        let cfg = LlmProviderConfig {
            id: "codex-runtime".to_string(),
            provider_type: "codex_runtime".to_string(),
            enabled: true,
            supports_native_tools: true,
            api_key: None,
            api_key_env: None,
            base_url: None,
            model: None,
            extra: std::collections::HashMap::new(),
        };

        let provider = try_build_from_provider_config(&cfg, &AppLifecycle::new())
            .expect("Codex runtime provider should be supported");

        assert_eq!(provider.id(), "codex-runtime");
        assert!(provider.supports_native_tools());
    }

    #[test]
    fn connection_test_targets_include_only_active_when_system_matches() {
        let config = test_config_with_named_providers();

        let targets = build_connection_test_targets(&config).unwrap();

        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].role, ConnectionTestRole::Active);
        assert_eq!(targets[0].provider_id, "active-provider");
    }

    #[test]
    fn connection_test_targets_include_distinct_system_provider() {
        let mut config = test_config_with_named_providers();
        config.system_provider = Some("system-provider".to_string());

        let targets = build_connection_test_targets(&config).unwrap();

        assert_eq!(targets.len(), 2);
        assert_eq!(targets[1].role, ConnectionTestRole::System);
        assert_eq!(targets[1].provider_id, "system-provider");
        assert_eq!(
            targets[1].provider_config.model.as_deref(),
            Some("gpt-4.1-mini")
        );
    }

    #[test]
    fn connection_test_targets_include_system_model_override_even_when_provider_matches() {
        let mut config = test_config_with_named_providers();
        config.system_model = Some("gpt-4.1-nano".to_string());

        let targets = build_connection_test_targets(&config).unwrap();

        assert_eq!(targets.len(), 2);
        assert_eq!(targets[1].role, ConnectionTestRole::System);
        assert_eq!(targets[1].provider_id, "active-provider");
        assert_eq!(
            targets[1].provider_config.model.as_deref(),
            Some("gpt-4.1-nano")
        );
    }

    fn make_service_with_active_and_system_provider() -> LlmService {
        let mut config = test_config_with_named_providers();
        config.active_provider = "active-provider".to_string();
        config.system_provider = Some("system-provider".to_string());
        LlmService::from_config(config, PathBuf::from("llm_config.test.json"))
    }

    fn make_service_with_missing_system_provider() -> LlmService {
        let mut config = test_config_with_named_providers();
        config.active_provider = "active-provider".to_string();
        config.system_provider = Some("missing-system-provider".to_string());
        LlmService::from_config(
            config,
            temp_config_path("llm_config_missing_system_provider"),
        )
    }

    fn make_service_with_no_enabled_provider() -> LlmService {
        let config = LlmConfig {
            active_provider: "missing-provider".to_string(),
            system_provider: None,
            system_model: None,
            providers: vec![],
            presets: vec![],
        };

        LlmService::from_config(config, PathBuf::from("llm_config.test.json"))
    }

    fn test_config_with_named_providers() -> LlmConfig {
        LlmConfig {
            active_provider: "active-provider".to_string(),
            system_provider: None,
            system_model: None,
            providers: vec![
                LlmProviderConfig {
                    id: "other-provider".to_string(),
                    provider_type: "openai".to_string(),
                    enabled: true,
                    supports_native_tools: true,
                    api_key: Some("test-key-other".to_string()),
                    api_key_env: None,
                    base_url: Some("https://api.openai.com/v1".to_string()),
                    model: Some("gpt-4o-mini".to_string()),
                    extra: std::collections::HashMap::new(),
                },
                LlmProviderConfig {
                    id: "active-provider".to_string(),
                    provider_type: "openai".to_string(),
                    enabled: true,
                    supports_native_tools: true,
                    api_key: Some("test-key-active".to_string()),
                    api_key_env: None,
                    base_url: Some("https://api.openai.com/v1".to_string()),
                    model: Some("gpt-4o".to_string()),
                    extra: std::collections::HashMap::new(),
                },
                LlmProviderConfig {
                    id: "system-provider".to_string(),
                    provider_type: "openai".to_string(),
                    enabled: true,
                    supports_native_tools: true,
                    api_key: Some("test-key-system".to_string()),
                    api_key_env: None,
                    base_url: Some("https://api.openai.com/v1".to_string()),
                    model: Some("gpt-4.1-mini".to_string()),
                    extra: std::collections::HashMap::new(),
                },
            ],
            presets: vec![],
        }
    }

    fn test_llm_config_with_two_enabled_providers() -> (LlmConfig, PathBuf) {
        let config = LlmConfig {
            active_provider: "provider-b".to_string(),
            system_provider: None,
            system_model: None,
            providers: vec![
                LlmProviderConfig {
                    id: "provider-a".to_string(),
                    provider_type: "openai".to_string(),
                    enabled: true,
                    supports_native_tools: true,
                    api_key: Some("test-key-a".to_string()),
                    api_key_env: None,
                    base_url: Some("https://api.openai.com/v1".to_string()),
                    model: Some("gpt-4o-mini".to_string()),
                    extra: std::collections::HashMap::new(),
                },
                LlmProviderConfig {
                    id: "provider-b".to_string(),
                    provider_type: "openai".to_string(),
                    enabled: true,
                    supports_native_tools: true,
                    api_key: Some("test-key-b".to_string()),
                    api_key_env: None,
                    base_url: Some("https://api.openai.com/v1".to_string()),
                    model: Some("gpt-4o".to_string()),
                    extra: std::collections::HashMap::new(),
                },
            ],
            presets: vec![],
        };

        (config, PathBuf::from("llm_config.test.json"))
    }

    fn temp_config_path(prefix: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "{}_{}.json",
            prefix,
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }
}
