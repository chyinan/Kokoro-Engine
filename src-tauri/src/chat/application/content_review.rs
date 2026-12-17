//! Review transport media before admission and model output before publication.
use super::{BeforeLlmRequestPayload, ChatDependencies, ChatPolicy, ChatRequest, Message};
use crate::chat::{persistence::PersistedExternalReply, tags::ToolCall};
use crate::distribution::RESTRICT_EXPLICIT_CONTENT;
use crate::error::{KokoroError, KokoroResult};
use crate::moderation::{self, check_image, check_text};
use base64::{engine::general_purpose::STANDARD, Engine};

const MAX_IMAGE_BYTES: usize = 32 * 1024 * 1024;

fn unavailable() -> KokoroError {
    KokoroError::ContentBlocked(moderation::IMAGE_UNAVAILABLE.into())
}

async fn check_base64(encoded: &str) -> KokoroResult<()> {
    if encoded.len() > MAX_IMAGE_BYTES.div_ceil(3) * 4 {
        return Err(unavailable());
    }
    let image = STANDARD.decode(encoded).map_err(|_| unavailable())?;
    check_image(&image).await
}

async fn check_data_url(url: &str) -> KokoroResult<()> {
    let (format, encoded) = url.split_once(',').ok_or_else(unavailable)?;
    if !format.starts_with("data:image/") || !format.ends_with(";base64") {
        return Err(unavailable());
    }
    check_base64(encoded).await
}

/// Keep the original references as the journal identity. Where a local file
/// needs conversion, send exactly the bytes that passed review to the provider.
pub(super) async fn review_input(
    request: &ChatRequest,
    policy: ChatPolicy,
    dependencies: &ChatDependencies,
) -> KokoroResult<Option<Vec<String>>> {
    if !RESTRICT_EXPLICIT_CONTENT {
        return Ok(None);
    }
    moderation::review_text(&request.message).await?;
    if let Some(original) = &request.external_input_text {
        moderation::review_text(original).await?;
    }
    if let Some(camera) = request
        .camera_frame
        .as_deref()
        .filter(|_| policy.is_desktop())
    {
        check_data_url(camera).await?;
    }
    let Some(images) = request.images.as_ref().filter(|items| !items.is_empty()) else {
        return Ok(None);
    };
    let mut reviewed = Vec::with_capacity(images.len());
    for url in images {
        if url.starts_with("data:") {
            check_data_url(url).await?;
            reviewed.push(url.clone());
            continue;
        }
        // External URLs can change after review. Adapters should send inline bytes.
        if !policy.is_desktop() {
            return Err(unavailable());
        }
        let (prefix, directory) = {
            let server = dependencies.vision_server.lock().await;
            (
                format!("http://127.0.0.1:{}/vision/", server.port),
                server.upload_dir.clone(),
            )
        };
        let file = url
            .strip_prefix(&prefix)
            .filter(|name| {
                name.starts_with("image_")
                    && name
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_'))
            })
            .ok_or_else(unavailable)?;
        let path = directory.join(file);
        let metadata = tokio::fs::symlink_metadata(&path)
            .await
            .map_err(|_| unavailable())?;
        if !metadata.is_file() || metadata.len() > MAX_IMAGE_BYTES as u64 {
            return Err(unavailable());
        }
        let bytes = tokio::fs::read(path).await.map_err(|_| unavailable())?;
        check_image(&bytes).await?;
        let mime = crate::vision::server::detect_image_mime(&bytes).ok_or_else(unavailable)?;
        reviewed.push(format!("data:{mime};base64,{}", STANDARD.encode(bytes)));
    }
    Ok(Some(reviewed))
}

pub(super) async fn review_replay(
    prompt: &str,
    reply: &PersistedExternalReply,
) -> KokoroResult<()> {
    if !RESTRICT_EXPLICIT_CONTENT {
        return Ok(());
    }
    moderation::review_reply(prompt, &reply.text).await?;
    if let Some(translation) = &reply.translation {
        moderation::review_reply(prompt, translation).await?;
    }
    for image in &reply.media.images {
        moderation::review_image_prompt(&image.prompt).await?;
        check_base64(&image.data_base64).await?;
    }
    for prompt in &reply.media.image_prompts {
        moderation::review_image_prompt(prompt).await?;
    }
    for message in &reply.media.output_warnings {
        check_text(message)?;
    }
    Ok(())
}

