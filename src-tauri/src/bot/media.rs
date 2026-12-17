//! Transport media detection, bounded downloads, transcription, and generated replies.

use super::conversation::BotReply;
use super::{BotChatServices, BotEvent};
use crate::chat::persistence::ExternalReplyImage as BotReplyImage;
use crate::stt::AudioSource;
use base64::Engine as _;
use futures::StreamExt;
use reqwest::header::CONTENT_TYPE;
use serde::Serialize;
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
pub(super) struct BotReplyAudio {
    mime_type: String,
    file_name: String,
    data_base64: String,
}

#[derive(Debug, Clone)]
pub(super) struct GeneratedBotImage {
    prompt: String,
    pub(super) mime_type: String,
    pub(super) file_name: String,
    pub(super) data: Vec<u8>,
}

fn file_extension(name: &str) -> Option<&str> {
    name.rsplit_once('.').map(|(_, extension)| extension)
}

fn image_type(extension: &str) -> Option<&'static str> {
    match extension.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

fn audio_container(subtype: &str) -> Option<&'static str> {
    match subtype.to_ascii_lowercase().as_str() {
        "ogg" | "opus" | "x-ogg" | "ogg-opus" => Some("ogg"),
        "mpeg" | "mp3" | "x-mp3" | "x-mpeg" => Some("mp3"),
        "wav" | "wave" | "x-wav" | "vnd.wave" => Some("wav"),
        "webm" | "x-webm" => Some("webm"),
        "mp4" | "m4a" | "x-m4a" => Some("m4a"),
        _ => None,
    }
}

fn clean_mime_type(mime_type: &str) -> &str {
    mime_type.split(';').next().unwrap_or(mime_type).trim()
}

fn media_type<'a>(mime_type: Option<&'a str>, kind: &str) -> Option<&'a str> {
    mime_type.map(clean_mime_type).filter(|mime| {
        mime.split_once('/')
            .is_some_and(|(prefix, _)| prefix.eq_ignore_ascii_case(kind))
    })
}

pub(super) fn is_image_media(mime_type: Option<&str>, name: Option<&str>) -> bool {
    media_type(mime_type, "image").is_some()
        || name.and_then(file_extension).and_then(image_type).is_some()
}

pub(super) fn is_audio_media(mime_type: Option<&str>, name: Option<&str>) -> bool {
    media_type(mime_type, "audio").is_some()
        || name
            .and_then(file_extension)
            .and_then(audio_container)
            .is_some()
}

pub(super) fn image_mime_type(
    download: Option<&str>,
    declared: Option<&str>,
    name: Option<&str>,
) -> String {
    media_type(download, "image")
        .or_else(|| media_type(declared, "image"))
        .or_else(|| name.and_then(file_extension).and_then(image_type))
        .unwrap_or("image/jpeg")
        .to_ascii_lowercase()
}

fn audio_format_from_mime(mime: &str) -> Option<&'static str> {
    // Preserve the container. For instance WebM can carry the Opus codec.
    let mime = clean_mime_type(mime);
    let subtype = mime.split_once('/').map_or(mime, |(_, subtype)| subtype);
    audio_container(subtype)
}

pub(super) fn audio_format_from_mime_or_name(
    mime_type: Option<&str>,
    declared: Option<&str>,
    name: Option<&str>,
) -> String {
    mime_type
        .and_then(audio_format_from_mime)
        .or_else(|| declared.and_then(audio_format_from_mime))
        .or_else(|| name.and_then(file_extension).and_then(audio_container))
        .unwrap_or("ogg")
        .to_owned()
}

pub(super) fn image_data_url(data: &[u8], mime_type: &str) -> String {
    format!(
        "data:{};base64,{}",
        clean_mime_type(mime_type),
        base64::engine::general_purpose::STANDARD.encode(data)
    )
}

pub(super) fn decode_base64_payload(value: &str) -> Result<Vec<u8>, String> {
    let trimmed = value.trim();
    let payload = if let Some((_, data)) = trimmed.split_once(',') {
        data
    } else {
        trimmed
    };
    base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|error| format!("Invalid base64 payload: {}", error))
}

