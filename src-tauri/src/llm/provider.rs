// pattern: Mixed (unavoidable)
// Reason: provider implementations combine protocol transformation with HTTP stream orchestration.
//! LLM Provider trait and async-openai-backed provider implementation.

use async_openai::config::OpenAIConfig;
use async_openai::error::OpenAIError;
use async_openai::types::chat::{
    ChatCompletionMessageToolCallChunk, ChatCompletionRequestMessage, ChatCompletionTool,
    ChatCompletionToolChoiceOption, ChatCompletionTools, CreateChatCompletionRequest,
    CreateChatCompletionRequestArgs, FinishReason, FunctionObjectArgs, ToolChoiceOptions,
};
use async_openai::Client;
use async_trait::async_trait;
use eventsource_stream::Eventsource;
use futures::{channel::mpsc, SinkExt, Stream, StreamExt};
use reqwest::Client as HttpClient;
use serde::Deserialize;
use std::collections::HashMap;
use std::pin::Pin;

use crate::llm::messages::{
    sanitize_chat_tool_message_sequence, sanitize_llm_tool_message_sequence,
};

// ── Common Parameters ──────────────────────────────────
#[derive(Debug, Clone, Default)]
pub struct LlmParams {
    pub temperature: Option<f32>,
    pub max_tokens: Option<u32>,
    pub top_p: Option<f32>,
    pub frequency_penalty: Option<f32>,
    pub presence_penalty: Option<f32>,
    pub stop: Option<Vec<String>>,
}

#[derive(Debug, Clone)]
pub struct LlmToolParam {
    pub name: String,
    pub description: String,
    pub required: bool,
}

#[derive(Debug, Clone)]
pub struct LlmToolDefinition {
    pub name: String,
    pub description: String,
    pub parameters: Vec<LlmToolParam>,
}

#[derive(Debug, Clone)]
pub struct LlmToolCall {
    pub id: String,
    pub name: String,
    pub args: std::collections::HashMap<String, String>,
}

#[derive(Debug, Clone)]
pub enum LlmStreamEvent {
    Text(String),
    ReasoningContent(String),
    ToolCall(LlmToolCall),
    ProviderData(serde_json::Value),
}

#[derive(Debug, Clone)]
pub struct LlmChatMessage {
    pub message: ChatCompletionRequestMessage,
    pub reasoning_content: Option<String>,
    pub provider_data: Vec<serde_json::Value>,
}

impl From<ChatCompletionRequestMessage> for LlmChatMessage {
    fn from(message: ChatCompletionRequestMessage) -> Self {
        Self {
            message,
            reasoning_content: None,
            provider_data: Vec::new(),
        }
    }
}

#[derive(Default)]
struct PartialToolCall {
    id: String,
    name: String,
    arguments: String,
}

/// Keep the transport/parser future owned by the requesting stream. Each
/// producer waits for the consumer, and dropping the stream drops both.
pub(crate) fn driven_stream<T, F>(run: impl FnOnce(mpsc::Sender<T>) -> F) -> impl Stream<Item = T>
where
    F: std::future::Future<Output = ()>,
{
    let (sender, mut receiver) = mpsc::channel(0);
    let mut producer = Some(Box::pin(run(sender)));
    futures::stream::poll_fn(move |cx| {
        if producer
            .as_mut()
            .is_some_and(|task| task.as_mut().poll(cx).is_ready())
        {
            producer = None;
        }
        Pin::new(&mut receiver).poll_next(cx)
    })
}

/// Common interface for LLM providers (OpenAI, Ollama, etc.)
#[async_trait]
pub trait LlmProvider: Send + Sync {
    #[must_use = "await or poll this future to request the chat response"]
    async fn chat(
        &self,
        messages: Vec<ChatCompletionRequestMessage>,
        options: Option<LlmParams>,
    ) -> Result<String, String>;

