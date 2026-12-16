//! Built-in tool handlers for the Tool Registry.

use super::registry::{
    ActionContext, ActionError, ActionHandler, ActionParam, ActionPermissionLevel, ActionResult,
    ActionRiskTag,
};
use crate::chat::event_payloads::{
    ChatEventScope, ChatImageGenEvent, CueEvent, ImageGenDone, MemoryUpdated,
};
use crate::chat::events::ChatEvent;
use crate::vision::capture::CaptureOptions;
use crate::vision::context::{VisionObservation, VisionObservationSource};
use async_trait::async_trait;
use std::collections::HashMap;

// ── get_time ───────────────────────────────────────────

pub struct GetTimeAction;

#[async_trait]
impl ActionHandler for GetTimeAction {
    fn name(&self) -> &str {
        "get_time"
    }

    fn description(&self) -> &str {
        "Get the current date and time"
    }

    fn parameters(&self) -> Vec<ActionParam> {
        vec![]
    }

    fn needs_feedback(&self) -> bool {
        true
    }

    async fn execute(
        &self,
        _args: HashMap<String, String>,
        _ctx: ActionContext,
    ) -> Result<ActionResult, ActionError> {
        let now = chrono::Local::now();
        let formatted = now.format("%Y-%m-%d %H:%M:%S (%A)").to_string();
        Ok(ActionResult::ok_with_data(
            format!("Current time: {}", formatted),
            serde_json::json!({ "time": formatted }),
        ))
    }
}

// ── capture_screen ─────────────────────────────────────

pub struct CaptureScreenAction;

#[async_trait]
impl ActionHandler for CaptureScreenAction {
    fn name(&self) -> &str {
        "capture_screen"
    }

    fn description(&self) -> &str {
        "Capture the current primary screen and return a concise visual observation. Only available when Settings > Vision > VLM is enabled."
    }

    fn parameters(&self) -> Vec<ActionParam> {
        vec![]
    }

    fn needs_feedback(&self) -> bool {
        true
    }

    fn risk_tags(&self) -> Vec<ActionRiskTag> {
        vec![ActionRiskTag::Read, ActionRiskTag::Sensitive]
    }

    async fn execute(
        &self,
        _args: HashMap<String, String>,
        ctx: ActionContext,
    ) -> Result<ActionResult, ActionError> {
        let watcher = &ctx.services.vision;
        let config = watcher.config.read().await.clone();

        if !config.vlm_enabled {
            return Err(ActionError(
                "Screen vision is disabled. Enable Settings > Vision > VLM before using this tool."
                    .to_string(),
            ));
        }

        let captured = (ctx.services.capture_screen)(&CaptureOptions {
            display_id: config.display_id.clone(),
            region: config.vlm_region,
        })
        .map_err(|error| ActionError(format!("Screen capture failed: {}", error)))?;
        if let Some(warning) = captured.warning.clone() {
            watcher.context.set_last_error(warning).await;
        }
        let captured_at = chrono::Utc::now();
        let description = crate::vision::watcher::analyze_screenshot(
            &watcher.client,
            &config,
            &captured.jpeg_bytes,
            watcher.llm_service.as_ref(),
        )
        .await
        .map_err(|error| match error.as_str() {
            crate::moderation::BLOCKED
            | crate::moderation::IMAGE_UNAVAILABLE
            | crate::moderation::TEXT_UNAVAILABLE => ActionError(error),
            _ => ActionError(format!("Screen analysis failed: {error}")),
        })?;

        watcher
            .context
            .record_manual_observation(VisionObservation {
                id: uuid::Uuid::new_v4().to_string(),
                frame_id: None,
                captured_at,
                analyzed_at: chrono::Utc::now(),
                summary: description.clone(),
                source: VisionObservationSource::ManualTool,
            })
            .await;
        let captured_at = captured_at.to_rfc3339();

        Ok(ActionResult::ok_with_data(
            format!(
                "Current screen observation (captured at {}): {}",
                captured_at, description
            ),
            serde_json::json!({
                "captured_at": captured_at,
                "description": description,
            }),
        ))
    }
}

