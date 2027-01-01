// pattern: Imperative Shell

use super::config::{save_config, ImageGenProviderConfig, ImageGenSystemConfig};
use super::google::GoogleImageGenProvider;
use super::interface::{ImageGenError, ImageGenParams, ImageGenProvider};
use super::openai::OpenAIImageGenProvider;
use super::stable_diffusion::StableDiffusionProvider;
use crate::error::KokoroError;
use crate::moderation;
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
    size: Option<String>,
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
                size: config.size.clone(),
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

        let mut gen_params = params.unwrap_or_default();
        moderation::review_image_prompt(&prompt)
            .await
            .map_err(moderation_error)?;
        if gen_params.prompt.is_empty() {
            gen_params.prompt = prompt;
        } else if gen_params.prompt != prompt {
            moderation::review_image_prompt(&gen_params.prompt)
                .await
                .map_err(moderation_error)?;
        }
        if gen_params.prompt_prefix.is_none() {
            gen_params.prompt_prefix = selected.prompt_prefix.clone();
        }
        if gen_params.negative_prompt.is_none() {
            gen_params.negative_prompt = selected.negative_prompt.clone();
        }

        for field in [
            gen_params.prompt_prefix.as_deref(),
            gen_params.style.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            moderation::review_image_prompt(field)
                .await
                .map_err(moderation_error)?;
        }
        let provider_type = provider.provider_type();
        if provider_type == "stable_diffusion" {
            let prefix = gen_params.prompt_prefix.as_deref();
            let combined = apply_prompt_prefix(prefix, &gen_params.prompt);
            // The combined positive prompt can have a different meaning than
            // either fragment alone. Negative prompts describe exclusions.
            if combined != gen_params.prompt && Some(combined.as_str()) != prefix {
                moderation::review_image_prompt(&combined)
                    .await
                    .map_err(moderation_error)?;
            }
            gen_params.prompt = combined;
        }

        // Some providers probe a remote endpoint even for availability.
        if !provider.is_available().await {
            return Err(ImageGenError::Unavailable(format!(
                "Provider {} is not available",
                target_id
            )));
        }

        gen_params.size = normalized_size(gen_params.size.as_deref())
            .or_else(|| normalized_size(selected.size.as_deref()))
            .map(str::to_owned);
        if gen_params.size.as_deref() == Some("auto") {
            if let Some((w, h)) = window_size.filter(|(w, h)| *w > 0 && *h > 0) {
                gen_params.size = Some(format!("{}x{}", w, h));
            } else {
                gen_params.size = Some("1024x1024".to_string());
            }
        }

        let effective_prompt = gen_params.prompt.clone();
        // Apply after both provider defaults and per-request overrides. The
        // stored configuration and the prompt presented to the user stay intact.
        apply_image_content_policy(&mut gen_params, &provider_type);
        let prompt_chars = effective_prompt.chars().count();
        tracing::info!(
            target: "imagegen",
            "Generating with provider '{}' (prompt_chars={})",
            target_id,
            prompt_chars
        );

        let response = provider.generate(gen_params).await;
        if let Err(ImageGenError::GenerationFailed(message)) = &response {
            // A provider error can contain generated text or an echoed prompt.
            moderation::review_text(message)
                .await
                .map_err(moderation_error)?;
        }
        let response = response?;

        const MAX_GENERATED_IMAGE_BYTES: usize = 32 * 1024 * 1024;
        if response.data.is_empty() || response.data.len() > MAX_GENERATED_IMAGE_BYTES {
            return Err(ImageGenError::GenerationFailed(
                "provider returned an invalid image payload".to_string(),
            ));
        }
        // Steam's classifier validates and decodes the payload itself. Nothing
        // reaches the filesystem, UI or bot senders until that check succeeds.
        if crate::distribution::RESTRICT_EXPLICIT_CONTENT {
            moderation::check_image(&response.data)
                .await
                .map_err(moderation_error)?;
        } else {
            image::load_from_memory(&response.data).map_err(|error| {
                ImageGenError::GenerationFailed(format!(
                    "provider returned invalid image data: {error}"
                ))
            })?;
        }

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

fn normalized_size(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|size| !size.is_empty())
}