    #[must_use = "await or poll this future to open the chat response stream"]
    async fn chat_stream(
        &self,
        messages: Vec<ChatCompletionRequestMessage>,
        options: Option<LlmParams>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<String, String>> + Send>>, String>;

    #[must_use = "await or poll this future to open the chat stream with tools"]
    async fn chat_stream_with_tools(
        &self,
        messages: Vec<ChatCompletionRequestMessage>,
        options: Option<LlmParams>,
        _tools: Vec<LlmToolDefinition>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<LlmStreamEvent, String>> + Send>>, String> {
        let stream = self.chat_stream(messages, options).await?;
        let mapped = stream.map(|item| item.map(LlmStreamEvent::Text));
        Ok(Box::pin(mapped))
    }

    fn supports_native_tools(&self) -> bool {
        false
    }

    #[must_use = "await or poll this future to request the rich-message chat response"]
    async fn chat_rich(
        &self,
        messages: Vec<LlmChatMessage>,
        options: Option<LlmParams>,
    ) -> Result<String, String> {
        self.chat(
            messages
                .into_iter()
                .map(|message| message.message)
                .collect(),
            options,
        )
        .await
    }

    #[must_use = "await or poll this future to open the rich-message chat stream"]
    async fn chat_stream_rich(
        &self,
        messages: Vec<LlmChatMessage>,
        options: Option<LlmParams>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<LlmStreamEvent, String>> + Send>>, String> {
        let stream = self
            .chat_stream(
                messages
                    .into_iter()
                    .map(|message| message.message)
                    .collect(),
                options,
            )
            .await?;
        Ok(Box::pin(stream.map(|item| item.map(LlmStreamEvent::Text))))
    }

    #[must_use = "await or poll this future to open the rich-message chat stream with tools"]
    async fn chat_stream_with_tools_rich(
        &self,
        messages: Vec<LlmChatMessage>,
        options: Option<LlmParams>,
        tools: Vec<LlmToolDefinition>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<LlmStreamEvent, String>> + Send>>, String> {
        self.chat_stream_with_tools(
            messages
                .into_iter()
                .map(|message| message.message)
                .collect(),
            options,
            tools,
        )
        .await
    }

    fn id(&self) -> &str;
}

// The configured URL may be a base or a pasted request URL, even in saved profiles.
fn normalize_openai_base_url(endpoint: &str) -> &str {
    let trimmed = endpoint.trim().trim_end_matches('/');
    trimmed
        .strip_suffix("/chat/completions")
        .or_else(|| trimmed.strip_suffix("/responses"))
        .filter(|base| !base.ends_with('/')) // Preserve hosts like http://responses.
        .unwrap_or(trimmed)
}

pub fn build_openai_client(api_key: String, base_url: Option<String>) -> Client<OpenAIConfig> {
    let mut config = OpenAIConfig::new().with_api_key(api_key);
    if let Some(base_url) = base_url {
        config = config.with_api_base(normalize_openai_base_url(&base_url));
    }
    Client::with_config(config)
}

pub async fn list_model_ids(client: &Client<OpenAIConfig>) -> Result<Vec<String>, String> {
    let response = client.models().list().await.map_err(format_openai_error)?;
    Ok(response.data.into_iter().map(|model| model.id).collect())
}

pub async fn create_chat(
    client: &Client<OpenAIConfig>,
    model: &str,
    messages: Vec<ChatCompletionRequestMessage>,
    options: Option<LlmParams>,
) -> Result<String, String> {
    let request = build_request(model, messages, options, None, false)?;
    let response = client
        .chat()
        .create(request)
        .await
        .map_err(format_openai_error)?;

    Ok(response
        .choices
        .first()
        .and_then(|choice| choice.message.content.clone())
        .unwrap_or_default())
}

pub async fn create_chat_stream(
    client: &Client<OpenAIConfig>,
    model: &str,
    messages: Vec<ChatCompletionRequestMessage>,
    options: Option<LlmParams>,
) -> Result<Pin<Box<dyn Stream<Item = Result<String, String>> + Send>>, String> {
    let request = build_request(model, messages, options, None, true)?;
    let mut stream = client
        .chat()
        .create_stream(request)
        .await
        .map_err(format_openai_error)?;

    Ok(Box::pin(driven_stream(|mut tx| async move {
        let mut finish_reason = None;
        while let Some(result) = stream.next().await {
            match result {
                Ok(chunk) => {
                    for choice in chunk.choices {
                        finish_reason = choice.finish_reason.or(finish_reason);
                        if let Some(content) = choice.delta.content {
                            if tx.send(Ok(content)).await.is_err() {
                                return;
                            }
                        }
                    }
                    if finish_reason.is_some() {
                        return;
                    }
                }
                Err(error) => {
                    let _ = tx.send(Err(format_openai_error(error))).await;
                    return;
                }
            }
        }

        // async-openai consumes [DONE] and exposes only parsed chunks. The
        // finish_reason is the only observable completion signal for this path.
        let _ = tx.send(Err(INCOMPLETE_OPENAI_STREAM.into())).await;
    })))
}

pub async fn create_chat_stream_with_tools(
    client: &Client<OpenAIConfig>,
    model: &str,
    messages: Vec<ChatCompletionRequestMessage>,
    options: Option<LlmParams>,
    tools: Vec<LlmToolDefinition>,
) -> Result<Pin<Box<dyn Stream<Item = Result<LlmStreamEvent, String>> + Send>>, String> {
    let request = build_request(model, messages, options, Some(tools), true)?;
    let mut stream = client
        .chat()
        .create_stream(request)
        .await
        .map_err(format_openai_error)?;

    Ok(Box::pin(driven_stream(|mut tx| async move {
        let mut pending_tool_calls: HashMap<u32, PartialToolCall> = HashMap::new();
        let mut finish_reason = None;

        while let Some(result) = stream.next().await {
            match result {
                Ok(chunk) => {
                    for choice in chunk.choices {
                        if let Some(content) = choice.delta.content {
                            if tx.send(Ok(LlmStreamEvent::Text(content))).await.is_err() {
                                return;
                            }
                        }

                        if let Some(tool_calls) = choice.delta.tool_calls {
                            apply_tool_call_chunks(&mut pending_tool_calls, tool_calls);
                        }

                        finish_reason = choice.finish_reason.or(finish_reason);
                    }
                    if finish_reason.is_some() {
                        break;
                    }
                }
                Err(error) => {
                    let _ = tx.send(Err(format_openai_error(error))).await;
                    return;
                }
            }
        }

        if finish_reason.is_none() {
            let _ = tx.send(Err(INCOMPLETE_OPENAI_STREAM.into())).await;
            return;
        }
        emit_completed_tool_calls(&mut tx, pending_tool_calls, finish_reason).await;
    })))
}

fn build_request(
    model: &str,
    messages: Vec<ChatCompletionRequestMessage>,
    options: Option<LlmParams>,
    tools: Option<Vec<LlmToolDefinition>>,
    stream: bool,
) -> Result<CreateChatCompletionRequest, String> {
    let opts = options.unwrap_or_default();
    let messages = sanitize_chat_tool_message_sequence(messages);
    let converted_tools = tools
        .filter(|tools| !tools.is_empty())
        .map(convert_tools)
        .transpose()?;

    let mut builder = CreateChatCompletionRequestArgs::default();
    builder.model(model);
    builder.messages(messages);
    builder.stream(stream);

    if let Some(value) = opts.temperature {
        builder.temperature(value);
    }
    if let Some(value) = opts.max_tokens {
        builder.max_tokens(value);
    }
    if let Some(value) = opts.top_p {
        builder.top_p(value);
    }
    if let Some(value) = opts.frequency_penalty {
        builder.frequency_penalty(value);
    }
    if let Some(value) = opts.presence_penalty {
        builder.presence_penalty(value);
    }
    if let Some(stop) = opts.stop {
        builder.stop(stop);
    }
    if let Some(tools) = converted_tools {
        builder.tools(tools);
        builder.tool_choice(ChatCompletionToolChoiceOption::Mode(
            ToolChoiceOptions::Auto,
        ));
        builder.parallel_tool_calls(false);
    }

    builder.build().map_err(|error| error.to_string())
}

fn build_rich_request_json(
    model: &str,
    messages: Vec<LlmChatMessage>,
    options: Option<LlmParams>,
    tools: Option<Vec<LlmToolDefinition>>,
    stream: bool,
    reasoning_field: ChatReasoningField,
) -> Result<serde_json::Value, String> {
    let messages = sanitize_llm_tool_message_sequence(messages);
    let reasoning_content = messages
        .iter()
        .map(|message| message.reasoning_content.clone())
        .collect::<Vec<_>>();
    let plain_messages = messages
        .into_iter()
        .map(|message| message.message)
        .collect::<Vec<_>>();
    let request = build_request(model, plain_messages, options, tools, stream)?;
    let mut value = serde_json::to_value(request).map_err(|error| error.to_string())?;

    if let Some(messages_value) = value
        .get_mut("messages")
        .and_then(|value| value.as_array_mut())
    {
        for (message_value, reasoning) in messages_value.iter_mut().zip(reasoning_content) {
            let Some(reasoning) = reasoning.filter(|value| !value.trim().is_empty()) else {
                continue;
            };
            let Some(message_object) = message_value.as_object_mut() else {
                continue;
            };
            if message_object.get("role").and_then(|value| value.as_str()) == Some("assistant") {
                message_object.insert(
                    reasoning_field.key().to_string(),
                    serde_json::Value::String(reasoning),
                );
            }
        }
    }

    Ok(value)
}

fn convert_tools(tools: Vec<LlmToolDefinition>) -> Result<Vec<ChatCompletionTools>, String> {
    tools
        .into_iter()
        .map(|tool| {
            let mut properties = serde_json::Map::new();
            let mut required = Vec::new();

            for param in &tool.parameters {
                properties.insert(
                    param.name.clone(),
                    serde_json::json!({
                        "type": "string",
                        "description": param.description,
                    }),
                );

                if param.required {
                    required.push(param.name.clone());
                }
            }

            let parameters = serde_json::json!({
                "type": "object",
                "properties": properties,
                "required": required,
                "additionalProperties": false,
            });

            let function = FunctionObjectArgs::default()
                .name(tool.name)
                .description(tool.description)
                .parameters(parameters)
                .build()
                .map_err(|error| error.to_string())?;

            Ok(ChatCompletionTools::Function(ChatCompletionTool {
                function,
            }))
        })
        .collect()
}

fn apply_tool_call_chunks(
    pending_tool_calls: &mut HashMap<u32, PartialToolCall>,
    chunks: Vec<ChatCompletionMessageToolCallChunk>,
) {
    for chunk in chunks {
        let entry = pending_tool_calls.entry(chunk.index).or_default();
        if let Some(id) = chunk.id {
            entry.id = id;
        }
        if let Some(function) = chunk.function {
            if let Some(name) = function.name {
                entry.name = name;
            }
            if let Some(arguments) = function.arguments {
                entry.arguments.push_str(&arguments);
            }
        }
    }
}

const INCOMPLETE_OPENAI_STREAM: &str =
    "OpenAI-compatible stream ended before a completion marker (finish_reason or [DONE])";

async fn emit_completed_tool_calls(
    tx: &mut mpsc::Sender<Result<LlmStreamEvent, String>>,
    pending_tool_calls: HashMap<u32, PartialToolCall>,
    finish_reason: Option<FinishReason>,
) {
    if !pending_tool_calls.is_empty()
        && matches!(
            finish_reason,
            Some(FinishReason::Length | FinishReason::ContentFilter)
        )
    {
        let _ = tx
            .send(Err(
                "OpenAI-compatible response ended before tool calls completed".into(),
            ))
            .await;
        return;
    }

    // Validate the whole batch before exposing any tool call. An empty or
    // unfinished argument string cannot be distinguished from missing deltas
    // by converting it to an empty argument map.
    let mut indexed = pending_tool_calls.into_iter().collect::<Vec<_>>();
    indexed.sort_unstable_by_key(|(index, _)| *index);
    let mut calls = Vec::with_capacity(indexed.len());
    for (_, call) in indexed {
        if call.name.trim().is_empty() {
            let _ = tx
                .send(Err("OpenAI-compatible tool call has no name".into()))
                .await;
            return;
        }
        let arguments = match serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(
            &call.arguments,
        ) {
            Ok(arguments) => arguments,
            Err(error) => {
                let _ = tx
                    .send(Err(format!(
                        "Invalid OpenAI-compatible tool call arguments for '{}': {error}",
                        call.name
                    )))
                    .await;
                return;
            }
        };
        calls.push(LlmToolCall {
            id: call.id,
            name: call.name,
            args: render_tool_arguments(arguments),
        });
    }

    for call in calls {
        if tx.send(Ok(LlmStreamEvent::ToolCall(call))).await.is_err() {
            return;
        }
    }
}

fn render_tool_arguments(
    map: serde_json::Map<String, serde_json::Value>,
) -> HashMap<String, String> {
    map.into_iter()
        .map(|(key, value)| {
            let rendered = match value {
                serde_json::Value::String(value) => value,
                other => other.to_string(),
            };
            (key, rendered)
        })
        .collect()
}

pub(crate) fn parse_tool_call_arguments(raw: &str) -> HashMap<String, String> {
    serde_json::from_str(raw.trim())
        .map(render_tool_arguments)
        .unwrap_or_default()
}

fn format_openai_error(error: OpenAIError) -> String {
    error.to_string()
}

/// The configured Chat Completions protocol determines the reasoning wire key.
#[derive(Clone, Copy)]
pub(crate) enum ChatReasoningField {
    ReasoningContent,
    Reasoning,
}

impl ChatReasoningField {
    fn key(self) -> &'static str {
        match self {
            Self::ReasoningContent => "reasoning_content",
            Self::Reasoning => "reasoning",
        }
    }
}

pub struct OpenAIProvider {
    http_client: HttpClient,
    api_key: String,
    base_url: String,
    model: String,
    provider_id: String,
    reasoning_field: ChatReasoningField,
}

impl OpenAIProvider {
    pub fn new(api_key: String, base_url: Option<String>, model: Option<String>) -> Self {
        let base_url = base_url.unwrap_or_else(|| "https://api.openai.com/v1".to_string());
        Self {
            http_client: HttpClient::new(),
            api_key,
            base_url: normalize_openai_base_url(&base_url).to_string(),
            model: model.unwrap_or_else(|| "gpt-3.5-turbo".to_string()),
            provider_id: "openai".to_string(),
            reasoning_field: ChatReasoningField::ReasoningContent,
        }
    }

    pub fn with_id(mut self, id: String) -> Self {
        self.provider_id = id;
        self
    }

    pub(crate) fn with_reasoning_field(mut self, field: ChatReasoningField) -> Self {
        self.reasoning_field = field;
        self
    }

    async fn post_chat_json(
        &self,
        request: serde_json::Value,
    ) -> Result<reqwest::Response, String> {
        let response = send_chat_request(|| {
            self.http_client
                .post(format!("{}/chat/completions", self.base_url))
                .bearer_auth(&self.api_key)
                .json(&request)
        })
        .await
        .map_err(|error| format!("Failed to call OpenAI-compatible chat API: {}", error))?;

        if response.status().is_success() {
            return Ok(response);
        }

        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        Err(format!("OpenAI-compatible API error {}: {}", status, text))
    }

    async fn create_chat_rich_inner(
        &self,
        messages: Vec<LlmChatMessage>,
        options: Option<LlmParams>,
    ) -> Result<String, String> {
        let request = build_rich_request_json(
            &self.model,
            messages,
            options,
            None,
            false,
            self.reasoning_field,
        )?;
        let response = self.post_chat_json(request).await?;
        let payload = response
            .json::<OpenAICompatChatResponse>()
            .await
            .map_err(|error| {
                format!("Failed to parse OpenAI-compatible response JSON: {}", error)
            })?;

        Ok(payload
            .choices
            .first()
            .and_then(|choice| choice.message.content.clone())
            .unwrap_or_default())
    }

    async fn create_chat_stream_rich_inner(
        &self,
        messages: Vec<LlmChatMessage>,
        options: Option<LlmParams>,
        tools: Option<Vec<LlmToolDefinition>>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<LlmStreamEvent, String>> + Send>>, String> {
        // Without a declared native tool catalog, preserve text/reasoning only.
        // A peer cannot opt itself into the host's native-tool path.
        let native_tools_declared = tools.as_ref().is_some_and(|tools| !tools.is_empty());
        let request = build_rich_request_json(
            &self.model,
            messages,
            options,
            tools,
            true,
            self.reasoning_field,
        )?;
        let response = self.post_chat_json(request).await?;
        let mut stream = response.bytes_stream().eventsource();
        let reasoning_field = self.reasoning_field;
        Ok(Box::pin(driven_stream(move |mut tx| async move {
            let mut pending_tool_calls: HashMap<u32, PartialToolCall> = HashMap::new();
            let mut finish_reason = None;
            let mut done = false;

            while let Some(event_result) = stream.next().await {
                let event = match event_result {
                    Ok(event) => event,
                    Err(error) => {
                        let _ = tx
                            .send(Err(format!(
                                "OpenAI-compatible SSE stream error: {}",
                                error
                            )))
                            .await;
                        return;
                    }
                };

                if event.data == "[DONE]" {
                    done = true;
                    break;
                }
                let parsed = match serde_json::from_str::<OpenAICompatStreamChunk>(&event.data) {
                    Ok(parsed) => parsed,
                    Err(error) => {
                        let _ = tx
                            .send(Err(format!(
                                "Failed to parse OpenAI-compatible stream event JSON: {error}"
                            )))
                            .await;
                        return;
                    }
                };
                for choice in parsed.choices {
                    let wire_reasoning = match reasoning_field {
                        ChatReasoningField::ReasoningContent => choice.delta.reasoning_content,
                        ChatReasoningField::Reasoning => choice.delta.reasoning,
                    };
                    let reasoning = match wire_reasoning {
                        None => None,
                        Some(serde_json::Value::String(value)) => Some(value),
                        Some(_) => {
                            let _ = tx
                                .send(Err(format!(
                                    "Invalid OpenAI-compatible {} stream field: expected a string",
                                    reasoning_field.key()
                                )))
                                .await;
                            return;
                        }
                    };
                    if let Some(reasoning) = reasoning {
                        if !reasoning.is_empty()
                            && tx
                                .send(Ok(LlmStreamEvent::ReasoningContent(reasoning)))
                                .await
                                .is_err()
                        {
                            return;
                        }
                    }
                    if let Some(content) = choice.delta.content {
                        if tx.send(Ok(LlmStreamEvent::Text(content))).await.is_err() {
                            return;
                        }
                    }

                    if let Some(tool_calls) =
                        choice.delta.tool_calls.filter(|_| native_tools_declared)
                    {
                        apply_tool_call_chunks(&mut pending_tool_calls, tool_calls);
                    }

                    finish_reason = choice.finish_reason.or(finish_reason);
                }
                if finish_reason.is_some() {
                    // The requested single choice is complete. Any optional
                    // usage-only chunk and [DONE] that follow are not needed.
                    break;
                }
            }

            if !done && finish_reason.is_none() {
                let _ = tx.send(Err(INCOMPLETE_OPENAI_STREAM.into())).await;
                return;
            }
            emit_completed_tool_calls(&mut tx, pending_tool_calls, finish_reason).await;
        })))
    }
}

#[derive(Debug, Deserialize)]
struct OpenAICompatChatResponse {
    choices: Vec<OpenAICompatChatChoice>,
}

#[derive(Debug, Deserialize)]
struct OpenAICompatChatChoice {
    message: OpenAICompatChatMessage,
}

#[derive(Debug, Deserialize)]
struct OpenAICompatChatMessage {
    content: Option<String>,
}

#[derive(Debug, Deserialize)]
struct OpenAICompatStreamChunk {
    choices: Vec<OpenAICompatStreamChoice>,
}

#[derive(Debug, Deserialize)]
struct OpenAICompatStreamChoice {
    delta: OpenAICompatStreamDelta,
    finish_reason: Option<FinishReason>,
}

#[derive(Debug, Deserialize)]
struct OpenAICompatStreamDelta {
    content: Option<String>,
    reasoning_content: Option<serde_json::Value>,
    reasoning: Option<serde_json::Value>,
    tool_calls: Option<Vec<ChatCompletionMessageToolCallChunk>>,
}

#[async_trait]
impl LlmProvider for OpenAIProvider {
    async fn chat(
        &self,
        messages: Vec<ChatCompletionRequestMessage>,
        options: Option<LlmParams>,
    ) -> Result<String, String> {
        self.create_chat_rich_inner(
            messages.into_iter().map(LlmChatMessage::from).collect(),
            options,
        )
        .await
    }

    async fn chat_stream(
        &self,
        messages: Vec<ChatCompletionRequestMessage>,
        options: Option<LlmParams>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<String, String>> + Send>>, String> {
        let stream = self
            .create_chat_stream_rich_inner(
                messages.into_iter().map(LlmChatMessage::from).collect(),
                options,
                None,
            )
            .await?;

        Ok(Box::pin(stream.filter_map(|event| async move {
            match event {
                Ok(LlmStreamEvent::Text(text)) => Some(Ok(text)),
                Ok(LlmStreamEvent::ReasoningContent(_))
                | Ok(LlmStreamEvent::ToolCall(_))
                | Ok(LlmStreamEvent::ProviderData(_)) => None,
                Err(error) => Some(Err(error)),
            }
        })))
    }

    async fn chat_stream_with_tools(
        &self,
        messages: Vec<ChatCompletionRequestMessage>,
        options: Option<LlmParams>,
        tools: Vec<LlmToolDefinition>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<LlmStreamEvent, String>> + Send>>, String> {
        self.create_chat_stream_rich_inner(
            messages.into_iter().map(LlmChatMessage::from).collect(),
            options,
            Some(tools),
        )
        .await
    }

    fn supports_native_tools(&self) -> bool {
        true
    }

    async fn chat_rich(
        &self,
        messages: Vec<LlmChatMessage>,
        options: Option<LlmParams>,
    ) -> Result<String, String> {
        self.create_chat_rich_inner(messages, options).await
    }

    async fn chat_stream_rich(
        &self,
        messages: Vec<LlmChatMessage>,
        options: Option<LlmParams>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<LlmStreamEvent, String>> + Send>>, String> {
        self.create_chat_stream_rich_inner(messages, options, None)
            .await
    }

    async fn chat_stream_with_tools_rich(
        &self,
        messages: Vec<LlmChatMessage>,
        options: Option<LlmParams>,
        tools: Vec<LlmToolDefinition>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<LlmStreamEvent, String>> + Send>>, String> {
        self.create_chat_stream_rich_inner(messages, options, Some(tools))
            .await
    }

    fn id(&self) -> &str {
        &self.provider_id
    }
}

// Only retry connection establishment. A read failure may already have a
// billable response or tool effects, so leave it to explicit regeneration.
pub(super) async fn send_chat_request(
    build: impl Fn() -> reqwest::RequestBuilder,
) -> reqwest::Result<reqwest::Response> {
    match build().send().await {
        Err(error) if error.is_connect() && !error.is_timeout() => {
            tokio::time::sleep(std::time::Duration::from_millis(600)).await;
            build().send().await
        }
        result => result,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        driven_stream, normalize_openai_base_url, LlmProvider, OpenAIProvider, SinkExt, StreamExt,
    };
    use crate::llm::messages::user_text_message;
    use serde_json::json;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[test]
    fn keeps_custom_api_bases_and_single_label_hosts() {
        assert_eq!(
            normalize_openai_base_url("http://responses/"),
            "http://responses"
        );
        assert_eq!(
            normalize_openai_base_url(" https://proxy.test/custom/responses/ "),
            "https://proxy.test/custom"
        );
    }

    #[tokio::test]
    async fn retries_refused_connection_only_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let attempts = AtomicUsize::new(0);
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let address = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        let result = super::send_chat_request(|| {
            attempts.fetch_add(1, Ordering::Relaxed);
            client.post(format!("http://{address}"))
        })
        .await;
        assert!(result.unwrap_err().is_connect());
        assert_eq!(attempts.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn chat_accepts_api_bases_and_full_openai_endpoints() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/proxy/v1/chat/completions"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "choices": [{"message": {"content": "OK"}}]
            })))
            .mount(&server)
            .await;

        for suffix in ["", "/chat/completions/", "/responses/"] {
            let provider = OpenAIProvider::new(
                "test-key".to_string(),
                Some(format!("{}/proxy/v1{suffix}", server.uri())),
                None,
            );
            let output = provider.chat(vec![user_text_message("hello")], None).await;
            assert_eq!(output.unwrap(), "OK");
        }
    }

    fn sse_chunk(delta: serde_json::Value, finish_reason: Option<&str>) -> String {
        format!(
            "data: {}\n\n",
            json!({
                "id": "chatcmpl-1", "object": "chat.completion.chunk", "created": 1,
                "model": "test",
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}]
            })
        )
    }

    #[tokio::test]
    async fn streamed_text_requires_completion_not_transport_eof() {
        // Test the raw compatible provider and the SDK used by Ollama/llama.cpp.
        // [DONE] is visible in the raw stream only; local SDK providers expose
        // their standard finish_reason in the parsed chunks.
        for (sdk, terminal, expected_ok) in [
            (false, "", false),
            (false, "data: [DONE]\n\n", true),
            (true, "", false),
            (true, "finish", true),
            (false, "finish", true),
            (false, "length", true),
            (true, "length", true),
        ] {
            let server = MockServer::start().await;
            let mut body = sse_chunk(json!({"content": "hello"}), None);
            match terminal {
                "finish" => body.push_str(&sse_chunk(json!({}), Some("stop"))),
                "length" => body.push_str(&sse_chunk(json!({}), Some("length"))),
                other => body.push_str(other),
            }
            Mock::given(method("POST"))
                .and(path("/v1/chat/completions"))
                .respond_with(ResponseTemplate::new(200).set_body_raw(body, "text/event-stream"))
                .mount(&server)
                .await;
            let base = Some(format!("{}/v1", server.uri()));
            let messages = vec![user_text_message("hello")];
            let stream = if sdk {
                let client = super::build_openai_client("test-key".into(), base);
                super::create_chat_stream(&client, "test", messages, None)
                    .await
                    .unwrap()
            } else {
                OpenAIProvider::new("test-key".into(), base, Some("test".into()))
                    .chat_stream(messages, None)
                    .await
                    .unwrap()
            };
            let events = stream.collect::<Vec<_>>().await;
            assert_eq!(events.first(), Some(&Ok("hello".into())));
            if expected_ok {
                assert_eq!(events.len(), 1, "sdk={sdk} terminal={terminal:?}");
            } else {
                assert!(
                    matches!(events.get(1), Some(Err(message)) if message.contains("ended before")),
                    "sdk={sdk}, terminal={terminal:?}, events={events:?}"
                );
                assert_eq!(events.len(), 2);
            }
        }
    }

    #[tokio::test]
    async fn tool_calls_are_only_emitted_after_complete_valid_response() {
        use super::{LlmStreamEvent, LlmToolDefinition};

        for (sdk, terminal, valid_arguments, expected_ok) in [
            (false, "", true, false),
            (true, "", true, false),
            (false, "", false, false),
            (false, "finish", true, true),
            (true, "finish", true, true),
            (false, "done", true, true),
            (false, "finish", false, false),
            (true, "finish", false, false),
            (false, "done", false, false),
            (false, "length", true, false),
            (true, "length", true, false),
        ] {
            let server = MockServer::start().await;
            let mut body = sse_chunk(
                json!({
                    "tool_calls": [{"index": 0, "id": "call-1", "type": "function",
                        "function": {"name": "wave", "arguments": "{"}}]
                }),
                None,
            );
            if valid_arguments {
                body.push_str(&sse_chunk(
                    json!({
                        "tool_calls": [{"index": 0, "function": {"arguments": "}"}}]
                    }),
                    None,
                ));
            }
            match terminal {
                "finish" => body.push_str(&sse_chunk(json!({}), Some("tool_calls"))),
                "length" => body.push_str(&sse_chunk(json!({}), Some("length"))),
                "done" => body.push_str("data: [DONE]\n\n"),
                _ => {}
            }

            Mock::given(method("POST"))
                .and(path("/v1/chat/completions"))
                .respond_with(ResponseTemplate::new(200).set_body_raw(body, "text/event-stream"))
                .mount(&server)
                .await;
            let base = Some(format!("{}/v1", server.uri()));
            let messages = vec![user_text_message("hello")];
            let tools = vec![LlmToolDefinition {
                name: "wave".into(),
                description: "Wave hello".into(),
                parameters: Vec::new(),
            }];
            let stream = if sdk {
                let client = super::build_openai_client("test-key".into(), base);
                super::create_chat_stream_with_tools(&client, "test", messages, None, tools)
                    .await
                    .unwrap()
            } else {
                OpenAIProvider::new("test-key".into(), base, Some("test".into()))
                    .chat_stream_with_tools(messages, None, tools)
                    .await
                    .unwrap()
            };
            let events = stream.collect::<Vec<_>>().await;
            if expected_ok {
                assert!(
                    matches!(events.as_slice(), [Ok(LlmStreamEvent::ToolCall(call))] if
                    call.name == "wave" && call.id == "call-1" && call.args.is_empty()),
                    "sdk={sdk}, terminal={terminal:?}, events={events:?}"
                );
            } else {
                assert!(
                    matches!(events.as_slice(), [Err(_)]),
                    "sdk={sdk}, terminal={terminal:?}, valid={valid_arguments}, events={events:?}"
                );
            }
        }
    }

    #[tokio::test]
    async fn dropping_stream_drops_the_reader_synchronously() {
        let (finished, cancelled) = tokio::sync::oneshot::channel::<()>();
        let mut stream = driven_stream(|mut sender| async move {
            let _finished = finished;
            sender.send(1_u8).await.unwrap();
            std::future::pending::<()>().await;
        });
        assert_eq!(stream.next().await, Some(1));
        drop(stream);
        assert!(cancelled.await.is_err());
    }

    async fn assert_no_native_tools_without_declaration(empty_list: bool) {
        use super::LlmStreamEvent;
        let server = MockServer::start().await;
        let body = sse_chunk(json!({"reasoning_content": "analysis"}), None)
            + &sse_chunk(json!({"content": "answer"}), None)
            + &sse_chunk(
                json!({"tool_calls": [{
                    "index": 0, "id": "not-requested", "type": "function",
                    "function": {"name": "wave", "arguments": "{}"}
                }]}),
                Some("tool_calls"),
            );
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .respond_with(ResponseTemplate::new(200).set_body_raw(body, "text/event-stream"))
            .expect(1)
            .mount(&server)
            .await;
        let provider = OpenAIProvider::new(
            "fixture".into(),
            Some(format!("{}/v1", server.uri())),
            Some("test".into()),
        );
        let messages = vec![user_text_message("probe").into()];
        let stream = if empty_list {
            provider
                .chat_stream_with_tools_rich(messages, None, vec![])
                .await
                .unwrap()
        } else {
            provider.chat_stream_rich(messages, None).await.unwrap()
        };
        let events = stream.collect::<Vec<_>>().await;
        let requests = server.received_requests().await.unwrap();
        let request: serde_json::Value = serde_json::from_slice(&requests[0].body).unwrap();
        assert!(request.get("tools").is_none());
        assert!(
            matches!(events.as_slice(),
            [Ok(LlmStreamEvent::ReasoningContent(r)), Ok(LlmStreamEvent::Text(t))]
            if r=="analysis" && t=="answer"),
            "{events:?}"
        );
    }

    #[tokio::test]
    async fn undeclared_native_tools_are_not_emitted() {
        assert_no_native_tools_without_declaration(false).await;
    }

    #[tokio::test]
    async fn empty_native_tools_are_not_emitted() {
        assert_no_native_tools_without_declaration(true).await;
    }
}