// ── play_cue ──────────────────────────────────

pub struct PlayCueAction;

#[async_trait]
impl ActionHandler for PlayCueAction {
    fn name(&self) -> &str {
        "play_cue"
    }

    fn description(&self) -> &str {
        "Trigger a configured avatar expression or motion"
    }

    fn parameters(&self) -> Vec<ActionParam> {
        vec![ActionParam {
            name: "cue".to_string(),
            description: "Configured cue name for the active avatar".to_string(),
            required: true,
        }]
    }

    fn risk_tags(&self) -> Vec<ActionRiskTag> {
        vec![ActionRiskTag::Write]
    }

    fn permission_level(&self) -> ActionPermissionLevel {
        ActionPermissionLevel::Elevated
    }

    async fn execute(
        &self,
        args: HashMap<String, String>,
        ctx: ActionContext,
    ) -> Result<ActionResult, ActionError> {
        let cue = args
            .get("cue")
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .ok_or_else(|| ActionError("Missing 'cue' parameter".into()))?;

        let available = if ctx.request_id.is_some() {
            ctx.cue_names.as_deref().cloned().unwrap_or_default()
        } else {
            ctx.services
                .live2d
                .active_profile()
                .map(|profile| profile.cue_map.into_keys().collect())
                .unwrap_or_default()
        };
        if !available.contains(cue) {
            let mut names = available.into_iter().collect::<Vec<_>>();
            names.sort();
            let available_cues = names.join(", ");
            return Err(ActionError(format!(
                "Unknown cue '{}'. Available configured cues: {}",
                cue,
                if available_cues.is_empty() {
                    "(none)"
                } else {
                    &available_cues
                }
            )));
        }

        ctx.services.events.publish(
            true,
            ChatEvent::Cue(CueEvent {
                scope: ChatEventScope {
                    character_id: Some(ctx.character_id.clone()),
                    conversation_id: Some(ctx.conversation_id.clone()),
                    client_request_id: Some(ctx.request_id.clone()),
                    ..Default::default()
                },
                turn_id: Some(ctx.turn_id.clone()),
                cue: cue.to_owned(),
                source: Some("builtin-play-cue".into()),
            }),
        );

        Ok(ActionResult::ok(format!("Cue triggered: {}", cue)))
    }
}

// ── set_background ─────────────────────────────────────

pub struct SetBackgroundAction;

#[async_trait]
impl ActionHandler for SetBackgroundAction {
    fn name(&self) -> &str {
        "set_background"
    }

    fn description(&self) -> &str {
        "Generate and set a new background image based on a description"
    }

    fn parameters(&self) -> Vec<ActionParam> {
        vec![ActionParam {
            name: "prompt".to_string(),
            description: "English description of the desired background scene".to_string(),
            required: true,
        }]
    }

    fn risk_tags(&self) -> Vec<ActionRiskTag> {
        vec![ActionRiskTag::Write]
    }

    fn permission_level(&self) -> ActionPermissionLevel {
        ActionPermissionLevel::Elevated
    }

    async fn execute(
        &self,
        args: HashMap<String, String>,
        ctx: ActionContext,
    ) -> Result<ActionResult, ActionError> {
        let prompt = args
            .get("prompt")
            .ok_or_else(|| ActionError("Missing 'prompt' parameter".into()))?;

        // Emit image gen event (reuses existing infrastructure)
        ctx.services.events.publish(
            true,
            ChatEvent::ImageGenerationRequested(ChatImageGenEvent {
                scope: ChatEventScope {
                    character_id: Some(ctx.character_id),
                    conversation_id: Some(ctx.conversation_id),
                    client_request_id: Some(ctx.request_id),
                    ..Default::default()
                },
                turn_id: Some(ctx.turn_id),
                prompt: prompt.to_owned(),
            }),
        );

        Ok(ActionResult::ok(format!(
            "Background generation triggered: {}",
            prompt
        )))
    }
}

