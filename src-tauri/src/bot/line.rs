//! LINE event delivery through the shared HTTP listener.

use super::conversation::{
    prepare_bot_media_input, reply_text_with_translation, submit_bound_bot_reply,
    truncate_for_platform, BotInput, BotRequestBinding,
};
use super::http::{
    bad_request, bot_error_response, chat_unavailable, json_response, server_error, unauthorized,
};
use super::media::{
    audio_format_from_mime_or_name, download_url_bytes, generate_bot_images, image_data_url,
    image_mime_type, transcribe_bot_audio,
};
use super::{BotChatServices, LineBotConfig};
use crate::config::resolve_api_key;
use crate::error::KokoroError;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use serde::Deserialize;
use serde_json::json;
use sha2::Sha256;
use std::time::Duration;
use warp::http::StatusCode;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Deserialize)]
struct LineWebhookPayload {
    events: Vec<LineEvent>,
}

#[derive(Debug, Deserialize)]
struct LineEvent {
    #[serde(rename = "type")]
    event_type: String,
    #[serde(rename = "replyToken")]
    reply_token: Option<String>,
    source: Option<LineSource>,
    message: Option<LineMessage>,
}

#[derive(Debug, Deserialize)]
struct LineSource {
    #[serde(rename = "userId")]
    user_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct LineMessage {
    id: Option<String>,
    #[serde(rename = "type")]
    message_type: String,
    text: Option<String>,
}

pub(super) async fn handle_line_webhook(
    config: LineBotConfig,
    signature: Option<String>,
    body: bytes::Bytes,
    services: BotChatServices,
) -> warp::reply::Response {
    let Some(secret) = resolve_api_key(&config.channel_secret, &config.channel_secret_env) else {
        return server_error("LINE channel secret is not configured");
    };
    let Some(signature) = signature else {
        return unauthorized("Missing LINE signature");
    };
    if !verify_line_signature(&secret, &body, &signature) {
        return unauthorized("Invalid LINE signature");
    }

    let Some(access_token) = resolve_api_key(
        &config.channel_access_token,
        &config.channel_access_token_env,
    ) else {
        return server_error("LINE channel access token is not configured");
    };

    let payload: LineWebhookPayload = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => return bad_request(&format!("Invalid JSON: {}", error)),
    };

    // Share one connection pool and timeout for the batch, including media downloads.
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
    {
        Ok(client) => client,
        Err(error) => return server_error(&error.to_string()),
    };

    for event in payload.events {
        if event.event_type != "message" {
            continue;
        }
        let Some(message) = event.message else {
            continue;
        };
        let user_id = event.source.and_then(|source| source.user_id);
        if !config.allowed_user_ids.is_empty() {
            let Some(ref user_id) = user_id else {
                continue;
            };
            if !config
                .allowed_user_ids
                .iter()
                .any(|allowed| allowed == user_id)
            {
                continue;
            }
        }
        let Some(reply_token) = event.reply_token else {
            continue;
        };

        let chat = match services.chat() {
            Ok(chat) => chat,
            Err(error) => return chat_unavailable(error),
        };
        let state = chat.orchestrator.as_ref();
        let binding = match BotRequestBinding::new(
            state,
            "line",
            config.character_id.as_deref(),
            user_id.as_deref(),
            message.id.as_deref(),
        )
        .await
        {
            Ok(binding) => binding,
            Err(error) => {
                tracing::error!(target:"bot::line", "{error}");
                continue;
            }
        };
        let input = if message.message_type == "text" {
            BotInput {
                text: message.text.unwrap_or_default(),
                ..Default::default()
            }
        } else if matches!(message.message_type.as_str(), "image" | "audio") {
            let prepared = prepare_bot_media_input(state, &binding, "", || async {
                let message_id = message.id.as_deref().ok_or_else(|| {
                    KokoroError::Validation("Missing LINE message identity".into())
                })?;
                let url = format!("https://api-data.line.me/v2/bot/message/{message_id}/content");
                let (data, content_type) = download_url_bytes(&client, &url, Some(&access_token))
                    .await
                    .map_err(KokoroError::Chat)?;
                if message.message_type == "image" {
                    Ok((
                        "The user sent an image:".into(),
                        vec![image_data_url(
                            &data,
                            &image_mime_type(content_type.as_deref(), None, None),
                        )],
                    ))
                } else {
                    let format =
                        audio_format_from_mime_or_name(content_type.as_deref(), None, None);
                    let text = transcribe_bot_audio(&services, "line", data, format)
                        .await
                        .map_err(KokoroError::Stt)?
                        .ok_or_else(|| KokoroError::Stt("Could not recognize speech".into()))?;
                    Ok((text, vec![]))
                }
            })
            .await;
            match prepared {
                Ok(input) => input,
                Err(error) => {
                    tracing::error!(target:"bot::line", "Failed to prepare or recover LINE media: {error}");
                    let _ =
                        send_line_reply(&client, &access_token, &reply_token, &error.to_string())
                            .await;
                    continue;
                }
            }
        } else {
            continue;
        };
        if input.text.trim().is_empty() && input.images.is_empty() {
            continue;
        }

        match submit_bound_bot_reply(&services, "line", input, binding).await {
            Ok(reply) => {
                let mut reply_text = reply_text_with_translation(&reply);
                if !reply.image_prompts.is_empty() || !reply.images.is_empty() {
                    // LINE displays a notice only. Avoid re-encoding the image as base64.
                    let generated = generate_bot_images(&services, "line", &reply).await;
                    let image_notice = if reply.images.is_empty() && generated.is_empty() {
                        "Image generation was requested, but Kokoro Engine could not create the image. Please check the Kokoro Engine client."
                    } else {
                        "Image generated in Kokoro Engine. Please open the Kokoro Engine client to view it."
                    };
                    if reply_text.trim().is_empty() {
                        reply_text = image_notice.to_string();
                    } else {
                        reply_text = format!("{}\n\n{}", reply_text, image_notice);
                    }
                }
                if let Err(error) =
                    send_line_reply(&client, &access_token, &reply_token, &reply_text).await
                {
                    tracing::error!(target: "bot::line", "failed to send LINE reply: {}", error);
                }
            }
            Err(error) => {
                tracing::error!(target: "bot::line", "failed to generate LINE reply: {}", error);
                if matches!(error, KokoroError::ChatPersistence(_)) {
                    return bot_error_response(&error);
                }
            }
        }
    }

    json_response(json!({ "ok": true }), StatusCode::OK)
}

fn verify_line_signature(secret: &str, body: &[u8], signature: &str) -> bool {
    let Ok(mut mac) = HmacSha256::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(body);
    let digest = mac.finalize().into_bytes();
    let expected = base64::engine::general_purpose::STANDARD.encode(digest);
    expected == signature.trim()
}

async fn send_line_reply(
    client: &reqwest::Client,
    access_token: &str,
    reply_token: &str,
    text: &str,
) -> Result<(), String> {
    let response = client
        .post("https://api.line.me/v2/bot/message/reply")
        .bearer_auth(access_token)
        .json(&json!({
            "replyToken": reply_token,
            "messages": [
                {
                    "type": "text",
                    "text": truncate_for_platform(text, 4900),
                }
            ]
        }))
        .send()
        .await
        .map_err(|error| format!("LINE reply delivery is uncertain: {}", error.without_url()))?;
    if !response.status().is_success() {
        return Err(format!("LINE API returned {}", response.status()));
    }
    Ok(())
}
