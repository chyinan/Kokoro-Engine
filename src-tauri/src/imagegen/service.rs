// pattern: Imperative Shell

use super::config::{ImageGenProviderConfig, ImageGenSystemConfig};

use super::google::GoogleImageGenProvider;
use super::interface::{ImageGenError, ImageGenParams, ImageGenProvider};
use super::openai::OpenAIImageGenProvider;
use super::stable_diffusion::StableDiffusionProvider;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::RwLock;

#[derive(Clone, Deserialize, Serialize, specta::Type)]
pub struct ImageGenResult {
    pub image_url: String, // file:// path
    pub prompt: String,
    pub provider_id: String,
}

#[derive(Clone)]
pub struct ImageGenService {
    providers: Arc<RwLock<HashMap<String, Box<dyn ImageGenProvider>>>>,
    provider_configs: Arc<RwLock<HashMap<String, ImageGenProviderConfig>>>,
    default_provider: Arc<RwLock<Option<String>>>,
    output_dir: PathBuf,
    generating: Arc<AtomicBool>,
}

struct GenerationGuard {
    generating: Arc<AtomicBool>,
}

impl Drop for GenerationGuard {
    fn drop(&mut self) {
        self.generating.store(false, Ordering::SeqCst);
    }
}

impl ImageGenService {
    pub async fn init_from_config(config: &ImageGenSystemConfig) -> Self {
        // Determine output directory
        let app_data = crate::utils::paths::app_data_dir();
        let output_dir = app_data.join("generated_images");

        if let Err(e) = fs::create_dir_all(&output_dir) {
            tracing::error!(target: "imagegen", "Failed to create output directory: {}", e);
        }

        let service = Self {
            providers: Arc::new(RwLock::new(HashMap::new())),
            provider_configs: Arc::new(RwLock::new(HashMap::new())),
            default_provider: Arc::new(RwLock::new(config.default_provider.clone())),
            output_dir,
            generating: Arc::new(AtomicBool::new(false)),
        };

        if !config.enabled {
            tracing::info!(target: "imagegen", "Service is disabled in config");
            return service;
        }

        for provider_config in &config.providers {
            if !provider_config.enabled {
                continue;
            }

            match Self::build_provider(provider_config) {
                Some(provider) => {
                    tracing::info!(target: "imagegen", "Registering provider: {}", provider.id());
                    service
                        .register_provider(provider, provider_config.clone())
                        .await;
                }
                None => {
                    tracing::error!(
                        target: "imagegen",
                        "Failed to build provider '{}' (type: {})",
                        provider_config.id, provider_config.provider_type
                    );
                }
            }
        }

        service
    }

    fn build_provider(config: &ImageGenProviderConfig) -> Option<Box<dyn ImageGenProvider>> {
        match config.provider_type.as_str() {
            "openai" => {
                let api_key = config.resolve_api_key()?;
                match OpenAIImageGenProvider::new(
                    config.id.clone(),
                    api_key,
                    config.base_url.clone(),
                    config.model.clone(),
                ) {
                    Ok(provider) => Some(Box::new(provider)),
                    Err(e) => {
                        tracing::error!(
                            target: "imagegen",
                            "Failed to build OpenAI provider '{}': {}",
                            config.id,
                            e
                        );
                        None
                    }
                }
            }
            "stable_diffusion" => Some(Box::new(StableDiffusionProvider::new(
                config.id.clone(),
                config.base_url.clone(),
                config.model.clone(),
            ))),
            "google" => match GoogleImageGenProvider::new(config) {
                Ok(provider) => Some(Box::new(provider)),
                Err(e) => {
                    tracing::error!(
                        target: "imagegen",
                        "Failed to build Google provider '{}': {}",
                        config.id,
                        e
                    );
                    None
                }
            },
            other => {
                tracing::error!(target: "imagegen", "Unknown provider type: {}", other);
                None
            }
        }
    }

    pub async fn register_provider(
        &self,
        provider: Box<dyn ImageGenProvider>,
        config: ImageGenProviderConfig,
    ) {
        let id = provider.id();
        let mut providers = self.providers.write().await;
        providers.insert(id.clone(), provider);
        let mut configs = self.provider_configs.write().await;
        configs.insert(id, config);
    }

    pub async fn generate(
        &self,
        prompt: String,
        provider_id: Option<String>,
        params: Option<ImageGenParams>,
        window_size: Option<(u32, u32)>,
    ) -> Result<ImageGenResult, ImageGenError> {
        // Drop background requests if a generation is already in flight.
        if self
            .generating
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err(ImageGenError::Unavailable(
                "generation already in progress".to_string(),
            ));
        }

        // Keep the busy flag correct when the caller cancels or aborts this
        // future while the provider is still running.
        let _generation_guard = GenerationGuard {
            generating: self.generating.clone(),
        };