// ── generate_image ─────────────────────────────────────

pub struct GenerateImageAction;

#[async_trait]
impl ActionHandler for GenerateImageAction {
    fn name(&self) -> &str {
        "generate_image"
    }

    fn description(&self) -> &str {
        "Generate an image for the user with the configured image generation provider and show it in the Kokoro Engine client. Use this when the user asks for a picture, drawing, illustration, or generated visual. Do not use set_background unless the user specifically asks to change the background."
    }

    fn parameters(&self) -> Vec<ActionParam> {
        vec![
            ActionParam {
                name: "prompt".to_string(),
                description: "Detailed English prompt describing the image to generate".to_string(),
                required: true,
            },
            ActionParam {
                name: "provider_id".to_string(),
                description: "Optional image generation provider id; omit to use the configured default provider".to_string(),
                required: false,
            },
        ]
    }

    fn needs_feedback(&self) -> bool {
        true
    }

    fn risk_tags(&self) -> Vec<ActionRiskTag> {
        vec![ActionRiskTag::Write, ActionRiskTag::External]
    }

    fn permission_level(&self) -> ActionPermissionLevel {
        ActionPermissionLevel::Elevated
    }

    async fn execute(
        &self,
        args: HashMap<String, String>,
        ctx: ActionContext,
    ) -> Result<ActionResult, ActionError> {
        let prompt = args
            .get("prompt")
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .ok_or_else(|| ActionError("Missing 'prompt' parameter".into()))?
            .to_string();
        let provider_id = args
            .get("provider_id")
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());

        let imagegen = ctx
            .services
            .imagegen
            .as_ref()
            .ok_or_else(|| ActionError("Image generation service is not available".into()))?;
        let window_size = match ctx.services.window_size.as_ref() {
            Some(state) => Some(state.get().await),
            None => None,
        };

        let result = imagegen
            .generate(prompt.clone(), provider_id, None, window_size)
            .await
            .map_err(|error| match error {
                crate::imagegen::interface::ImageGenError::ContentBlocked(code) => {
                    ActionError(code)
                }
                other => ActionError(format!("Image generation failed: {other}")),
            })?;

        ctx.services.events.publish(
            true,
            ChatEvent::ImageGenerated(ImageGenDone {
                result: result.clone(),
                scope: ChatEventScope {
                    character_id: Some(ctx.character_id),
                    conversation_id: Some(ctx.conversation_id),
                    client_request_id: Some(ctx.request_id),
                    ..Default::default()
                },
                turn_id: Some(ctx.turn_id),
            }),
        );

        Ok(ActionResult::ok_with_data(
            "Image generated in Kokoro Engine. If the user is chatting from an external bot platform that cannot display local images, tell them to open the Kokoro Engine client to view it.",
            serde_json::json!({
                "image_url": result.image_url,
                "prompt": result.prompt,
                "provider_id": result.provider_id,
            }),
        ))
    }
}

// ── search_memory ──────────────────────────────────────

pub struct SearchMemoryAction;

fn ensure_memory_enabled(ctx: &ActionContext) -> Result<(), ActionError> {
    let orchestrator = ctx
        .services
        .state
        .as_ref()
        .ok_or_else(|| ActionError("AI is not available".into()))?;
    if orchestrator.is_memory_enabled() {
        Ok(())
    } else {
        Err(ActionError("Memory system is currently disabled.".into()))
    }
}

#[async_trait]
impl ActionHandler for SearchMemoryAction {
    fn name(&self) -> &str {
        "search_memory"
    }

    fn description(&self) -> &str {
        "Search through your memories about the user"
    }

    fn parameters(&self) -> Vec<ActionParam> {
        vec![ActionParam {
            name: "query".to_string(),
            description: "What to search for in memories".to_string(),
            required: true,
        }]
    }

    fn needs_feedback(&self) -> bool {
        true
    }

