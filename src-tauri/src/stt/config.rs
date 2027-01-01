//! STT configuration — persisted to `stt_config.json`.

use crate::error::KokoroError;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
pub struct SttProviderConfig {
    pub id: String,
    /// "openai_whisper", "whisper_cpp", "faster_whisper", "local_whisper", "sensevoice_local"
    pub provider_type: String,
    #[serde(default = "default_true")]
    pub enabled: bool,

    /// Direct API key (takes precedence over env var)
    #[serde(default)]
    pub api_key: Option<String>,
    /// Environment variable name to read API key from
    #[serde(default)]
    pub api_key_env: Option<String>,
    /// Base URL for the API
    #[serde(default)]
    pub base_url: Option<String>,
    /// Model name (e.g., "whisper-1")
    #[serde(default)]
    pub model: Option<String>,

    // ── sensevoice_local fields ────────────────────────
    /// Path to the ONNX model file (overrides recommended default when set)
    #[serde(default)]
    pub model_path: Option<String>,
    /// Path to the tokens.txt file (overrides recommended default when set)
    #[serde(default)]
    pub tokens_path: Option<String>,
    /// Number of inference threads (default: 2)
    #[serde(default)]
    pub num_threads: Option<i32>,
    /// Enable Inverse Text Normalization (default: true)
    #[serde(default)]
    pub use_itn: Option<bool>,
}

impl SttProviderConfig {
    pub fn resolve_api_key(&self) -> Option<String> {
        crate::config::resolve_api_key(&self.api_key, &self.api_key_env)
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
pub struct SttConfig {
    /// ID of the active STT provider
    #[serde(default = "default_active_provider")]
    pub active_provider: String,

    /// Optional language hint (BCP-47 code: "zh", "en", "ja", etc.)
    #[serde(default)]
    pub language: Option<String>,

    /// Auto-send transcribed text to chat (without requiring user to press Send)
    #[serde(default)]
    pub auto_send: bool,

    /// Wake word detection enabled
    #[serde(default)]
    pub wake_word_enabled: bool,

    /// Continuously listen for speech and start STT without a wake word.
    #[serde(default)]
    pub continuous_listening: bool,

    /// Wake word string (e.g. "你好心音"). Case-insensitive substring match.
    #[serde(default)]
    pub wake_word: Option<String>,

    #[serde(default = "default_providers")]
    pub providers: Vec<SttProviderConfig>,
}

fn default_active_provider() -> String {
    "openai_whisper".to_string()
}

pub fn default_providers_pub() -> Vec<SttProviderConfig> {
    default_providers()
}

fn default_providers() -> Vec<SttProviderConfig> {
    let hosted = |id: &str, model: &str, enabled| SttProviderConfig {
        id: id.into(),
        provider_type: id.into(),
        enabled,
        api_key: None,
        api_key_env: Some("OPENAI_API_KEY".to_string()),
        base_url: Some("https://api.openai.com/v1".to_string()),
        model: Some(model.into()),
        model_path: None,
        tokens_path: None,
        num_threads: None,
        use_itn: None,
    };
    vec![
        hosted("openai_whisper", "whisper-1", true),
        hosted("openai_transcribe", "gpt-transcribe", false),
        SttProviderConfig {
            id: "whisper_cpp".to_string(),
            provider_type: "whisper_cpp".to_string(),
            enabled: false,
            api_key: None,
            api_key_env: None,
            base_url: Some("http://127.0.0.1:8080".to_string()),
            model: None,
            model_path: None,
            tokens_path: None,
            num_threads: None,
            use_itn: None,
        },
        SttProviderConfig {
            id: "faster_whisper".to_string(),
            provider_type: "faster_whisper".to_string(),
            enabled: false,
            api_key: None,
            api_key_env: None,
            base_url: Some("http://127.0.0.1:8000/v1".to_string()),
            model: Some("medium".to_string()),
            model_path: None,
            tokens_path: None,
            num_threads: None,
            use_itn: None,
        },
        SttProviderConfig {
            id: "sensevoice".to_string(),
            provider_type: "sensevoice".to_string(),
            enabled: false,
            api_key: None,
            api_key_env: None,
            base_url: Some("http://127.0.0.1:50000".to_string()),
            model: None,
            model_path: None,
            tokens_path: None,
            num_threads: None,
            use_itn: None,
        },
        SttProviderConfig {
            id: "sensevoice_local".to_string(),
            provider_type: "sensevoice_local".to_string(),
            enabled: false,
            api_key: None,
            api_key_env: None,
            base_url: None,
            model: None,
            model_path: None,
            tokens_path: None,
            num_threads: Some(2),
            use_itn: Some(true),
        },
    ]
}

impl Default for SttConfig {
    fn default() -> Self {
        Self {
            active_provider: default_active_provider(),
            language: None,
            auto_send: false,
            wake_word_enabled: false,
            continuous_listening: false,
            wake_word: None,
            providers: default_providers(),
        }
    }
}

pub(crate) fn paused_config() -> SttConfig {
    SttConfig {
        active_provider: String::new(),
        providers: Vec::new(),
        ..SttConfig::default()
    }
}

pub fn load_config(path: &Path) -> SttConfig {
    crate::config::stt_store::load(path).unwrap_or_else(|error| {
        tracing::warn!(target: "stt", "STT settings unavailable: {error}");
        paused_config()
    })
}

pub fn save_config(path: &Path, config: &SttConfig) -> Result<(), KokoroError> {
    crate::config::stt_store::save(path, config)
}