        let result = self
            .generate_inner(prompt, provider_id, params, window_size)
            .await;
        result
    }

    async fn generate_inner(
        &self,
        prompt: String,
        provider_id: Option<String>,
        params: Option<ImageGenParams>,
        window_size: Option<(u32, u32)>,
    ) -> Result<ImageGenResult, ImageGenError> {
        let providers = self.providers.read().await;

        let target_id = if let Some(id) = provider_id {
            id
        } else {
            let default = self.default_provider.read().await;
            let preferred = default.clone().ok_or(ImageGenError::ConfigError(
                "No default provider configured".to_string(),
            ))?;
            // Fall back to first registered provider if the configured default isn't available
            if providers.contains_key(&preferred) {
                preferred
            } else {
                providers
                    .keys()
                    .next()
                    .cloned()
                    .ok_or(ImageGenError::ConfigError(
                        "No providers registered".to_string(),
                    ))?
            }
        };

        let provider = providers
            .get(&target_id)
            .ok_or(ImageGenError::ProviderNotFound(target_id.clone()))?;

        if !provider.is_available().await {
            return Err(ImageGenError::Unavailable(format!(
                "Provider {} is not available",
                target_id
            )));
        }

        let mut gen_params = params.unwrap_or_default();
        if gen_params.prompt.is_empty() {
            gen_params.prompt = prompt.clone();
        }
        {
            let configs = self.provider_configs.read().await;
            if let Some(cfg) = configs.get(&target_id) {
                if gen_params.prompt_prefix.is_none() {
                    gen_params.prompt_prefix = cfg.prompt_prefix.clone();
                }
                if gen_params.negative_prompt.is_none() {
                    gen_params.negative_prompt = cfg.negative_prompt.clone();
                }
            }
        }

        if provider.provider_type() == "stable_diffusion" {
            gen_params.prompt =
                apply_prompt_prefix(gen_params.prompt_prefix.as_deref(), &gen_params.prompt);
        }

        if gen_params.size.as_deref() == Some("auto") {
            if let Some((w, h)) = window_size {
                gen_params.size = Some(format!("{}x{}", w, h));
            } else {
                gen_params.size = Some("1024x1024".to_string());
            }
        }

        let effective_prompt = gen_params.prompt.clone();
        let prompt_chars = effective_prompt.chars().count();
        tracing::info!(
            target: "imagegen",
            "Generating with provider '{}' (prompt_chars={})",
            target_id,
            prompt_chars
        );

        let response = provider.generate(gen_params).await?;

        const MAX_GENERATED_IMAGE_BYTES: usize = 32 * 1024 * 1024;
        if response.data.is_empty() || response.data.len() > MAX_GENERATED_IMAGE_BYTES {
            return Err(ImageGenError::GenerationFailed(
                "provider returned an invalid image payload".to_string(),
            ));
        }
        image::load_from_memory(&response.data).map_err(|error| {
            ImageGenError::GenerationFailed(format!(
                "provider returned invalid image data: {error}"
            ))
        })?;

        // Save image to disk
        let filename = format!(
            "{}_{}.{}",
            chrono::Utc::now().format("%Y%m%d_%H%M%S"),
            uuid::Uuid::new_v4(),
            response.format
        );
        let path = self.output_dir.join(&filename);

        fs::write(&path, &response.data)
            .map_err(|e| ImageGenError::GenerationFailed(format!("Failed to save image: {}", e)))?;

        // Construct file URL
        // In Tauri v2, we can't easily guess the "asset protocol" URL perfectly without knowing the scope,
        // but typically "file://" works if scope allows, or we use the custom protocol.
        // For now, let's return the absolute path, and frontend can convert it if needed,
        // OR we return a `asset://` compatible URL?
        // Actually `BackgroundLayer` likely expects a browser-compatible URL.
        // For local files in Tauri, we usually need the `tauri-plugin-fs` or `convertFileSrc`.
        // Ideally we return the absolute path, and the frontend helper utilizes `convertFileSrc`.

        let abs_path = path.to_string_lossy().to_string();

        Ok(ImageGenResult {
            image_url: abs_path,
            prompt: effective_prompt,
            provider_id: target_id,
        })
    }

    pub async fn list_providers(&self) -> Vec<String> {
        let providers = self.providers.read().await;
        providers.keys().cloned().collect()
    }

    pub async fn reload_from_config(
        &self,
        config: &ImageGenSystemConfig,
    ) -> Result<(), ImageGenError> {
        if !config.enabled {
            let mut providers = self.providers.write().await;
            providers.clear();
            let mut configs = self.provider_configs.write().await;
            configs.clear();
            let mut default = self.default_provider.write().await;
            *default = config.default_provider.clone();
            tracing::info!(target: "imagegen", "Reloaded 0 providers (service disabled)");
            return Ok(());
        }

        let mut new_providers: HashMap<String, Box<dyn ImageGenProvider>> = HashMap::new();
        let mut new_configs: HashMap<String, ImageGenProviderConfig> = HashMap::new();
        let mut first_provider_id: Option<String> = None;

        for provider_config in &config.providers {
            if !provider_config.enabled {
                continue;
            }
            if let Some(provider) = Self::build_provider(provider_config) {
                let id = provider.id();
                if first_provider_id.is_none() {
                    first_provider_id = Some(id.clone());
                }
                new_providers.insert(id.clone(), provider);
                new_configs.insert(id, provider_config.clone());
            }
        }

        if new_providers.is_empty() {
            tracing::error!(
                target: "imagegen",
                "Reload skipped: no valid providers built; keeping existing runtime providers"
            );
            return Err(ImageGenError::ConfigError(
                "no valid imagegen providers built from config; runtime providers unchanged"
                    .to_string(),
            ));
        }

        let mut new_default = config.default_provider.clone();
        if let Some(default_id) = new_default.as_ref() {
            if !new_providers.contains_key(default_id) {
                tracing::warn!(
                    target: "imagegen",
                    "Configured default provider '{}' is unavailable after reload; falling back",
                    default_id
                );
                new_default = first_provider_id.clone();
            }
        } else {
            new_default = first_provider_id.clone();
        }

        let mut providers = self.providers.write().await;
        *providers = new_providers;
        let mut configs = self.provider_configs.write().await;
        *configs = new_configs;
        let mut default = self.default_provider.write().await;
        *default = new_default;

        tracing::info!(target: "imagegen", "Reloaded {} providers", providers.len());
        Ok(())
    }
}

