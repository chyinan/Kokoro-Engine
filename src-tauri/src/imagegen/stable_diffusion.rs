use crate::imagegen::{ImageGenError, ImageGenParams, ImageGenProvider, ImageGenResponse};
use async_trait::async_trait;
use base64::{engine::general_purpose, Engine as _};
use reqwest::Client;
use serde::Serialize;
use serde_json::Value;

pub struct StableDiffusionProvider {
    id: String,
    base_url: String,
    checkpoint: Option<String>,
    client: Client,
}

#[cfg(test)]
#[path = "stable_diffusion_checkpoint_tests.rs"]
mod checkpoint_tests;

impl StableDiffusionProvider {
    pub fn new(id: String, base_url: Option<String>, model: Option<String>) -> Self {
        Self {
            id,
            base_url: base_url.unwrap_or_else(|| "http://127.0.0.1:7860".to_string()),
            checkpoint: model.map(|m| m.trim().to_owned()).filter(|m| !m.is_empty()),
            client: Client::builder()
                .timeout(std::time::Duration::from_secs(300))
                .no_proxy()
                .build()
                .unwrap_or_default(),
        }
    }
}

#[derive(Serialize, Clone)]
struct SdCheckpointSelection {
    override_settings: SdCheckpointOverride,
    override_settings_restore_afterwards: bool,
}

#[derive(Serialize, Clone)]
struct SdCheckpointOverride {
    sd_model_checkpoint: String,
}

#[derive(Serialize, Clone)]
struct SdTxt2ImgRequest {
    prompt: String,
    negative_prompt: String,
    seed: i64,
    styles: Vec<String>,
    width: u32,
    height: u32,
    steps: u32,
    cfg_scale: f32,
    sampler_name: Option<String>,
    batch_size: usize,
    #[serde(flatten)]
    checkpoint: Option<SdCheckpointSelection>,
}

#[async_trait]
impl ImageGenProvider for StableDiffusionProvider {
    fn id(&self) -> String {
        self.id.clone()
    }

    fn provider_type(&self) -> String {
        "stable_diffusion".to_string()
    }

    async fn is_available(&self) -> bool {
        // Try pinging the API
        let url = format!("{}/sdapi/v1/progress", self.base_url.trim_end_matches('/'));
        self.client.get(&url).send().await.is_ok()
    }

    async fn generate(&self, params: ImageGenParams) -> Result<ImageGenResponse, ImageGenError> {
        let url = format!("{}/sdapi/v1/txt2img", self.base_url.trim_end_matches('/'));

        // Parse size string "1024x1024" -> (1024, 1024)
        let (width, height) = match params.size.as_deref() {
            Some(value) => parse_size(value).ok_or_else(|| ImageGenError::ConfigError(
                "SD image size must be positive WIDTHxHEIGHT within the host image decoding budget".into()
            ))?,
            None => (512, 512),
        };

        let steps = match params.quality.as_deref() {
            Some("hd") | Some("high") | Some("best") => 50,
            Some("fast") | Some("draft") | Some("turbo") => 15,
            _ => 25,
        };

        // Map "style" string to styles vector if present
        let styles = params.style.map(|s| vec![s]).unwrap_or_default();

        let body = SdTxt2ImgRequest {
            prompt: params.prompt,
            negative_prompt: params.negative_prompt.unwrap_or_default(),
            seed: -1,
            styles,
            width,
            height,
            steps,
            checkpoint: self.checkpoint.as_ref().map(|name| SdCheckpointSelection {
                override_settings: SdCheckpointOverride {
                    sd_model_checkpoint: name.clone(),
                },
                override_settings_restore_afterwards: true,
            }),
            cfg_scale: 7.0,
            sampler_name: Some("Euler a".to_string()),
            // Note: Trait only supports returning one image, but we honor 'n' request
            // even if we only return the first one (or maybe SD uses n for grid?).
            // Ideally we should fix trait to return Vec<Image>.
            batch_size: params.n,
        };

        let client = self.client.clone();
        let body_clone = body.clone();
        let url_clone = url.clone();

        let res = crate::utils::http::request_with_retry(
            move || {
                let client = client.clone();
                let url = url_clone.clone();
                let body = body_clone.clone();
                async move { client.post(&url).json(&body).send().await }
            },
            2,
        )
        .await
        .map_err(|e| ImageGenError::GenerationFailed(e.to_string()))?;

        if !res.status().is_success() {
            let status = res.status();
            let text = res
                .text()
                .await
                .unwrap_or_else(|_| "Unknown error".to_string());
            return Err(ImageGenError::GenerationFailed(format!(
                "SD WebUI API Error {}: {}",
                status, text
            )));
        }

        let json: Value = res
            .json()
            .await
            .map_err(|e| ImageGenError::GenerationFailed(format!("Invalid JSON: {}", e)))?;

        // Response format: { "images": [ "base64..." ], "parameters": { ... }, "info": "..." }
        if let Some(images) = json.get("images").and_then(|v| v.as_array()) {
            if let Some(first) = images.first().and_then(|v| v.as_str()) {
                // Decode base64
                let bytes = general_purpose::STANDARD.decode(first).map_err(|e| {
                    ImageGenError::GenerationFailed(format!("Base64 decode error: {}", e))
                })?;

                return Ok(ImageGenResponse {
                    format: "png".to_string(), // SD WebUI usually returns PNG
                    data: bytes,
                });
            }
        }

        Err(ImageGenError::GenerationFailed(
            "Response missing 'images[0]'".to_string(),
        ))
    }
}

fn parse_size(size: &str) -> Option<(u32, u32)> {
    let (width, height) = size.split_once('x')?;
    let (width, height) = (width.parse::<u32>().ok()?, height.parse::<u32>().ok()?);
    let pixels = u64::from(width) * u64::from(height);
    // Even an 8-bit single-channel decoded image needs one byte per pixel.
    // This is a host allocation floor, not a guessed model-specific size limit.
    let budget = image::Limits::default().max_alloc;
    (width > 0 && height > 0 && budget.is_none_or(|bytes| pixels <= bytes))
        .then_some((width, height))
}
