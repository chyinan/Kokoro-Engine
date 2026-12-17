//! Discord gateway, message conversion and reply delivery.

use super::conversation::{
    prepare_bot_media_input, reply_text_with_translation, submit_bound_bot_reply,
    truncate_for_platform, BotInput, BotRequestBinding,
};
use super::lifecycle::BotIngress;
use super::media::{
    audio_format_from_mime_or_name, audio_metadata, bot_reply_image_bytes, download_url_bytes,
    generate_bot_images, image_data_url, image_mime_type, is_audio_media, is_image_media,
    synthesize_bot_audio, text_with_transcription, transcribe_bot_audio,
};
use super::{BotChatServices, BotConfig, DiscordBotConfig};
use crate::error::KokoroError;
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;
use tokio_tungstenite::tungstenite::Message as WsMessage;

pub(super) async fn run_discord_gateway(
    token: String,
    config: Arc<RwLock<BotConfig>>,
    services: BotChatServices,
    ingress: BotIngress,
) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|error| format!("Could not create Discord HTTP client: {error}"))?;
    let stop = ingress.token();
    loop {
        let enabled = config.read().await.discord.enabled;
        if !enabled {
            break;
        }

        match run_discord_session(&client, &token, config.clone(), services.clone(), &ingress).await
        {
            DiscordSessionExit::Shutdown => break,
            DiscordSessionExit::Reconnect => {
                tokio::select! {
                    _ = stop.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                }
            }
        }
    }
    tracing::info!(target: "bot::discord", "Discord bot stopped");
    Ok(())
}

enum DiscordSessionExit {
    Shutdown,
    Reconnect,
}

async fn run_discord_session(
    client: &reqwest::Client,
    token: &str,
    config: Arc<RwLock<BotConfig>>,
    services: BotChatServices,
    ingress: &BotIngress,
) -> DiscordSessionExit {
    let stop = ingress.token();
    let gateway_url = match tokio::select! {
        _ = stop.cancelled() => return DiscordSessionExit::Shutdown,
        gateway = fetch_discord_gateway(client, token) => gateway,
    } {
        Ok(url) => url,
        Err(error) => {
            tracing::error!(target: "bot::discord", "failed to fetch gateway URL: {}", error);
            return DiscordSessionExit::Reconnect;
        }
    };

    let ws_url = format!("{}?v=10&encoding=json", gateway_url);
    let (socket, _) = match tokio::select! {
        _ = stop.cancelled() => return DiscordSessionExit::Shutdown,
        connected = tokio_tungstenite::connect_async(&ws_url) => connected,
    } {
        Ok(value) => value,
        Err(error) => {
            tracing::error!(target: "bot::discord", "failed to connect gateway: {}", error);
            return DiscordSessionExit::Reconnect;
        }
    };
    let (mut write, mut read) = socket.split();
    let mut sequence: Option<i64> = None;

    let heartbeat_interval_ms = loop {
        tokio::select! {
            biased;
            _ = stop.cancelled() => return DiscordSessionExit::Shutdown,
            message = read.next() => {
                let Some(Ok(WsMessage::Text(text))) = message else {
                    return DiscordSessionExit::Reconnect;
                };
                let Ok(payload) = serde_json::from_str::<Value>(text.as_str()) else {
                    continue;
                };
                if payload.get("op").and_then(Value::as_i64) == Some(10) {
                    break payload
                        .get("d")
                        .and_then(|d| d.get("heartbeat_interval"))
                        .and_then(Value::as_u64)
                        .unwrap_or(45_000);
                }
            }
        }
    };

    let identify = json!({
        "op": 2,
        "d": {
            "token": token,
            "intents": 37377,
            "properties": {
                "os": "windows",
                "browser": "kokoro-engine",
                "device": "kokoro-engine"
            }
        }
    });
    let sent = tokio::select! {
        _ = stop.cancelled() => return DiscordSessionExit::Shutdown,
        sent = write.send(WsMessage::Text(identify.to_string().into())) => sent,
    };
    if sent.is_err() {
        return DiscordSessionExit::Reconnect;
    }

    let mut heartbeat = tokio::time::interval(Duration::from_millis(heartbeat_interval_ms.max(1)));
    loop {
        tokio::select! {
            biased;
            _ = stop.cancelled() => {
                let _ = tokio::time::timeout(Duration::from_secs(2), write.close()).await;
                return DiscordSessionExit::Shutdown;
            }
            _ = heartbeat.tick() => {
                let heartbeat_payload = json!({ "op": 1, "d": sequence });
                let sent = tokio::select! {
                    _ = stop.cancelled() => return DiscordSessionExit::Shutdown,
                    sent = write.send(WsMessage::Text(heartbeat_payload.to_string().into())) => sent,
                };
                if sent.is_err() {
                    return DiscordSessionExit::Reconnect;
                }
            }
            message = read.next() => {
                let Some(message) = message else {
                    return DiscordSessionExit::Reconnect;
                };
                let Ok(message) = message else {
                    return DiscordSessionExit::Reconnect;
                };
                let WsMessage::Text(text) = message else {
                    continue;
                };
                let Ok(payload) = serde_json::from_str::<Value>(text.as_str()) else {
                    continue;
                };
                if let Some(seq) = payload.get("s").and_then(Value::as_i64) {
                    sequence = Some(seq);
                }
                if payload.get("op").and_then(Value::as_i64) == Some(7) {
                    return DiscordSessionExit::Reconnect;
                }
                if payload.get("op").and_then(Value::as_i64) == Some(0)
                    && payload.get("t").and_then(Value::as_str) == Some("MESSAGE_CREATE")
                {
                    let Some(_lease) = ingress.admit("Discord message") else {
                        continue;
                    };
                    handle_discord_message(client, token, &config, &services, &payload["d"]).await;
                }
            }
        }
    }
}