pub(super) fn bot_reply_image_bytes(image: &BotReplyImage) -> Result<Vec<u8>, String> {
    decode_base64_payload(&image.data_base64)
}

pub(super) fn text_with_transcription(text: String, transcription: Option<String>) -> String {
    match transcription.filter(|value| !value.trim().is_empty()) {
        Some(transcription) if text.trim().is_empty() => transcription,
        Some(transcription) => format!("{}\n\nVoice message transcript: {}", text, transcription),
        None => text,
    }
}

pub(super) async fn transcribe_bot_audio(
    services: &BotChatServices,
    platform: &str,
    data: Vec<u8>,
    format: String,
) -> Result<Option<String>, String> {
    let Some(stt_service) = services.stt.as_ref() else {
        return Err("STT service not available".to_string());
    };
    let audio_source = AudioSource::Encoded { data, format };
    match stt_service.transcribe(&audio_source, None).await {
        Ok(result) => {
            let text = result.text.trim().to_string();
            if text.is_empty() {
                Ok(None)
            } else {
                Ok(Some(text))
            }
        }
        Err(error) => {
            tracing::error!(target: "bot::stt", "[{}] STT error: {}", platform, error);
            Err(format!("Failed to transcribe audio: {}", error))
        }
    }
}

pub(super) async fn synthesize_bot_audio(
    text: &str,
    speech: Option<&crate::tts::manager::TtsExecutionSnapshot>,
) -> Result<Option<Vec<u8>>, String> {
    let Some(speech) = speech else {
        return Ok(None);
    };
    speech
        .synthesize(text)
        .await
        .map(|audio| (!audio.is_empty()).then_some(audio))
}

pub(super) async fn generate_bot_images(
    services: &BotChatServices,
    platform: &str,
    reply: &BotReply,
) -> Vec<GeneratedBotImage> {
    let prompts = &reply.image_prompts;
    if prompts.is_empty() {
        return Vec::new();
    }
    let Some(imagegen) = services.imagegen.as_ref() else {
        tracing::warn!(
            target: "bot::imagegen",
            "[{}] image generation requested but ImageGenService is not available",
            platform
        );
        return Vec::new();
    };

    let mut images = Vec::new();
    for prompt in prompts {
        match imagegen.generate(prompt.clone(), None, None, None).await {
            Ok(result) => match tokio::fs::read(&result.image_url).await {
                Ok(data) => {
                    if crate::moderation::check_image(&data).await.is_err() {
                        continue;
                    }
                    let file_name = Path::new(&result.image_url)
                        .file_name()
                        .and_then(|name| name.to_str())
                        .unwrap_or("image.png")
                        .to_string();
                    let _ = services.events.emit(BotEvent::ImageGenerated {
                        result,
                        character_id: reply.character_id.clone(),
                        conversation_id: reply.conversation_id.clone(),
                        client_request_id: reply.request_id.clone(),
                    });
                    images.push(GeneratedBotImage {
                        prompt: prompt.clone(),
                        mime_type: image_mime_type(None, None, Some(&file_name)),
                        file_name,
                        data,
                    });
                }
                Err(error) => {
                    tracing::error!(
                        target: "bot::imagegen",
                        "[{}] failed to read generated image: {}",
                        platform,
                        error
                    );
                }
            },
            Err(error) => {
                tracing::error!(
                    target: "bot::imagegen",
                    "[{}] image generation failed: {}",
                    platform,
                    error
                );
            }
        }
    }
    images
}

fn bot_reply_image_from_generated(image: GeneratedBotImage) -> BotReplyImage {
    BotReplyImage {
        prompt: image.prompt,
        mime_type: image.mime_type,
        file_name: image.file_name,
        data_base64: base64::engine::general_purpose::STANDARD.encode(image.data),
    }
}

pub(super) async fn attach_generated_images_to_reply(
    services: &BotChatServices,
    platform: &str,
    reply: &mut BotReply,
) {
    let images = generate_bot_images(services, platform, reply).await;
    reply
        .images
        .extend(images.into_iter().map(bot_reply_image_from_generated));
}

