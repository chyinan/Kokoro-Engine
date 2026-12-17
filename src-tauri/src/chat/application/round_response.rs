//! Parse provider output only once. Interrupted rounds never dispatch tools.
use super::ChatPolicy;
use crate::actions::builtin_tool_id;
use crate::chat::model_round::ModelFailure;
use crate::chat::tags::{
    extract_translate_tags, merge_round_tool_calls, parse_tool_call_tags, ToolCall,
};
use std::collections::{HashMap, HashSet};

pub(super) struct RoundResponse {
    pub(super) text: String,
    pub(super) translation: Option<String>,
    pub(super) tool_calls: Vec<ToolCall>,
    pub(super) failure: Option<ModelFailure>,
}

pub(super) fn parse_round_response(
    response: &str,
    native_tool_calls: Vec<ToolCall>,
    failure: Option<ModelFailure>,
    policy: ChatPolicy,
    legacy_image_prompts: &mut HashSet<String>,
    output_warnings: &mut Vec<String>,
) -> RoundResponse {
    let (text, mut parsed_tool_calls) = parse_tool_call_tags(response);
    let (text, translation) = extract_translate_tags(&text);
    if failure.is_some() {
        return RoundResponse {
            text,
            translation: None,
            tool_calls: Vec::new(),
            failure,
        };
    }

    let text = if let ChatPolicy::External { image_output, .. } = policy {
        let (cleaned, prompts) = crate::chat::tags::extract_image_prompt_tags(&text);
        if image_output {
            parsed_tool_calls.extend(
                prompts
                    .into_iter()
                    .filter(|prompt| legacy_image_prompts.insert(prompt.clone()))
                    .map(|prompt| ToolCall {
                        tool_call_id: None,
                        name: builtin_tool_id("generate_image"),
                        args: HashMap::from([("prompt".into(), prompt)]),
                    }),
            );
        } else if !prompts.is_empty() {
            output_warnings.push("Image output is unavailable on this channel.".to_string());
        }
        crate::chat::tags::strip_external_control_tags(&cleaned)
    } else {
        text
    };
    let (tool_calls, dropped) = merge_round_tool_calls(parsed_tool_calls, native_tool_calls);
    if dropped > 0 {
        tracing::warn!(target: "chat::tools", "[Chat] Dropped {dropped} duplicate textual tool calls matching native calls");
    }
    RoundResponse {
        text,
        translation,
        tool_calls,
        failure: None,
    }
}
