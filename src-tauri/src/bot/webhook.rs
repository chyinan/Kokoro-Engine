//! Generic webhook payload normalization and response serialization.

use super::conversation::{generate_bot_reply, BotInput};
use super::http::{bad_request, bot_error_response, chat_unavailable, json_response, unauthorized};
use super::media::{
    attach_generated_images_to_reply, attach_voice_reply_to_webhook, decode_base64_payload,
};
use super::{BotChatServices, WebhookBotConfig, MAX_GENERIC_WEBHOOK_BODY_BYTES};
use crate::chat::application::ChatAudioInput;
use crate::config::resolve_api_key;
use base64::Engine as _;
use serde::Deserialize;
use serde_json::json;
use warp::http::StatusCode;

#[derive(Debug, Deserialize)]
struct GenericWebhookMessage {
    request_id: Option<String>,
    text: Option<String>,
    message: Option<String>,
    image: Option<String>,
    images: Option<Vec<String>>,
    image_base64: Option<String>,
    image_mime_type: Option<String>,
    audio_base64: Option<String>,
    audio_format: Option<String>,
    character_id: Option<String>,
    conversation_id: Option<String>,
    conversation_type: Option<String>,
    user_id: Option<String>,
    source: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct ParsedGenericWebhookPayload {
    pub(super) request_id: Option<String>,
    pub(super) text: String,
    pub(super) images: Vec<String>,
    pub(super) audio: Option<Vec<u8>>,
    pub(super) audio_format: Option<String>,
    pub(super) character_id: Option<String>,
    pub(super) conversation_key: Option<String>,
}

/// Validate the optional bearer token at the HTTP boundary. The auth scheme
/// is case-insensitive per RFC 7235, while the token itself remains exact.
pub(super) fn verify_webhook_bearer(
    authorization: Option<&str>,
    expected_token: Option<&str>,
) -> Result<(), String> {
    let Some(expected_token) = expected_token.filter(|token| !token.trim().is_empty()) else {
        return Err("Webhook bearer token is not configured".to_string());
    };
    let Some(authorization) = authorization else {
        return Err("Missing Authorization header".to_string());
    };
    let Some((scheme, token)) = authorization.trim().split_once(char::is_whitespace) else {
        return Err("Invalid bearer token".to_string());
    };
    if !scheme.eq_ignore_ascii_case("Bearer") || token.trim() != expected_token {
        return Err("Invalid bearer token".to_string());
    }
    Ok(())
}

/// Build a stable external conversation key that is safe to scope to one
/// character. Private chats use the user identity; group chats use the group
/// identity so all members share one character-owned conversation.
pub(super) fn webhook_conversation_key(
    conversation_type: Option<&str>,
    conversation_id: Option<&str>,
    user_id: Option<&str>,
    source: Option<&str>,
) -> Option<String> {
    let conversation_type = conversation_type
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("private")
        .to_ascii_lowercase();
    fn first_non_empty<'a>(values: &[Option<&'a str>]) -> Option<&'a str> {
        values
            .iter()
            .copied()
            .flatten()
            .map(str::trim)
            .find(|value| !value.is_empty())
    }
    let prefix = if matches!(conversation_type.as_str(), "group" | "channel") {
        "group"
    } else {
        "private"
    };
    let identity = first_non_empty(&[conversation_id, user_id]);
    let source = first_non_empty(&[source]).unwrap_or("unknown");
    identity.map(|value| format!("{prefix}:{source}:{value}"))
}

pub(super) fn normalize_image_reference(value: &str, fallback_mime: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("data:image/")
        || trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
    {
        Some(trimmed.to_string())
    } else {
        Some(format!("data:{};base64,{}", fallback_mime, trimmed))
    }
}

fn validate_image_reference(value: &str) -> Result<(), String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err("Invalid image base64: empty payload".to_string());
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return Ok(());
    }
    let payload = if let Some((header, data)) = trimmed.split_once(',') {
        if !header.starts_with("data:image/") || !header.contains(";base64") {
            return Err("Invalid image base64: unsupported data URL".to_string());
        }
        data
    } else {
        trimmed
    };
    base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|error| format!("Invalid image base64: {error}"))?;
    Ok(())
}