    async fn execute(
        &self,
        args: HashMap<String, String>,
        ctx: ActionContext,
    ) -> Result<ActionResult, ActionError> {
        ensure_memory_enabled(&ctx)?;
        let query = args
            .get("query")
            .ok_or_else(|| ActionError("Missing 'query' parameter".into()))?;

        // Get MemoryManager from app state
        let orchestrator = ctx
            .services
            .state
            .as_ref()
            .ok_or_else(|| ActionError("AI is not available".into()))?;
        let char_id = ctx.character_id.clone();
        let memories = orchestrator
            .memory_manager
            .search_memories(query, 5, &char_id)
            .await
            .map_err(|e| ActionError(format!("Memory search failed: {}", e)))?;

        if memories.is_empty() {
            Ok(ActionResult::ok("No relevant memories found."))
        } else {
            let results: Vec<String> = memories.iter().map(|m| m.content.clone()).collect();
            Ok(ActionResult::ok_with_data(
                format!("Found {} memories.", results.len()),
                serde_json::json!({ "memories": results }),
            ))
        }
    }
}

// ── store_memory ───────────────────────────────────────

pub struct StoreMemoryAction;

#[async_trait]
impl ActionHandler for StoreMemoryAction {
    fn name(&self) -> &str {
        "store_memory"
    }

    fn description(&self) -> &str {
        "Store an important fact or detail about the user to remember for future conversations. Store the fact in the configured assistant response language."
    }

    fn parameters(&self) -> Vec<ActionParam> {
        vec![
            ActionParam {
                name: "fact".to_string(),
                description: "The fact or detail to remember (concise, factual statement written in the configured assistant response language)".to_string(),
                required: true,
            },
            ActionParam {
                name: "importance".to_string(),
                description: "Importance from 0.0 to 1.0 (0.9=critical like name/birthday, 0.7=preferences, 0.5=interesting details, 0.3=minor)".to_string(),
                required: false,
            },
        ]
    }

    async fn execute(
        &self,
        args: HashMap<String, String>,
        ctx: ActionContext,
    ) -> Result<ActionResult, ActionError> {
        ensure_memory_enabled(&ctx)?;
        let fact = args
            .get("fact")
            .ok_or_else(|| ActionError("Missing 'fact' parameter".into()))?;

        let importance: f64 = args
            .get("importance")
            .and_then(|v| v.parse().ok())
            .unwrap_or(0.6);

        let orchestrator = ctx
            .services
            .state
            .as_ref()
            .ok_or_else(|| ActionError("AI is not available".into()))?;
        let char_id = ctx.character_id.clone();

        if !orchestrator
            .memory_manager
            .memory_owner_exists(&char_id)
            .await
            .map_err(|e| ActionError(format!("Failed to verify the active character: {}", e)))?
        {
            return Err(ActionError(format!(
                "Cannot store memory: no character owns id '{char_id}'. Ask the user to select a character first."
            )));
        }

        let scope =
            ctx.memory_scope
                .clone()
                .unwrap_or_else(|| match ctx.conversation_id.as_deref() {
                    Some(conversation) => orchestrator.memory_write_scope(
                        &char_id,
                        conversation,
                        ctx.request_id.as_deref().unwrap_or("manual-action"),
                        orchestrator.external_memory.epoch(),
                    ),
                    None => orchestrator.role_memory_write_scope(
                        &char_id,
                        ctx.request_id.as_deref().unwrap_or("manual-action"),
                    ),
                });
        orchestrator
            .memory_manager
            .add_memory_with_scope(fact, &char_id, importance, Some(&scope))
            .await
            .map_err(|e| ActionError(format!("Failed to store memory: {}", e)))?;

        tracing::info!(
            target: "tools",
            "[Memory] Tool stored a fact (importance={:.1}) for '{}'",
            importance,
            char_id
        );

        // Notify frontend to refresh memory panel
        ctx.services
            .events
            .notify(ChatEvent::MemoryUpdated(MemoryUpdated(char_id)));

        Ok(ActionResult::ok(format!(
            "Remembered: \"{}\" (importance: {:.1})",
            fact, importance
        )))
    }
}