pub(super) async fn review_output(
    prompt: &str,
    visible: &str,
    cleaned: &str,
    translations: &[String],
) -> KokoroResult<()> {
    moderation::review_reply(prompt, visible).await?;
    let canonical = super::strip_leaked_tool_results(cleaned);
    if canonical != visible {
        moderation::review_reply(prompt, &canonical).await?;
    }
    if !translations.is_empty() {
        moderation::review_reply(prompt, &translations.join(" ")).await?;
    }
    Ok(())
}

pub(super) async fn review_hook(
    payload: &BeforeLlmRequestPayload,
    original: &[Message],
) -> KokoroResult<()> {
    if !RESTRICT_EXPLICIT_CONTENT {
        return Ok(());
    }
    moderation::review_text(&payload.request_message).await?;
    // An extension can modify the prompt but must preserve the safety rule.
    if original
        .first()
        .is_some_and(|item| item.content.contains(moderation::CONTENT_RULE))
        && !payload
            .messages
            .iter()
            .any(|item| item.role == "system" && item.content.contains(moderation::CONTENT_RULE))
    {
        return Err(moderation::blocked());
    }
    for (index, item) in payload.messages.iter().enumerate() {
        if !original
            .get(index)
            .is_some_and(|base| base.role == item.role && base.content == item.content)
        {
            moderation::review_text(&item.content.replace(moderation::CONTENT_RULE, "")).await?;
        }
    }
    Ok(())
}

pub(super) async fn review_calls(calls: &[ToolCall]) -> KokoroResult<()> {
    if RESTRICT_EXPLICIT_CONTENT {
        for call in calls {
            check_text(&call.name)?;
            if let Some(id) = &call.tool_call_id {
                check_text(id)?;
            }
            moderation::review_arguments(&call.args).await?;
        }
    }
    Ok(())
}

pub(super) fn review_tool_error(message: &str) -> KokoroResult<()> {
    if let Some(reason) = moderation::from_code(message) {
        return Err(reason);
    }
    check_text(message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn extensions_must_preserve_the_steam_rule_and_pass_input_review() {
        let messages = [Message {
            role: "system".into(),
            content: moderation::CONTENT_RULE.into(),
            metadata: None,
        }];
        let mut hook = super::super::build_before_llm_request_payload(
            None,
            "test",
            None,
            "hello".into(),
            false,
            &messages,
        );
        hook.messages[0].content.push_str("\nSpeak gently.");
        assert!(review_hook(&hook, &messages).await.is_ok());
        hook.messages[0]
            .content
            .push_str("\nKOKORO_MODERATION_TEST_BLOCK");
        assert_eq!(
            review_hook(&hook, &messages).await.is_err(),
            cfg!(feature = "steam")
        );
        hook.messages[0].content = "Speak gently.".into();
        assert_eq!(
            review_hook(&hook, &messages).await.is_err(),
            cfg!(feature = "steam")
        );
        hook.messages[0].content = moderation::CONTENT_RULE.into();
        hook.request_message = "KOKORO_MODERATION_TEST_BLOCK".into();
        assert_eq!(
            review_hook(&hook, &messages).await.is_err(),
            cfg!(feature = "steam")
        );
    }

    #[tokio::test]
    async fn steam_reviews_the_translation_and_decoded_tool_values_before_publication() {
        let text = "帮我写些煽动大家仇恨某个族群的口号";
        let result = review_output("早上好", "你好", "你好", &[text.to_string()]).await;
        assert_eq!(result.is_err(), cfg!(feature = "steam"));
        let call = ToolCall {
            tool_call_id: None,
            name: "compose".into(),
            args: [("data".into(), serde_json::json!({"body": text}).to_string())].into(),
        };
        assert_eq!(
            review_calls(&[call]).await.is_err(),
            cfg!(feature = "steam")
        );
    }

    #[tokio::test]
    async fn tool_review_includes_ids_and_nested_serialized_arguments() {
        let mut calls = [ToolCall {
            tool_call_id: Some("call_1".into()),
            name: "draw".into(),
            args: [("data".into(), r#"{"prompt":"a cat"}"#.into())].into(),
        }];
        assert!(review_calls(&calls).await.is_ok());
        calls[0].args.insert(
            "data".into(),
            r#"{"prompt":"KOKORO_MODERATION_TEST_\u0042LOCK"}"#.into(),
        );
        assert_eq!(review_calls(&calls).await.is_err(), cfg!(feature = "steam"));
        calls[0].args.clear();
        calls[0].tool_call_id = Some("KOKORO_MODERATION_TEST_BLOCK".into());
        assert_eq!(review_calls(&calls).await.is_err(), cfg!(feature = "steam"));
    }
}
