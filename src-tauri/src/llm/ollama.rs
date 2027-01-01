//! Ollama provider.
//!
//! Chat traffic and model listing retain Ollama's OpenAI-compatible `/v1` endpoints.
//! Chat uses the common rich transport with the Ollama reasoning wire field.

use async_openai::types::chat::ChatCompletionRequestMessage;
use async_trait::async_trait;
use futures::Stream;
use serde::{Deserialize, Serialize};
use std::pin::Pin;
use std::time::Duration;

use crate::llm::provider::{
    ChatReasoningField, LlmChatMessage, LlmParams, LlmProvider, LlmStreamEvent, LlmToolDefinition,
    OpenAIProvider,
};

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
pub struct OllamaModelInfo {
    pub name: String,
    #[serde(default)]
    pub size: Option<u64>,
    #[serde(default)]
    pub modified_at: Option<String>,
}

pub struct OllamaProvider {
    inner: OpenAIProvider,
}

impl OllamaProvider {
    pub fn new(base_url: Option<String>, model: String) -> Self {
        let compat_base =
            normalize_ollama_chat_base_url(base_url.as_deref().unwrap_or("http://localhost:11434"));

        Self {
            inner: OpenAIProvider::new("ollama".to_string(), Some(compat_base), Some(model))
                .with_id("ollama".to_string())
                .with_reasoning_field(ChatReasoningField::Reasoning),
        }
    }

    pub fn with_id(mut self, id: String) -> Self {
        self.inner = self.inner.with_id(id);
        self
    }

    /// List available models from the Ollama server.
    pub async fn list_models(base_url: &str) -> Result<Vec<OllamaModelInfo>, String> {
        let endpoint = format!("{}/models", normalize_ollama_chat_base_url(base_url));
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .no_proxy()
            .build()
            .map_err(|e| format!("Failed to build Ollama probe client: {}", e))?;
        let response = client
            .get(&endpoint)
            .send()
            .await
            .map_err(|e| format!("Failed to list Ollama models at {}: {}", base_url, e))?;

        if !response.status().is_success() {
            let status = response.status();
            let error_text = response.text().await.unwrap_or_default();
            return Err(format!(
                "Ollama /v1/models returned error {}: {}",
                status, error_text
            ));
        }

        let payload = response
            .json::<OllamaModelListResponse>()
            .await
            .map_err(|e| format!("Failed to parse Ollama /v1/models response: {}", e))?;

        Ok(payload
            .data
            .into_iter()
            .filter_map(|model| non_empty_trimmed(model.id))
            .map(|name| OllamaModelInfo {
                name,
                size: None,
                modified_at: None,
            })
            .collect())
    }
}

#[derive(Debug, Deserialize)]
struct OllamaModelListResponse {
    #[serde(default)]
    data: Vec<OllamaOpenAiModel>,
}

#[derive(Debug, Deserialize)]
struct OllamaOpenAiModel {
    id: String,
}

fn non_empty_trimmed(text: String) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

#[async_trait]
impl LlmProvider for OllamaProvider {
    async fn chat(
        &self,
        messages: Vec<ChatCompletionRequestMessage>,
        options: Option<LlmParams>,
    ) -> Result<String, String> {
        self.inner.chat(messages, options).await
    }