fn apply_prompt_prefix(prefix: Option<&str>, prompt: &str) -> String {
    let Some(prefix) = prefix.map(str::trim).filter(|value| !value.is_empty()) else {
        return prompt.to_string();
    };

    let prompt = prompt.trim();
    if prompt.is_empty() {
        return prefix.to_string();
    }

    if prefix.ends_with(',') {
        format!("{} {}", prefix, prompt)
    } else {
        format!("{}, {}", prefix, prompt)
    }
}

#[cfg(test)]
mod review_tests {
    use super::super::interface::ImageGenResponse;
    use super::*;
    use async_trait::async_trait;
    use std::sync::atomic::AtomicUsize;
    use tokio::sync::Notify;

    struct ControlledProvider {
        started: Arc<Notify>,
        calls: AtomicUsize,
        hang_first: bool,
    }

    #[async_trait]
    impl ImageGenProvider for ControlledProvider {
        fn id(&self) -> String {
            "controlled".into()
        }
        fn provider_type(&self) -> String {
            "test".into()
        }
        async fn is_available(&self) -> bool {
            true
        }
        async fn generate(&self, _: ImageGenParams) -> Result<ImageGenResponse, ImageGenError> {
            let call = self.calls.fetch_add(1, Ordering::SeqCst);
            self.started.notify_one();
            if self.hang_first && call == 0 {
                futures::future::pending::<()>().await;
            }
            if self.hang_first {
                return Err(ImageGenError::GenerationFailed(
                    "controlled retry reached provider".into(),
                ));
            }
            Ok(ImageGenResponse {
                format: "png".into(),
                data: b"not an image".to_vec(),
            })
        }
    }

    fn controlled_service(output: PathBuf, hang_first: bool) -> (ImageGenService, Arc<Notify>) {
        let started = Arc::new(Notify::new());
        let provider: Box<dyn ImageGenProvider> = Box::new(ControlledProvider {
            started: started.clone(),
            calls: AtomicUsize::new(0),
            hang_first,
        });
        (
            ImageGenService {
                providers: Arc::new(RwLock::new(HashMap::from([(
                    "controlled".into(),
                    provider,
                )]))),
                provider_configs: Arc::new(RwLock::new(HashMap::new())),
                default_provider: Arc::new(RwLock::new(Some("controlled".into()))),
                output_dir: output,
                generating: Arc::new(AtomicBool::new(false)),
            },
            started,
        )
    }

    #[tokio::test]
    async fn review_r12_cancelled_generation_must_allow_retry() {
        let directory = tempfile::tempdir().unwrap();
        let (service, started) = controlled_service(directory.path().into(), true);
        let worker = service.clone();
        let task =
            tokio::spawn(async move { worker.generate("first".into(), None, None, None).await });
        started.notified().await;
        task.abort();
        assert!(matches!(task.await, Err(join_error) if join_error.is_cancelled()));
        let retry = service.generate("retry".into(), None, None, None).await;
        assert!(
            matches!(retry, Err(ImageGenError::GenerationFailed(ref message)) if message == "controlled retry reached provider"),
            "retry did not reach the provider after cancellation"
        );
    }

    #[tokio::test]
    async fn review_r12_invalid_image_response_must_not_be_saved_as_success() {
        let directory = tempfile::tempdir().unwrap();
        let (service, _) = controlled_service(directory.path().into(), false);
        assert!(service
            .generate("test".into(), None, None, None)
            .await
            .is_err());
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 0);
    }
}
