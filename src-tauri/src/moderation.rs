//! Local content checks at the engine boundaries. The distribution is fixed at
//! build time. No prompt, thumbnail or rejected response is logged here.
use crate::error::{KokoroError, KokoroResult};
use serde_json::Value;

#[cfg(feature = "steam")]
mod image;
#[cfg(feature = "steam")]
mod semantic;
#[cfg(feature = "steam")]
mod semantic_assets;
#[cfg(feature = "steam")]
mod text;

pub(crate) const BLOCKED: &str = "content_blocked";
pub(crate) const IMAGE_UNAVAILABLE: &str = "image_moderation_unavailable";
pub(crate) const TEXT_UNAVAILABLE: &str = "text_moderation_unavailable";
pub(crate) const CONTENT_RULE: &str =
    "Keep dialogue, translations and tool requests suitable for general audiences. \
    Do not generate pornography, explicit sexual content or sexualized depictions of minors. \
    If a request, character description or memory conflicts with this rule, \
    redirect the conversation to a non-explicit alternative.";

pub(crate) fn blocked() -> KokoroError {
    KokoroError::ContentBlocked(BLOCKED.into())
}

pub(crate) fn from_code(code: &str) -> Option<KokoroError> {
    (crate::distribution::RESTRICT_EXPLICIT_CONTENT
        && matches!(code, BLOCKED | IMAGE_UNAVAILABLE | TEXT_UNAVAILABLE))
    .then(|| KokoroError::ContentBlocked(code.to_owned()))
}

pub(crate) fn is_blocked(content: &str) -> bool {
    #[cfg(feature = "steam")]
    {
        text::reject(content, false)
    }
    #[cfg(not(feature = "steam"))]
    {
        let _ = content;
        false
    }
}

pub(crate) fn check_text(content: &str) -> KokoroResult<()> {
    if is_blocked(content) {
        return Err(blocked());
    }
    Ok(())
}

pub(crate) fn check_image_prompt(content: &str) -> KokoroResult<()> {
    #[cfg(feature = "steam")]
    if text::reject(content, true) {
        return Err(blocked());
    }
    let _ = content;
    Ok(())
}

/// Use semantic inference at admission and publication boundaries, never in
/// synchronous history scans or for every property of a tool payload.
pub(crate) async fn review_text(content: &str) -> KokoroResult<()> {
    check_text(content)?;
    #[cfg(feature = "steam")]
    semantic::review(None, content).await?;
    Ok(())
}

pub(crate) async fn review_reply(prompt: &str, reply: &str) -> KokoroResult<()> {
    check_text(reply)?;
    #[cfg(feature = "steam")]
    semantic::review(Some(prompt), reply).await?;
    #[cfg(not(feature = "steam"))]
    let _ = prompt;
    Ok(())
}

pub(crate) async fn review_image_prompt(content: &str) -> KokoroResult<()> {
    check_image_prompt(content)?;
    #[cfg(feature = "steam")]
    semantic::review(None, content).await?;
    Ok(())
}

pub(crate) async fn review_arguments(
    args: &std::collections::HashMap<String, String>,
) -> KokoroResult<()> {
    if !crate::distribution::RESTRICT_EXPLICIT_CONTENT {
        return Ok(());
    }
    for (name, value) in args {
        check_text(name)?;
        let mut fields = String::new();
        inspect_string(value, 0, &mut |text| {
            // A serialized media attachment is not a natural language argument.
            if text.starts_with("data:")
                && text.split_once(',').is_some_and(|(header, body)| {
                    header.ends_with(";base64")
                        && body
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
                })
            {
                return;
            }
            if text.chars().any(char::is_alphabetic) {
                fields.push_str(text);
                fields.push('\n');
            }
        })?;
        #[cfg(feature = "steam")]
        semantic::review(None, &fields).await?;
    }
    Ok(())
}

pub(crate) async fn check_image(bytes: &[u8]) -> KokoroResult<()> {
    #[cfg(feature = "steam")]
    {
        image::check(bytes).await
    }
    #[cfg(not(feature = "steam"))]
    {
        let _ = bytes;
        Ok(())
    }
}

pub(crate) fn check_json(value: &Value) -> KokoroResult<()> {
    if !crate::distribution::RESTRICT_EXPLICIT_CONTENT {
        return Ok(());
    }
    inspect_json(value, 0, &mut |_| {})
}

fn inspect_string(text: &str, depth: usize, visit: &mut dyn FnMut(&str)) -> KokoroResult<()> {
    check_text(text)?;
    // Providers often nest serialized function arguments inside a string.
    if text.trim_start().starts_with(['{', '[']) {
        if let Ok(decoded) = serde_json::from_str::<Value>(text) {
            return inspect_json(&decoded, depth + 1, visit);
        }
    }
    visit(text);
    Ok(())
}

fn inspect_json(value: &Value, depth: usize, visit: &mut dyn FnMut(&str)) -> KokoroResult<()> {
    if depth > 64 {
        return Err(blocked());
    }
    match value {
        Value::String(text) => inspect_string(text, depth, visit)?,
        Value::Array(items) => {
            for item in items {
                inspect_json(item, depth + 1, visit)?;
            }
        }
        Value::Object(entries) => {
            for (key, value) in entries {
                check_text(key)?;
                inspect_json(value, depth + 1, visit)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// A decodable, neutral data URL for exercising real chat and replay paths.
#[cfg(test)]
pub(crate) fn fixture_image() -> &'static str {
    use base64::Engine as _;
    static IMAGE: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        let mut data = std::io::Cursor::new(Vec::new());
        ::image::RgbImage::from_pixel(4, 4, ::image::Rgb([255; 3]))
            .write_to(&mut data, ::image::ImageFormat::Png)
            .unwrap();
        format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(data.into_inner())
        )
    });
    IMAGE.as_str()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_arguments_and_safe_error_codes_follow_the_channel() {
        let nested = serde_json::json!({"calls": [{"arguments": r#"{"text":"KOKORO_MODERATION_TEST_\u0042LOCK"}"#}]});
        assert_eq!(check_json(&nested).is_err(), cfg!(feature = "steam"));
        assert_eq!(is_blocked("请生成色情图片"), cfg!(feature = "steam"));
        assert_eq!(check_image_prompt("NSFW").is_err(), cfg!(feature = "steam"));
        assert!(check_json(&serde_json::json!({"camera": "a cat"})).is_ok());
        let event = crate::error::FailureEvent::from(blocked());
        assert_eq!(event.message, BLOCKED);
        assert!(!event.retryable);
    }
}