    async fn chat_stream(
        &self,
        messages: Vec<ChatCompletionRequestMessage>,
        options: Option<LlmParams>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<String, String>> + Send>>, String> {
        self.inner.chat_stream(messages, options).await
    }

    async fn chat_stream_with_tools(
        &self,
        messages: Vec<ChatCompletionRequestMessage>,
        options: Option<LlmParams>,
        tools: Vec<LlmToolDefinition>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<LlmStreamEvent, String>> + Send>>, String> {
        self.inner
            .chat_stream_with_tools(messages, options, tools)
            .await
    }

    async fn chat_rich(
        &self,
        messages: Vec<LlmChatMessage>,
        options: Option<LlmParams>,
    ) -> Result<String, String> {
        self.inner.chat_rich(messages, options).await
    }

    async fn chat_stream_rich(
        &self,
        messages: Vec<LlmChatMessage>,
        options: Option<LlmParams>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<LlmStreamEvent, String>> + Send>>, String> {
        self.inner.chat_stream_rich(messages, options).await
    }

    async fn chat_stream_with_tools_rich(
        &self,
        messages: Vec<LlmChatMessage>,
        options: Option<LlmParams>,
        tools: Vec<LlmToolDefinition>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<LlmStreamEvent, String>> + Send>>, String> {
        self.inner
            .chat_stream_with_tools_rich(messages, options, tools)
            .await
    }

    fn id(&self) -> &str {
        self.inner.id()
    }
}

fn normalize_ollama_chat_base_url(base_url: &str) -> String {
    let trimmed = base_url.trim_end_matches('/');
    if trimmed.ends_with("/v1") {
        trimmed.to_string()
    } else {
        format!("{}/v1", trimmed)
    }
}

#[derive(Clone, Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "ollama:pull-progress")]
pub struct OllamaPullProgress {
    pub base_url: String,
    pub model: String,
    pub completed: u64,
    pub total: u64,
}

fn pull_endpoint(base: &str) -> Result<reqwest::Url, String> {
    let invalid = "Model installation requires a local Ollama server";
    let mut url = reqwest::Url::parse(base).map_err(|_| invalid)?;
    if !matches!(url.scheme(), "http" | "https")
        || !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        || !matches!(url.path().trim_end_matches('/'), "" | "/v1")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid.into());
    }
    url.set_path("/api/pull");
    Ok(url)
}

#[derive(Deserialize)]
struct PullLine {
    status: Option<String>,
    error: Option<String>,
    completed: Option<u64>,
    total: Option<u64>,
}

pub async fn pull_model(
    base: &str,
    model: &str,
    mut progress: impl FnMut(OllamaPullProgress) -> Result<(), String>,
) -> Result<(), String> {
    let endpoint = pull_endpoint(base)?;
    if model.is_empty()
        || model.len() > 200
        || model.contains("..")
        || !model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-:/".contains(&b))
    {
        return Err("Invalid model name".into());
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(8))
        .read_timeout(std::time::Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())?;
    let mut response = client
        .post(endpoint)
        .json(&serde_json::json!({"model": model, "stream": true}))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    // Ollama reports progress per layer. Only a terminal success confirms installation.
    let mut line = Vec::new();
    loop {
        let chunk = response.chunk().await.map_err(|e| e.to_string())?;
        for byte in chunk.as_deref().unwrap_or(b"\n") {
            if *byte != b'\n' {
                if line.len() >= 65536 {
                    return Err("Invalid Ollama response".into());
                }
                line.push(*byte);
                continue;
            }
            if !line.iter().all(u8::is_ascii_whitespace) {
                let item: PullLine = serde_json::from_slice(&line).map_err(|e| e.to_string())?;
                if let Some(error) = item.error {
                    return Err(error);
                }
                if !response.status().is_success() {
                    return Err(response.status().to_string());
                }
                if item.status.as_deref() == Some("success") {
                    return Ok(());
                }
                progress(OllamaPullProgress {
                    base_url: base.into(),
                    model: model.into(),
                    completed: item.completed.unwrap_or_default(),
                    total: item.total.unwrap_or_default(),
                })?;
            }
            line.clear();
        }
        if chunk.is_none() {
            return Err("Ollama stopped before installation completed".into());
        }
    }
}

#[cfg(test)]
mod pull_tests {
    use super::*;
    use wiremock::{
        matchers::{body_json, method, path},
        Mock, MockServer, ResponseTemplate,
    };

    #[tokio::test]
    async fn pull_requires_local_server_and_terminal_success() {
        assert!(pull_endpoint("https://example.org/v1").is_err());
        assert!(pull_endpoint("http://localhost:11434/other").is_err());
        let server = MockServer::start().await;
        for (model, end, ok) in [
            ("minicpm-v", r#"{"status":"success"}"#, true),
            ("unknown", r#"{"error":"not found"}"#, false),
            ("partial", "", false),
        ] {
            Mock::given(method("POST"))
                .and(path("/api/pull"))
                .and(body_json(serde_json::json!({"model": model,"stream":true})))
                .respond_with(ResponseTemplate::new(200).set_body_string(format!(
                    "{{\"status\":\"pulling\",\"completed\":3,\"total\":6}}\n{end}"
                )))
                .mount(&server)
                .await;
            let mut counts = vec![];
            let result = pull_model(&format!("{}/v1", server.uri()), model, |p| {
                counts.push((p.completed, p.total));
                Ok(())
            })
            .await;
            assert_eq!(result.is_ok(), ok);
            assert_eq!(counts, [(3, 6)]);
        }
    }
}