pub(super) fn validate_generic_webhook_body(body: &[u8]) -> Result<(), String> {
    if body.len() > MAX_GENERIC_WEBHOOK_BODY_BYTES {
        return Err(format!(
            "Webhook body exceeds the {} byte limit",
            MAX_GENERIC_WEBHOOK_BODY_BYTES
        ));
    }
    Ok(())
}

pub(super) fn parse_generic_webhook_payload(
    body: &[u8],
) -> Result<ParsedGenericWebhookPayload, String> {
    let request: GenericWebhookMessage =
        serde_json::from_slice(body).map_err(|error| format!("Invalid JSON: {error}"))?;
    let text = request
        .text
        .or(request.message)
        .unwrap_or_default()
        .trim()
        .to_string();
    let image_mime_type = request.image_mime_type.as_deref().unwrap_or("image/jpeg");
    let mut images = Vec::new();
    // Preserve the field order for senders that use multiple image encodings.
    for image in request
        .image
        .iter()
        .chain(request.images.iter().flatten())
        .chain(&request.image_base64)
    {
        validate_image_reference(image)?;
        if let Some(normalized) = normalize_image_reference(image, image_mime_type) {
            images.push(normalized);
        }
    }

    let audio = request
        .audio_base64
        .as_deref()
        .map(decode_base64_payload)
        .transpose()?;
    let audio_format = audio.as_ref().map(|_| {
        request
            .audio_format
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| "ogg".to_owned())
    });
    let text = if text.is_empty() && !images.is_empty() {
        "The user sent an image:".to_string()
    } else {
        text
    };
    if text.is_empty() && audio.is_none() && images.is_empty() {
        return Err("Missing text or media".to_string());
    }

    let request_id = request.request_id.filter(|id| !id.trim().is_empty());
    if request_id.as_ref().is_some_and(|id| id.len() > 256) {
        return Err("request_id must be at most 256 bytes".into());
    }
    Ok(ParsedGenericWebhookPayload {
        request_id,
        text,
        images,
        audio,
        audio_format,
        character_id: request
            .character_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
        conversation_key: webhook_conversation_key(
            request.conversation_type.as_deref(),
            request.conversation_id.as_deref(),
            request.user_id.as_deref(),
            request.source.as_deref(),
        ),
    })
}

pub(crate) async fn handle_generic_webhook(
    config: WebhookBotConfig,
    authorization: Option<String>,
    body: bytes::Bytes,
    services: &BotChatServices,
) -> warp::reply::Response {
    if let Err(error) = validate_generic_webhook_body(&body) {
        return bad_request(&error);
    }
    if let Err(error) = verify_webhook_bearer(
        authorization.as_deref(),
        resolve_api_key(&config.bearer_token, &config.bearer_token_env).as_deref(),
    ) {
        return unauthorized(&error);
    }

    let parsed = match parse_generic_webhook_payload(&body) {
        Ok(value) => value,
        Err(error) => return bad_request(&error),
    };
    if let Err(error) = services.chat() {
        return chat_unavailable(error);
    }
    let character_id = parsed
        .character_id
        .as_deref()
        .or(config.character_id.as_deref());

    match generate_bot_reply(
        services,
        "webhook",
        BotInput {
            text: parsed.text,
            images: parsed.images,
            audio: parsed.audio.map(|data| ChatAudioInput {
                data,
                format: parsed.audio_format.unwrap_or_else(|| "ogg".to_owned()),
            }),
            ..Default::default()
        },
        character_id,
        parsed.conversation_key.as_deref(),
        parsed.request_id.as_deref(),
    )
    .await
    {
        Ok(mut reply) => {
            attach_generated_images_to_reply(services, "webhook", &mut reply).await;
            if config.send_voice_reply {
                attach_voice_reply_to_webhook(&mut reply).await;
            }
            json_response(json!(reply), StatusCode::OK)
        }
        Err(error) => bot_error_response(&error),
    }
}