pub(super) async fn attach_voice_reply_to_webhook(reply: &mut BotReply) {
    if reply.reply.is_empty() {
        return;
    }
    match synthesize_bot_audio(&reply.reply, reply.speech_snapshot.as_deref()).await {
        Ok(Some(data)) => {
            let (mime_type, extension) = audio_metadata(&data);
            reply.audio = Some(BotReplyAudio {
                mime_type: mime_type.to_string(),
                file_name: format!("reply.{extension}"),
                data_base64: base64::engine::general_purpose::STANDARD.encode(data),
            });
        }
        Ok(None) => reply.output_warnings.push("TTS returned no audio.".into()),
        Err(error) => {
            tracing::error!(target: "bot::webhook", "failed to synthesize voice reply: {}", error);
            reply
                .output_warnings
                .push("Kokoro Engine could not synthesize the voice reply.".into());
        }
    }
}

pub(crate) fn audio_metadata(bytes: &[u8]) -> (&'static str, &'static str) {
    if bytes.starts_with(b"OggS") {
        return ("audio/ogg", "ogg");
    }
    if bytes.starts_with(b"RIFF") && bytes.len() >= 12 && &bytes[8..12] == b"WAVE" {
        return ("audio/wav", "wav");
    }
    if bytes.starts_with(b"ID3")
        || (bytes.len() >= 2 && bytes[0] == 0xff && bytes[1] & 0xe0 == 0xe0)
    {
        return ("audio/mpeg", "mp3");
    }
    ("application/octet-stream", "bin")
}

pub(super) async fn download_url_bytes(
    client: &reqwest::Client,
    url: &str,
    bearer_token: Option<&str>,
) -> Result<(Vec<u8>, Option<String>), String> {
    let mut request = client.get(url);
    if let Some(token) = bearer_token {
        request = request.bearer_auth(token);
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("download returned {}", response.status()));
    }
    const MAX_BOT_MEDIA_BYTES: u64 = 32 * 1024 * 1024;
    if response
        .content_length()
        .is_some_and(|size| size > MAX_BOT_MEDIA_BYTES)
    {
        return Err("downloaded media exceeds the size limit".to_string());
    }
    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let mut stream = response.bytes_stream();
    let mut data = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| error.to_string())?;
        let next_size = data
            .len()
            .checked_add(chunk.len())
            .ok_or_else(|| "downloaded media size overflow".to_string())?;
        if next_size as u64 > MAX_BOT_MEDIA_BYTES {
            return Err("downloaded media exceeds the size limit".to_string());
        }
        data.extend_from_slice(&chunk);
    }
    Ok((data, content_type))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generic_download_metadata_falls_back_to_the_recording_name() {
        assert_eq!(
            audio_format_from_mime_or_name(
                Some("application/octet-stream"),
                None,
                Some("recording.WAV")
            ),
            "wav"
        );
        assert_eq!(
            audio_format_from_mime_or_name(None, None, Some("sample.mp3")),
            "mp3"
        );
        assert_eq!(audio_format_from_mime_or_name(None, None, None), "ogg");
    }

    #[test]
    fn audio_container_takes_precedence_over_codec_and_file_name() {
        assert_eq!(
            audio_format_from_mime_or_name(
                Some("audio/webm; codecs=opus"),
                None,
                Some("recording.ogg")
            ),
            "webm"
        );
        assert_eq!(
            audio_format_from_mime_or_name(Some("audio/mpeg"), None, Some("recording.wav")),
            "mp3"
        );
    }

    #[test]
    fn generic_download_preserves_the_original_attachment_metadata() {
        let generic = Some("application/octet-stream");
        assert_eq!(
            audio_format_from_mime_or_name(generic, Some("audio/mp4"), None),
            "m4a"
        );
        assert_eq!(
            image_mime_type(generic, Some("image/webp"), None),
            "image/webp"
        );
        assert_eq!(
            image_mime_type(generic, None, Some("PHOTO.PNG")),
            "image/png"
        );
        assert!(is_image_media(Some("Image/JPEG; quality=80"), None));
        assert!(is_audio_media(None, Some("voice.MP3")));
    }
}
