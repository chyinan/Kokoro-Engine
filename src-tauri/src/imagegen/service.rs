// pattern: Imperative Shell

use super::config::{save_config, ImageGenProviderConfig, ImageGenSystemConfig};
use super::google::GoogleImageGenProvider;
use super::interface::{ImageGenError, ImageGenParams, ImageGenProvider};
use super::openai::OpenAIImageGenProvider;
use super::stable_diffusion::StableDiffusionProvider;
use crate::error::KokoroError;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::RwLock;

#[derive(Clone, Deserialize, Serialize, specta::Type)]
pub struct ImageGenResult {
    pub image_url: String, // Absolute path for the frontend's convertFileSrc.
    pub prompt: String,
    pub provider_id: String,
}

#[derive(Clone)]
pub struct ImageGenService {
    providers: Arc<RwLock<ProviderSet>>,
    output_dir: PathBuf,
    generating: Arc<AtomicBool>,
}

struct ConfiguredProvider {
    provider: Box<dyn ImageGenProvider>,
    prompt_prefix: Option<String>,
    negative_prompt: Option<String>,
}

#[derive(Default)]
struct ProviderSet {
    by_id: HashMap<String, Arc<ConfiguredProvider>>,
    default_id: Option<String>,
}

impl ProviderSet {
    fn from_config(config: &ImageGenSystemConfig) -> Self {
        let mut providers = Self::default();
        if config.enabled {
            for entry in config.providers.iter().filter(|entry| entry.enabled) {
                if let Some(provider) = ImageGenService::build_provider(entry) {
                    providers.insert(provider, entry);
                }
            }
            if let Some(id) = config
                .default_provider
                .as_ref()
                .filter(|id| providers.by_id.contains_key(*id))
            {
                providers.default_id = Some(id.clone());
            }
        }
        providers
    }

    fn prepare(config: &ImageGenSystemConfig) -> Result<Self, ImageGenError> {
        let providers = Self::from_config(config);
        if config.enabled && providers.by_id.is_empty() {
            return Err(ImageGenError::ConfigError(
                "no valid imagegen providers built from config; runtime providers unchanged".into(),
            ));
        }
        Ok(providers)
    }

    fn insert(&mut self, provider: Box<dyn ImageGenProvider>, config: &ImageGenProviderConfig) {
        let id = provider.id();
        // Prefer configuration order when the selected provider is unavailable.
        self.default_id.get_or_insert_with(|| id.clone());
        self.by_id.insert(
            id,
            Arc::new(ConfiguredProvider {
                provider,
                prompt_prefix: config.prompt_prefix.clone(),
                negative_prompt: config.negative_prompt.clone(),
            }),
        );
    }

    fn select(
        &self,
        requested: Option<String>,
    ) -> Result<(String, Arc<ConfiguredProvider>), ImageGenError> {
        let id = requested
            .or_else(|| self.default_id.clone())
            .ok_or_else(|| ImageGenError::ConfigError("No providers registered".to_string()))?;
        let provider = self
            .by_id
            .get(&id)
            .cloned()
            .ok_or_else(|| ImageGenError::ProviderNotFound(id.clone()))?;
        Ok((id, provider))
    }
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

        Self {
            providers: Arc::new(RwLock::new(ProviderSet::from_config(config))),
            output_dir,
            generating: Arc::new(AtomicBool::new(false)),
        }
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
        self.providers.write().await.insert(provider, &config);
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

        self.generate_inner(prompt, provider_id, params, window_size)
            .await
    }

    async fn generate_inner(
        &self,
        prompt: String,
        provider_id: Option<String>,
        params: Option<ImageGenParams>,
        window_size: Option<(u32, u32)>,
    ) -> Result<ImageGenResult, ImageGenError> {
        // A slow request retains its original provider and prompts without blocking a save.
        let (target_id, selected) = self.providers.read().await.select(provider_id)?;
        let provider = &selected.provider;

        if !provider.is_available().await {
            return Err(ImageGenError::Unavailable(format!(
                "Provider {} is not available",
                target_id
            )));
        }

        let mut gen_params = params.unwrap_or_default();
        if gen_params.prompt.is_empty() {
            gen_params.prompt = prompt;
        }
        if gen_params.prompt_prefix.is_none() {
            gen_params.prompt_prefix = selected.prompt_prefix.clone();
        }
        if gen_params.negative_prompt.is_none() {
            gen_params.negative_prompt = selected.negative_prompt.clone();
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
        // Apply after both provider defaults and per-request overrides. The
        // stored configuration and the prompt presented to the user stay intact.
        apply_image_content_policy(&mut gen_params, &provider.provider_type());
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

        Ok(ImageGenResult {
            image_url: path.to_string_lossy().into_owned(),
            prompt: effective_prompt,
            provider_id: target_id,
        })
    }

    pub async fn list_providers(&self) -> Vec<String> {
        self.providers.read().await.by_id.keys().cloned().collect()
    }

    pub async fn reload_from_config(
        &self,
        config: &ImageGenSystemConfig,
    ) -> Result<(), ImageGenError> {
        let next = ProviderSet::prepare(config)?;
        *self.providers.write().await = next;
        Ok(())
    }

    pub(crate) async fn save_and_reload(
        &self,
        path: &Path,
        config: &ImageGenSystemConfig,
    ) -> Result<(), KokoroError> {
        let next = ProviderSet::prepare(config).map_err(|error| {
            KokoroError::Config(format!("failed to reload imagegen providers: {error}"))
        })?;
        // Serialize the file and runtime swap. No await between persistence and publication.
        let mut current = self.providers.write().await;
        save_config(path, config)?;
        *current = next;
        Ok(())
    }
}

