//! Character-bound chat admission and replay shared by the external adapters.

use super::media::BotReplyAudio;
use super::BotChatServices;
use crate::ai::context::{AIOrchestrator, DEFAULT_CHARACTER_ID};
use crate::chat::application::{ChatAudioInput, ChatPolicy, ChatRequest};
use crate::chat::persistence::{self, ExternalReplyImage};
use crate::error::KokoroError;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::Arc;

#[derive(Debug, Serialize)]
pub(super) struct BotReply {
    pub(super) character_id: String,
    pub(super) conversation_id: String,
    pub(super) request_id: String,
    #[serde(skip)]
    pub(super) speech_snapshot: Option<Arc<crate::tts::manager::TtsExecutionSnapshot>>,
    pub(super) reply: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) translation: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) images: Vec<ExternalReplyImage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) audio: Option<BotReplyAudio>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) output_warnings: Vec<String>,
    #[serde(skip)]
    pub(super) image_prompts: Vec<String>,
}

pub(super) fn reply_text_with_translation(reply: &BotReply) -> String {
    let mut text = reply.reply.clone();
    if let Some(translation) = reply
        .translation
        .as_ref()
        .filter(|value| !value.trim().is_empty())
    {
        text.push_str(&format!("\n\nTranslation: {translation}"));
    }
    for warning in &reply.output_warnings {
        if !text.is_empty() {
            text.push_str("\n\n");
        }
        text.push_str(warning);
    }
    text
}

/// Scope an external conversation identity to a character before it reaches
/// the persistence boundary. This prevents one bot identity from mixing
/// histories across characters.
pub(super) fn map_webhook_conversation_to_character(
    character_id: &str,
    conversation_key: Option<&str>,
) -> String {
    let character_id = character_id.trim();
    let conversation_key = conversation_key
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("webhook");
    format!("{character_id}:{conversation_key}")
}

fn webhook_conversation_id(character_id: &str, conversation_key: Option<&str>) -> String {
    let scoped_key = map_webhook_conversation_to_character(character_id, conversation_key);
    format!("webhook-{:x}", Sha256::digest(scoped_key.as_bytes()))
}

/// Bind the request before any attachment download or transcription.
pub(super) struct BotRequestBinding {
    character_id: String,
    allow_implicit_default: bool,
    pub(super) conversation_id: String,
    pub(super) request_id: String,
    previous_request_ids: Vec<String>,
}

impl BotRequestBinding {
    pub(super) async fn new(
        state: &AIOrchestrator,
        platform: &str,
        character_id: Option<&str>,
        conversation_key: Option<&str>,
        request_id: Option<&str>,
    ) -> Result<Self, KokoroError> {
        let _guard = state
            .enter_chat_turn()
            .map_err(|e| KokoroError::Chat(format!("Character activation is in progress: {e}")))?;
        let explicit_character = character_id.map(str::trim).filter(|id| !id.is_empty());
        let (character_id, allow_implicit_default) = match explicit_character {
            Some(id) => (id.to_owned(), false),
            None => {
                let active = state.get_character_id().await;
                if platform == "webhook" {
                    let active = active.trim();
                    if active.is_empty() || active == DEFAULT_CHARACTER_ID {
                        (DEFAULT_CHARACTER_ID.into(), true)
                    } else {
                        (active.to_owned(), false)
                    }
                } else if active.is_empty() || active == DEFAULT_CHARACTER_ID {
                    (
                        AIOrchestrator::load_active_character_id()
                            .unwrap_or_else(|| DEFAULT_CHARACTER_ID.into()),
                        false,
                    )
                } else {
                    (active, false)
                }
            }
        };
        let key = conversation_key
            .filter(|key| !key.trim().is_empty())
            .unwrap_or(platform);
        let previous_request_ids = request_id
            .map(|id| {
                vec![persistence::legacy_external_identity(
                    platform,
                    conversation_key.unwrap_or(platform),
                    id,
                )]
            })
            .unwrap_or_default();
        let request_id = request_id
            .map(|id| persistence::external_identity(platform, &[key, id]))
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        persistence::validate_external_request_owner(
            &state.db,
            &character_id,
            platform,
            &request_id,
            &previous_request_ids,
        )
        .await?;
        Ok(Self {
            conversation_id: if platform == "webhook" {
                webhook_conversation_id(&character_id, Some(key))
            } else {
                persistence::external_identity(platform, &[&character_id, key])
            },
            request_id,
            previous_request_ids,
            character_id,
            allow_implicit_default,
        })
    }
}