async fn fetch_discord_gateway(client: &reqwest::Client, token: &str) -> Result<String, String> {
    let response = client
        .get("https://discord.com/api/v10/gateway/bot")
        .header("Authorization", format!("Bot {}", token))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "Discord gateway endpoint returned {}",
            response.status()
        ));
    }
    let json: Value = response.json().await.map_err(|e| e.to_string())?;
    json.get("url")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or("Discord gateway response did not include url".to_string())
}

async fn handle_discord_message(
    client: &reqwest::Client,
    token: &str,
    config: &RwLock<BotConfig>,
    services: &BotChatServices,
    message: &Value,
) {
    if message
        .get("author")
        .and_then(|author| author.get("bot"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return;
    }

    let channel_id = message
        .get("channel_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if channel_id.is_empty() {
        return;
    }

    let content = message
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    let cfg = config.read().await.discord.clone();
    let is_direct_message = message.get("guild_id").and_then(Value::as_str).is_none();
    if !discord_message_allowed_by_scope(&cfg, &channel_id, is_direct_message) {
        return;
    }

    let author_id = message
        .get("author")
        .and_then(|author| author.get("id"))
        .and_then(Value::as_str);
    let conversation_key = author_id
        .map(|author| format!("{}:{}", channel_id, author))
        .unwrap_or_else(|| channel_id.clone());

    let chat = match services.chat() {
        Ok(chat) => chat,
        Err(error) => {
            tracing::warn!(target: "bot::discord", "{error}");
            return;
        }
    };
    let state = chat.orchestrator.as_ref();
    let binding = match BotRequestBinding::new(
        state,
        "discord",
        cfg.character_id.as_deref(),
        Some(&conversation_key),
        message.get("id").and_then(Value::as_str),
    )
    .await
    {
        Ok(binding) => binding,
        Err(error) => {
            tracing::error!(target:"bot::discord", "{error}");
            return;
        }
    };
    let attachments = message.get("attachments").and_then(Value::as_array);
    let has_media = attachments.is_some_and(|items| {
        items.iter().any(|attachment| {
            let mime = attachment.get("content_type").and_then(Value::as_str);
            let name = attachment.get("filename").and_then(Value::as_str);
            is_image_media(mime, name) || is_audio_media(mime, name)
        })
    });
    let input = if has_media {
        match prepare_bot_media_input(state, &binding, &content, || async {
            let mut images = Vec::new();
            let mut text = content.clone();
            for attachment in attachments.into_iter().flatten() {
                let filename = attachment.get("filename").and_then(Value::as_str);
                let content_type = attachment.get("content_type").and_then(Value::as_str);
                if !is_image_media(content_type, filename)
                    && !is_audio_media(content_type, filename)
                {
                    continue;
                }
                let url = attachment
                    .get("url")
                    .and_then(Value::as_str)
                    .filter(|url| !url.is_empty())
                    .ok_or_else(|| {
                        KokoroError::Validation("Missing Discord attachment URL".into())
                    })?;
                let (data, downloaded_type) = download_url_bytes(client, url, None)
                    .await
                    .map_err(KokoroError::Chat)?;
                if is_image_media(content_type, filename) {
                    let mime = image_mime_type(downloaded_type.as_deref(), content_type, filename);
                    images.push(image_data_url(&data, &mime));
                } else {
                    let format = audio_format_from_mime_or_name(
                        downloaded_type.as_deref(),
                        content_type,
                        filename,
                    );
                    let transcript = transcribe_bot_audio(services, "discord", data, format)
                        .await
                        .map_err(KokoroError::Stt)?
                        .ok_or_else(|| KokoroError::Stt("Could not recognize speech".into()))?;
                    text = text_with_transcription(text, Some(transcript));
                }
            }
            if text.trim().is_empty() && !images.is_empty() {
                text = "The user sent an image:".into();
            }
            Ok((text, images))
        })
        .await
        {
            Ok(input) => input,
            Err(error) => {
                tracing::error!(target:"bot::discord", "Failed to prepare or recover Discord media: {error}");
                return;
            }
        }
    } else {
        BotInput {
            text: content,
            ..Default::default()
        }
    };
    if input.text.trim().is_empty() && input.images.is_empty() {
        return;
    }

    match submit_bound_bot_reply(services, "discord", input, binding).await {
        Ok(reply) => {
            let reply_text = reply_text_with_translation(&reply);
            if !reply_text.trim().is_empty() {
                if let Err(error) =
                    send_discord_message(client, token, &channel_id, &reply_text).await
                {
                    tracing::error!(target: "bot::discord", "failed to send Discord message: {}", error);
                }
            }
            for image in &reply.images {
                match bot_reply_image_bytes(image) {
                    Ok(data) => {
                        if let Err(error) = send_discord_file_message(
                            client,
                            token,
                            &channel_id,
                            "",
                            &image.file_name,
                            &image.mime_type,
                            data,
                        )
                        .await
                        {
                            tracing::error!(target: "bot::discord", "failed to send Discord tool image: {}", error);
                        }
                    }
                    Err(error) => {
                        tracing::error!(target: "bot::discord", "failed to decode Discord tool image: {}", error);
                    }
                }
            }
            let generated_images = generate_bot_images(services, "discord", &reply).await;
            for image in generated_images {
                if let Err(error) = send_discord_file_message(
                    client,
                    token,
                    &channel_id,
                    "",
                    &image.file_name,
                    &image.mime_type,
                    image.data,
                )
                .await
                {
                    tracing::error!(target: "bot::discord", "failed to send Discord image: {}", error);
                }
            }
            if cfg.send_voice_reply {
                match synthesize_bot_audio(&reply.reply, reply.speech_snapshot.as_deref()).await {
                    Ok(Some(audio)) => {
                        let (mime, extension) = audio_metadata(&audio);
                        if let Err(error) = send_discord_file_message(
                            client,
                            token,
                            &channel_id,
                            "",
                            &format!("reply.{extension}"),
                            mime,
                            audio,
                        )
                        .await
                        {
                            tracing::error!(target: "bot::discord", "failed to send Discord voice reply: {}", error);
                        }
                    }
                    Ok(None) => {}
                    Err(error) => {
                        tracing::error!(target: "bot::discord", "failed to synthesize Discord voice reply: {}", error);
                    }
                }
            }
        }
        Err(error) => {
            tracing::error!(target: "bot::discord", "failed to generate Discord reply: {}", error);
        }
    }
}

pub(super) fn discord_message_allowed_by_scope(
    cfg: &DiscordBotConfig,
    channel_id: &str,
    is_direct_message: bool,
) -> bool {
    if is_direct_message {
        return cfg.allow_direct_messages;
    }
    !cfg.allowed_channel_ids.is_empty() && cfg.allowed_channel_ids.iter().any(|id| id == channel_id)
}

async fn send_discord_message(
    client: &reqwest::Client,
    token: &str,
    channel_id: &str,
    text: &str,
) -> Result<(), String> {
    let response = client
        .post(format!(
            "https://discord.com/api/v10/channels/{}/messages",
            channel_id
        ))
        .header("Authorization", format!("Bot {}", token))
        .json(&json!({ "content": truncate_for_platform(text, 1900) }))
        .send()
        .await
        .map_err(|error| {
            format!(
                "Discord reply delivery is uncertain: {}",
                error.without_url()
            )
        })?;
    if !response.status().is_success() {
        return Err(format!("Discord API returned {}", response.status()));
    }
    Ok(())
}

async fn send_discord_file_message(
    client: &reqwest::Client,
    token: &str,
    channel_id: &str,
    text: &str,
    file_name: &str,
    mime_type: &str,
    data: Vec<u8>,
) -> Result<(), String> {
    let part = reqwest::multipart::Part::bytes(data)
        .file_name(file_name.to_string())
        .mime_str(mime_type)
        .map_err(|error| error.to_string())?;
    let payload = json!({
        "content": truncate_for_platform(text, 1900),
    });
    let form = reqwest::multipart::Form::new()
        .text("payload_json", payload.to_string())
        .part("files[0]", part);
    let response = client
        .post(format!(
            "https://discord.com/api/v10/channels/{}/messages",
            channel_id
        ))
        .header("Authorization", format!("Bot {}", token))
        .multipart(form)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("Discord API returned {}", response.status()));
    }
    Ok(())
}