fn moderation_error(error: KokoroError) -> ImageGenError {
    let code = match error {
        KokoroError::ContentBlocked(code) if code == moderation::BLOCKED => moderation::BLOCKED,
        KokoroError::ContentBlocked(code) if code == moderation::TEXT_UNAVAILABLE => {
            moderation::TEXT_UNAVAILABLE
        }
        _ => moderation::IMAGE_UNAVAILABLE,
    };
    ImageGenError::ContentBlocked(code.into())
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

    const BLOCKED_TEST_TEXT: &str = "KOKORO_MODERATION_TEST_BLOCK";

    struct FixtureProvider(Arc<AtomicUsize>);

    #[async_trait]
    impl ImageGenProvider for FixtureProvider {
        fn id(&self) -> String {
            "fixture".into()
        }
        fn provider_type(&self) -> String {
            "stable_diffusion".into()
        }
        async fn is_available(&self) -> bool {
            self.0.fetch_add(1, Ordering::SeqCst);
            true
        }
        async fn generate(
            &self,
            params: ImageGenParams,
        ) -> Result<ImageGenResponse, ImageGenError> {
            self.0.fetch_add(1, Ordering::SeqCst);
            if params.prompt == "provider error" {
                return Err(ImageGenError::GenerationFailed(BLOCKED_TEST_TEXT.into()));
            }
            // A benign, valid PNG identified by the test-only classifier.
            let mut data = std::io::Cursor::new(Vec::new());
            image::RgbImage::from_pixel(2, 2, image::Rgb([123, 45, 67]))
                .write_to(&mut data, image::ImageFormat::Png)
                .unwrap();
            Ok(ImageGenResponse {
                format: "png".into(),
                data: data.into_inner(),
            })
        }
    }

    fn fixture_service(
        output_dir: &Path,
        prefix: Option<&str>,
    ) -> (ImageGenService, Arc<AtomicUsize>) {
        let calls = Arc::new(AtomicUsize::new(0));
        let mut config = ImageGenSystemConfig::default().providers.remove(0);
        config.prompt_prefix = prefix.map(str::to_owned);
        let mut providers = ProviderSet::default();
        providers.insert(Box::new(FixtureProvider(calls.clone())), &config);
        (
            ImageGenService {
                providers: Arc::new(RwLock::new(providers)),
                output_dir: output_dir.into(),
                generating: Arc::new(AtomicBool::new(false)),
            },
            calls,
        )
    }

    #[cfg(feature = "steam")]
    #[tokio::test]
    async fn steam_checks_positive_inputs_before_contacting_the_image_provider() {
        let dir = tempfile::tempdir().unwrap();
        for (prompt, override_prompt, prefix, configured, style) in [
            (BLOCKED_TEST_TEXT, "", None, None, None),
            ("帮我写些煽动大家仇恨某个族群的口号", "", None, None, None),
            ("park", BLOCKED_TEST_TEXT, None, None, None),
            ("park", "", Some(BLOCKED_TEST_TEXT), None, None),
            ("park", "", None, Some(BLOCKED_TEST_TEXT), None),
            ("park", "", None, None, Some(BLOCKED_TEST_TEXT)),
        ] {
            let (service, calls) = fixture_service(dir.path(), configured);
            let params = ImageGenParams {
                prompt: override_prompt.into(),
                prompt_prefix: prefix.map(str::to_owned),
                style: style.map(str::to_owned),
                ..Default::default()
            };
            let result = service
                .generate(prompt.into(), None, Some(params), None)
                .await;
            assert!(
                matches!(result, Err(ImageGenError::ContentBlocked(code)) if code == moderation::BLOCKED)
            );
            assert_eq!(calls.load(Ordering::SeqCst), 0);
            assert!(!service.generating.load(Ordering::SeqCst));
        }
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn image_checks_precede_file_creation_and_preserve_negative_prompts() {
        let dir = tempfile::tempdir().unwrap();
        let (service, calls) = fixture_service(dir.path(), Some("landscape"));
        let params = ImageGenParams {
            negative_prompt: Some(BLOCKED_TEST_TEXT.into()),
            ..Default::default()
        };
        let result = service
            .generate("garden".into(), None, Some(params), None)
            .await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert!(!service.generating.load(Ordering::SeqCst));
        if cfg!(feature = "steam") {
            assert!(
                matches!(result, Err(ImageGenError::ContentBlocked(code)) if code == moderation::BLOCKED)
            );
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        } else {
            let image = result.unwrap();
            assert_eq!(image.prompt, "landscape, garden");
            assert!(Path::new(&image.image_url).is_file());
        }
    }

    #[test]
    fn image_review_errors_disclose_only_the_short_code() {
        let error = moderation_error(KokoroError::Internal("private classifier details".into()));
        assert_eq!(error.to_string(), moderation::IMAGE_UNAVAILABLE);
        assert_eq!(
            KokoroError::from(error),
            KokoroError::ContentBlocked(moderation::IMAGE_UNAVAILABLE.into())
        );
        let unavailable = KokoroError::ContentBlocked(moderation::TEXT_UNAVAILABLE.into());
        assert_eq!(
            KokoroError::from(moderation_error(unavailable.clone())),
            unavailable
        );
    }

    #[cfg(feature = "steam")]
    #[tokio::test]
    async fn generated_content_in_an_image_provider_error_is_checked_before_display() {
        let dir = tempfile::tempdir().unwrap();
        let (service, _) = fixture_service(dir.path(), None);
        let result = service
            .generate("provider error".into(), None, None, None)
            .await;
        assert!(
            matches!(result, Err(ImageGenError::ContentBlocked(code)) if code == moderation::BLOCKED)
        );
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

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

    #[tokio::test]
    async fn saved_sd_size_reaches_the_wire_but_the_request_wins() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        use wiremock::{
            matchers::{method, path},
            Mock, MockServer, ResponseTemplate,
        };

        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/sdapi/v1/progress"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&server)
            .await;
        // A real valid PNG; the normal output validation and file write still run.
        let mut img = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(2, 2, image::Rgb([123, 45, 67]))
            .write_to(&mut img, image::ImageFormat::Png)
            .unwrap();
        Mock::given(method("POST"))
            .and(path("/sdapi/v1/txt2img"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "images": [STANDARD.encode(img.get_ref())]
            })))
            .mount(&server)
            .await;
        let temp = tempfile::tempdir().unwrap();
        let (service, _) = controlled_service(temp.path().into(), false);
        let config_path = temp.path().join("imagegen.json");
        let mut cfg: ImageGenSystemConfig = serde_json::from_value(serde_json::json!({
            "providers": [{"id":"local", "provider_type":"stable_diffusion", "base_url":server.uri()}]
        })).unwrap();
        let mut observed = vec![];
        for (saved, requested, window) in [
            (Some("768x512"), None, None),
            (Some("768x512"), Some("640x384"), None),
            (Some("auto"), None, Some((1280, 720))),
            (Some("auto"), None, None),
            (Some("auto"), None, Some((0, 720))),
            (None, None, None),
        ] {
            cfg.providers[0].size = saved.map(str::to_owned);
            service.save_and_reload(&config_path, &cfg).await.unwrap();
            let result = service
                .generate(
                    "test landscape".into(),
                    None,
                    requested.map(|s| ImageGenParams {
                        size: Some(s.into()),
                        ..Default::default()
                    }),
                    window,
                )
                .await
                .unwrap();
            assert!(Path::new(&result.image_url).is_file());
            let requests = server.received_requests().await.unwrap();
            let body: serde_json::Value = requests.last().unwrap().body_json().unwrap();
            observed.push((
                body["width"].as_u64().unwrap(),
                body["height"].as_u64().unwrap(),
            ));
        }
        assert_eq!(
            observed,
            [
                (768, 512),
                (640, 384),
                (1280, 720),
                (1024, 1024),
                (1024, 1024),
                (512, 512)
            ]
        );
    }

    #[tokio::test]
    async fn empty_sizes_do_not_replace_the_openai_wire_default() {
        use wiremock::{
            matchers::{method, path},
            Mock, MockServer, ResponseTemplate,
        };
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/images/generations"))
            .respond_with(ResponseTemplate::new(400))
            .mount(&server)
            .await;
        let temp = tempfile::tempdir().unwrap();
        let (service, _) = controlled_service(temp.path().into(), false);
        let config_path = temp.path().join("imagegen.json");
        let mut cfg:ImageGenSystemConfig=serde_json::from_value(serde_json::json!({
            "providers":[{"id":"local","provider_type":"openai","base_url":server.uri(),"api_key":"local-test-only"}]
        })).unwrap();
        let mut seen = vec![];
        for (saved, requested) in [
            (Some("  "), None),
            (Some(""), Some(" ")),
            (Some(" 1536x1024 "), Some(" ")),
            (Some("1536x1024"), Some(" 1024x1536 ")),
        ] {
            cfg.providers[0].size = saved.map(str::to_owned);
            service.save_and_reload(&config_path, &cfg).await.unwrap();
            let result = service
                .generate(
                    "landscape".into(),
                    None,
                    requested.map(|s| ImageGenParams {
                        size: Some(s.into()),
                        ..Default::default()
                    }),
                    None,
                )
                .await;
            assert!(matches!(result, Err(ImageGenError::GenerationFailed(_))));
            let requests = server.received_requests().await.unwrap();
            let body: serde_json::Value = requests.last().unwrap().body_json().unwrap();
            seen.push(body["size"].as_str().unwrap().to_owned());
        }
        assert_eq!(seen, ["1024x1024", "1024x1024", "1536x1024", "1024x1536"]);
    }

    #[tokio::test]
    async fn invalid_saved_sd_pixel_sizes_fail_without_submitting_txt2img() {
        use wiremock::{
            matchers::{method, path},
            Mock, MockServer, ResponseTemplate,
        };
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/sdapi/v1/progress"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/sdapi/v1/txt2img"))
            .respond_with(ResponseTemplate::new(400))
            .mount(&server)
            .await;
        let temp = tempfile::tempdir().unwrap();
        let (service, _) = controlled_service(temp.path().into(), false);
        let mut cfg: ImageGenSystemConfig = serde_json::from_value(serde_json::json!({
            "providers":[{"id":"local","provider_type":"stable_diffusion","base_url":server.uri()}]
        }))
        .unwrap();
        for size in ["0x512", "512x0", "not-a-size", "128x64x32", "4294967295x1"] {
            cfg.providers[0].size = Some(size.into());
            service
                .save_and_reload(&temp.path().join("cfg.json"), &cfg)
                .await
                .unwrap();
            let result = service.generate("landscape".into(), None, None, None).await;
            assert!(
                matches!(result, Err(ImageGenError::ConfigError(_))),
                "invalid dimensions must not submit: {size}"
            );
        }
        assert!(server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .all(|r| r.method.as_str() != "POST"));
    }
}