#[derive(Default)]
pub(super) struct BotInput {
    pub(super) text: String,
    pub(super) images: Vec<String>,
    pub(super) audio: Option<ChatAudioInput>,
    // Original caption is retained when a transport added a transcript.
    pub(super) input_text: Option<String>,
}

pub(super) async fn prepare_bot_media_input<F, Fut>(
    state: &AIOrchestrator,
    binding: &BotRequestBinding,
    input_text: &str,
    prepare: F,
) -> Result<BotInput, KokoroError>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<(String, Vec<String>), KokoroError>>,
{
    persistence::validate_user_input(input_text)?;
    let saved =
        persistence::saved_external_input(&state.db, &binding.character_id, &binding.request_id)
            .await?;
    if let Some((text, metadata)) = saved {
        let original_input = metadata
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .and_then(|value| value["external_input_text"].as_str().map(str::to_owned));
        let matches = original_input.as_ref().map_or_else(
            || {
                input_text.trim().is_empty()
                    || text == input_text
                    || text.starts_with(&format!("{input_text}\n\nVoice message transcript: "))
            },
            |original| original == input_text,
        );
        if !matches {
            return Err(KokoroError::Validation(
                "Request identity was reused with different text".into(),
            ));
        }
        return Ok(BotInput {
            text,
            images: Vec::new(),
            input_text: original_input,
            ..Default::default()
        });
    }
    let (text, images) = prepare().await?;
    Ok(BotInput {
        text,
        images,
        input_text: Some(input_text.to_owned()),
        ..Default::default()
    })
}

pub(super) async fn generate_bot_reply(
    services: &BotChatServices,
    platform: &'static str,
    input: BotInput,
    character_id: Option<&str>,
    conversation_key: Option<&str>,
    message_id: Option<&str>,
) -> Result<BotReply, KokoroError> {
    let state = services.chat()?.orchestrator.as_ref();
    let binding =
        BotRequestBinding::new(state, platform, character_id, conversation_key, message_id).await?;
    submit_bound_bot_reply(services, platform, input, binding).await
}

pub(super) async fn submit_bound_bot_reply(
    services: &BotChatServices,
    platform: &'static str,
    input: BotInput,
    binding: BotRequestBinding,
) -> Result<BotReply, KokoroError> {
    let text = if input.text.trim().is_empty() && !input.images.is_empty() {
        "The user sent an image:".to_owned()
    } else {
        input.text
    };
    if text.is_empty() && input.audio.is_none() {
        return Err(KokoroError::Validation("Message text is empty".into()));
    }
    let response = services
        .chat()?
        .service
        .submit(
            ChatRequest {
                message: text,
                character_id: Some(binding.character_id.clone()),
                allow_implicit_webhook_default: binding.allow_implicit_default,
                conversation_id: Some(binding.conversation_id),
                client_request_id: Some(binding.request_id.clone()),
                previous_request_ids: binding.previous_request_ids,
                external_input_text: input.input_text,
                images: Some(input.images),
                audio: input.audio,
                ..Default::default()
            },
            ChatPolicy::External {
                create_conversation: true,
                image_output: platform != "qq",
                source: platform,
            },
        )
        .await?;
    if response.status.as_deref() == Some("cancelled") {
        return Err(KokoroError::Chat("Chat turn cancelled".into()));
    }
    let images = response.external_media.images;
    Ok(BotReply {
        character_id: binding.character_id,
        conversation_id: response.conversation_id,
        request_id: binding.request_id,
        speech_snapshot: response.speech_snapshot,
        reply: response.text,
        translation: response.translation,
        images,
        audio: None,
        image_prompts: response.external_media.image_prompts,
        output_warnings: response.output_warnings,
    })
}

pub(crate) async fn generate_bot_text_reply(
    services: &BotChatServices,
    platform: &'static str,
    text: &str,
    character_id: Option<&str>,
    conversation_key: &str,
    message_id: &str,
) -> Result<String, String> {
    let reply = generate_bot_reply(
        services,
        platform,
        BotInput {
            text: text.into(),
            ..Default::default()
        },
        character_id,
        Some(conversation_key),
        Some(message_id),
    )
    .await
    .map_err(|error| error.to_string())?;
    Ok(reply_text_with_translation(&reply))
}

pub(super) fn truncate_for_platform(text: &str, max_chars: usize) -> String {
    match text.char_indices().nth(max_chars) {
        Some((end, _)) => format!("{}...", &text[..end]),
        None => text.to_string(),
    }
}