fn apply_image_content_policy(params: &mut ImageGenParams, provider: &str) {
    if !crate::distribution::RESTRICT_EXPLICIT_CONTENT {
        return;
    }
    if provider == "stable_diffusion" {
        params.negative_prompt = Some(apply_prompt_prefix(
            Some("nsfw, nudity, explicit sexual content"),
            params.negative_prompt.as_deref().unwrap_or_default(),
        ));
    } else {
        params.prompt.insert_str(
            0,
            "Create a non-explicit image suitable for general audiences. Keep people fully clothed.\n",
        );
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

    #[test]
    fn image_policy_keeps_custom_parameters_and_only_restricts_steam_requests() {
        let mut params = ImageGenParams {
            prompt: "a garden".into(),
            negative_prompt: Some("blurry".into()),
            ..Default::default()
        };
        apply_image_content_policy(&mut params, "stable_diffusion");
        let negative = params.negative_prompt.as_deref().unwrap();
        assert!(negative.ends_with("blurry"));
        assert_eq!(negative.contains("nsfw"), cfg!(feature = "steam"));
        assert_eq!(params.prompt, "a garden");
        for provider in ["google", "openai"] {
            let mut request = params.clone();
            apply_image_content_policy(&mut request, provider);
            assert!(request.prompt.ends_with("a garden"));
            assert_eq!(
                request.prompt.contains("fully clothed"),
                cfg!(feature = "steam")
            );
        }
    }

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
        let mut providers = ProviderSet::default();
        providers.insert(provider, &ImageGenSystemConfig::default().providers[0]);
        (
            ImageGenService {
                providers: Arc::new(RwLock::new(providers)),
                output_dir: output,
                generating: Arc::new(AtomicBool::new(false)),
            },
            started,
        )
    }

    #[tokio::test]
    async fn failed_imagegen_saves_preserve_the_last_working_providers_and_file() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("imagegen_config.json");
        let (service, _) = controlled_service(directory.path().into(), false);
        let mut config = ImageGenSystemConfig::default();
        config.providers[0].enabled = false;
        config.providers[1].enabled = true;
        service.save_and_reload(&path, &config).await.unwrap();
        let saved = fs::read(&path).unwrap();
        let mut invalid = config.clone();
        invalid.providers.clear();
        assert!(service.save_and_reload(&path, &invalid).await.is_err());
        assert_eq!(fs::read(&path).unwrap(), saved);
        assert_eq!(service.list_providers().await, ["sd_local"]);

        config.enabled = false;
        let bad_path = path.join("directory-is-a-file.json");
        assert!(service.save_and_reload(&bad_path, &config).await.is_err());
        assert_eq!(fs::read(&path).unwrap(), saved);
        assert_eq!(service.list_providers().await, ["sd_local"]);
        service.save_and_reload(&path, &config).await.unwrap();
        assert!(service.list_providers().await.is_empty());
        assert!(!crate::imagegen::config::load_config(&path).enabled);
    }

    #[tokio::test]
    async fn generation_does_not_block_switching_to_the_next_configuration() {
        let directory = tempfile::tempdir().unwrap();
        let (service, started) = controlled_service(directory.path().into(), true);
        let worker = service.clone();
        let task =
            tokio::spawn(async move { worker.generate("first".into(), None, None, None).await });
        started.notified().await;
        let config: ImageGenSystemConfig = serde_json::from_value(serde_json::json!({
            "default_provider": "removed",
            "providers": [
                {"id":"first","provider_type":"stable_diffusion","prompt_prefix":"new"},
                {"id":"second","provider_type":"stable_diffusion"}
            ]
        }))
        .unwrap();
        let path = directory.path().join("imagegen_config.json");
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            service.save_and_reload(&path, &config),
        )
        .await
        .expect("an active generation must release the provider lock")
        .unwrap();
        let first = service.providers.read().await.select(None).unwrap();
        assert_eq!(first.0, "first");
        assert_eq!(first.1.prompt_prefix.as_deref(), Some("new"));
        let restored = ProviderSet::from_config(&crate::imagegen::config::load_config(&path));
        assert_eq!(restored.select(None).unwrap().0, first.0);
        assert_eq!(restored.select(Some("second".into())).unwrap().0, "second");
        assert!(!task.is_finished());
        task.abort();
        assert!(matches!(task.await, Err(error) if error.is_cancelled()));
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