// ── forget_memory ──────────────────────────────────────

pub struct ForgetMemoryAction;

#[async_trait]
impl ActionHandler for ForgetMemoryAction {
    fn name(&self) -> &str {
        "forget_memory"
    }

    fn description(&self) -> &str {
        "Search and remove a specific memory when the user asks you to forget something"
    }

    fn parameters(&self) -> Vec<ActionParam> {
        vec![ActionParam {
            name: "query".to_string(),
            description: "Description of the memory to forget".to_string(),
            required: true,
        }]
    }

    fn needs_feedback(&self) -> bool {
        true
    }

    async fn execute(
        &self,
        args: HashMap<String, String>,
        ctx: ActionContext,
    ) -> Result<ActionResult, ActionError> {
        ensure_memory_enabled(&ctx)?;
        let query = args
            .get("query")
            .ok_or_else(|| ActionError("Missing 'query' parameter".into()))?;

        let orchestrator = ctx
            .services
            .state
            .as_ref()
            .ok_or_else(|| ActionError("AI is not available".into()))?;
        let char_id = ctx.character_id.clone();

        // Find the most relevant memory matching the query
        let memories = orchestrator
            .memory_manager
            .search_memories(query, 1, &char_id)
            .await
            .map_err(|e| ActionError(format!("Memory search failed: {}", e)))?;

        if let Some(mem) = memories.first() {
            orchestrator
                .memory_manager
                .delete_memory(mem.id, &char_id)
                .await
                .map_err(|e| ActionError(format!("Failed to delete memory: {}", e)))?;

            tracing::info!(
                target: "tools",
                "[Memory] Tool forgot memory {} for '{}'",
                mem.id,
                char_id
            );

            Ok(ActionResult::ok(format!("Forgot: \"{}\"", mem.content)))
        } else {
            Ok(ActionResult::ok("No matching memory found to forget."))
        }
    }
}

// ── send_notification ──────────────────────────────────

pub struct SendNotificationAction;

#[async_trait]
impl ActionHandler for SendNotificationAction {
    fn name(&self) -> &str {
        "send_notification"
    }

    fn description(&self) -> &str {
        "Send a notification popup to the user"
    }

    fn parameters(&self) -> Vec<ActionParam> {
        vec![
            ActionParam {
                name: "title".to_string(),
                description: "Notification title".to_string(),
                required: true,
            },
            ActionParam {
                name: "message".to_string(),
                description: "Notification body text".to_string(),
                required: true,
            },
        ]
    }

    async fn execute(
        &self,
        args: HashMap<String, String>,
        ctx: ActionContext,
    ) -> Result<ActionResult, ActionError> {
        let title = args
            .get("title")
            .ok_or_else(|| ActionError("Missing 'title' parameter".into()))?;
        let message = args
            .get("message")
            .ok_or_else(|| ActionError("Missing 'message' parameter".into()))?;

        let notify =
            ctx.services.notification.as_ref().ok_or_else(|| {
                ActionError("Native notification service is not available".into())
            })?;
        notify(title, message)
            .map_err(|error| ActionError(format!("Failed to show native notification: {error}")))?;

        Ok(ActionResult::ok(format!("Notification shown: {}", title)))
    }
}

// ── Factory ────────────────────────────────────────────

/// Register all built-in action handlers into the given registry.
pub fn register_builtins(registry: &mut super::registry::ActionRegistry) {
    registry.register(GetTimeAction);
    registry.register(CaptureScreenAction);
    registry.register(PlayCueAction);
    registry.register(GenerateImageAction);
    registry.register(SetBackgroundAction);
    registry.register(SearchMemoryAction);
    registry.register(StoreMemoryAction);
    registry.register(ForgetMemoryAction);
    registry.register(SendNotificationAction);
}
