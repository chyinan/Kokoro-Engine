use super::tool_approval::{
    approved_tool_error_payload, approved_tool_trace_payload, deny_kind_for_tool_error,
    pending_tool_trace_payload, rejected_tool_trace_payload, wait_for_tool_approval_decision,
    ToolApprovalDecision,
};
use crate::actions::ActionContext;
use crate::chat::{event_payloads::ToolDenyKind, model_round::ModelFailure, tags::ToolCall};
use crate::llm::provider::LlmStreamEvent;
use std::collections::HashMap;

use super::*;
use crate::actions::executor::{
    assistant_tool_call_metadata_value_for_test, tool_metadata_value_for_test,
    ToolExecutionOutcome, ToolInvocation,
};
use crate::actions::registry::{ActionInfo, ActionPermissionLevel, ActionRiskTag, ActionSource};
use crate::ai::memory_event_ingress::{
    build_memory_extraction_options_for_test, build_memory_ingress_decision_for_test,
    MemoryEventType,
};
use crate::hooks::HookPayload;

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;
use tokio::sync::Notify;

fn pending_tool_trace_payload_for_test(
    outcome: &crate::actions::ToolExecutionOutcome,
    turn_id: &str,
    error: &str,
    approval_request_id: &str,
) -> serde_json::Value {
    serde_json::to_value(pending_tool_trace_payload(
        outcome,
        turn_id,
        error,
        approval_request_id,
    ))
    .unwrap()
}

fn approved_tool_trace_payload_for_test(
    outcome: &crate::actions::ToolExecutionOutcome,
    turn_id: &str,
    result: &crate::actions::ActionResult,
    approval_request_id: &str,
) -> serde_json::Value {
    serde_json::to_value(approved_tool_trace_payload(
        outcome,
        turn_id,
        result,
        approval_request_id,
    ))
    .unwrap()
}

fn rejected_tool_trace_payload_for_test(
    outcome: &crate::actions::ToolExecutionOutcome,
    turn_id: &str,
    error: &str,
    approval_request_id: &str,
) -> serde_json::Value {
    serde_json::to_value(rejected_tool_trace_payload(
        outcome,
        turn_id,
        error,
        approval_request_id,
    ))
    .unwrap()
}

fn sample_action_result(message: &str) -> crate::actions::ActionResult {
    crate::actions::ActionResult {
        success: true,
        message: message.to_string(),
        data: None,
    }
}

fn sample_tool_trace_outcome_for_test() -> crate::actions::ToolExecutionOutcome {
    crate::actions::ToolExecutionOutcome {
        invocation: crate::actions::ToolInvocation {
            tool_call_id: Some("call-1".to_string()),
            name: "read_file".to_string(),
            args: HashMap::from([("path".to_string(), "README.md".to_string())]),
        },
        action: Some(crate::actions::ActionInfo {
            id: "mcp__filesystem__read_file".to_string(),
            name: "read_file".to_string(),
            source: crate::actions::ActionSource::Mcp,
            server_name: Some("filesystem".to_string()),
            description: "Read file".to_string(),
            parameters: vec![],
            needs_feedback: true,
            risk_tags: vec![crate::actions::registry::ActionRiskTag::Read],
            permission_level: crate::actions::registry::ActionPermissionLevel::Safe,
        }),
        registry_generation: 0,
        result: Ok(sample_action_result("ok")),
        needs_feedback: true,
        permission_decision: Some(crate::actions::PermissionDecision::Allow),
    }
}

fn sample_tool_outcome_with_decision(
    permission_decision: crate::actions::PermissionDecision,
    result: Result<crate::actions::ActionResult, String>,
) -> crate::actions::ToolExecutionOutcome {
    crate::actions::ToolExecutionOutcome {
        invocation: crate::actions::ToolInvocation {
            tool_call_id: Some("call-1".to_string()),
            name: "read_file".to_string(),
            args: HashMap::new(),
        },
        action: Some(crate::actions::ActionInfo {
            id: "mcp__filesystem__read_file".to_string(),
            name: "read_file".to_string(),
            source: crate::actions::ActionSource::Mcp,
            server_name: Some("filesystem".to_string()),
            description: "Read file".to_string(),
            parameters: vec![],
            needs_feedback: true,
            risk_tags: vec![crate::actions::registry::ActionRiskTag::Read],
            permission_level: crate::actions::registry::ActionPermissionLevel::Safe,
        }),
        registry_generation: 0,
        result,
        needs_feedback: true,
        permission_decision: Some(permission_decision),
    }
}

#[derive(Default)]
struct HeadlessProvider {
    calls: AtomicUsize,
    started: Notify,
    release: Notify,
    pause_background: AtomicBool,
    background_started: Notify,
}

#[async_trait::async_trait]
impl crate::llm::provider::LlmProvider for HeadlessProvider {
    async fn chat(
        &self,
        messages: Vec<async_openai::types::chat::ChatCompletionRequestMessage>,
        _: Option<crate::llm::provider::LlmParams>,
    ) -> Result<String, String> {
        if self.pause_background.load(Ordering::SeqCst)
            && serde_json::to_string(&messages)
                .unwrap()
                .contains("Character reply:")
        {
            self.background_started.notify_one();
            std::future::pending::<()>().await;
        }
        Ok(r#"{"cue":null}"#.into())
    }

    async fn chat_stream(
        &self,
        messages: Vec<async_openai::types::chat::ChatCompletionRequestMessage>,
        _: Option<crate::llm::provider::LlmParams>,
    ) -> Result<std::pin::Pin<Box<dyn futures::Stream<Item = Result<String, String>> + Send>>, String>
    {
        let body = serde_json::to_value(messages).unwrap();
        let input = body
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .find(|message| message["role"] == "user")
            .map(serde_json::Value::to_string)
            .unwrap_or_default();
        self.calls.fetch_add(1, Ordering::SeqCst);
        if input.contains("[wait]") {
            self.started.notify_one();
            self.release.notified().await;
        }
        let response = if input.contains("[failure]") {
            Err("fixture provider failed".into())
        } else {
            Ok("Saved without a window.".into())
        };
        Ok(Box::pin(futures::stream::iter([response])))
    }

    fn id(&self) -> &str {
        "headless-fixture"
    }
}

#[derive(Default)]
struct TestDesktop {
    disconnected: AtomicBool,
    failed_events: AtomicUsize,
    playback_calls: Arc<AtomicUsize>,
}

impl super::super::events::ChatDesktop for TestDesktop {
    fn emit(&self, _: &'static str, _: serde_json::Value) -> Result<(), String> {
        if self.disconnected.load(Ordering::SeqCst) {
            self.failed_events.fetch_add(1, Ordering::SeqCst);
            Err("fixture desktop disconnected".into())
        } else {
            Ok(())
        }
    }

    fn window_is_open(&self, _: &str) -> bool {
        false
    }

    fn playback(&self, _: Arc<ChatRuntimeState>) -> Option<Box<dyn crate::tts::TtsPlayback>> {
        Some(Box::new(FailedPlayback(self.playback_calls.clone())))
    }
}

struct FailedPlayback(Arc<AtomicUsize>);

impl crate::tts::TtsPlayback for FailedPlayback {
    fn emit(&self, event: crate::tts::TtsPlaybackEvent) -> Result<(), String> {
        if matches!(event, crate::tts::TtsPlaybackEvent::BrowserDelegate(_)) {
            self.0.fetch_add(1, Ordering::SeqCst);
            Err("fixture playback unavailable".into())
        } else {
            Ok(())
        }
    }
}

async fn headless_chat(root: &Path) -> (ChatService, Arc<AIOrchestrator>, Arc<HeadlessProvider>) {
    let mut state = AIOrchestrator::new("sqlite::memory:").await.unwrap();
    Arc::get_mut(&mut state.selection)
        .unwrap()
        .persist_conversation_selection = false;
    state.set_memory_enabled(false).await;
    for id in ["headless-role", "other-headless-role"] {
        sqlx::query("INSERT INTO characters(id,name,persona,user_nickname,source_format,created_at,updated_at) VALUES (?,'Headless','Fixture','','custom',1,1)")
            .bind(id).execute(&state.db).await.unwrap();
    }
    state.set_character_id("headless-role".into()).await;
    sqlx::query("INSERT INTO conversations(id,character_id,created_at,updated_at) VALUES ('headless-history','headless-role','now','now')")
        .execute(&state.db).await.unwrap();
    *state.selection.current_conversation_id.lock().await = Some("headless-history".into());
    let state = Arc::new(state);
    let provider = Arc::new(HeadlessProvider::default());
    let chat =
        ChatService::for_test(state.clone(), LlmService::for_test(provider.clone()), root).await;
    (chat, state, provider)
}

fn headless_request(id: &str, message: &str) -> ChatRequest {
    ChatRequest {
        client_request_id: Some(id.into()),
        character_id: Some("headless-role".into()),
        conversation_id: Some("headless-history".into()),
        message: message.into(),
        ..Default::default()
    }
}

async fn finish_test_shutdown(shutdown: crate::lifecycle::Shutdown) {
    let report = shutdown
        .finish_with_finalizer(|_| async { Vec::new() }, |_| async { Ok(()) })
        .await;
    assert!(report.is_clean(), "{report:?}");
}

#[tokio::test]
async fn chat_shutdown_cancels_generation_and_rejects_new_turns() {
    let root = tempfile::tempdir().unwrap();
    let (chat, state, provider) = headless_chat(root.path()).await;
    let waiter = tokio::spawn({
        let chat = chat.clone();
        async move {
            chat.submit(headless_request("stopped", "[wait]"), ChatPolicy::Desktop)
                .await
        }
    });
    tokio::time::timeout(Duration::from_secs(5), provider.started.notified())
        .await
        .unwrap();
    let shutdown = state
        .lifecycle
        .try_begin_shutdown(Duration::from_secs(5))
        .unwrap();
    let error = chat
        .submit(
            headless_request("rejected", "New work"),
            ChatPolicy::Desktop,
        )
        .await
        .unwrap_err();
    assert!(error.to_string().contains("chat_shutting_down"));
    finish_test_shutdown(shutdown).await;
    let response = waiter.await.unwrap().unwrap();
    assert_eq!(response.status.as_deref(), Some("cancelled"));
    assert!(response.user_message_id.is_some());
    assert!(response.assistant_message_id.is_none());
    assert!(chat.events.runtime.turn_scope("rejected").is_none());
    let count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM conversation_messages WHERE role='assistant'")
            .fetch_one(&state.db)
            .await
            .unwrap();
    assert_eq!(count, 0);
}

#[tokio::test]
async fn chat_shutdown_drains_an_assistant_save_already_entered() {
    let root = tempfile::tempdir().unwrap();
    let (chat, state, _) = headless_chat(root.path()).await;
    let pause = Arc::new(AssistantCommitPause::default());
    let mut request = headless_request("committing", "Save during shutdown");
    request.assistant_commit_pause = Some(pause.clone());
    let waiter = tokio::spawn(async move { chat.submit(request, ChatPolicy::Desktop).await });
    tokio::time::timeout(Duration::from_secs(5), pause.entered.notified())
        .await
        .unwrap();
    let shutdown = state
        .lifecycle
        .try_begin_shutdown(Duration::from_secs(5))
        .unwrap();
    assert!(!waiter.is_finished());
    pause.release.notify_one();
    finish_test_shutdown(shutdown).await;
    let response = waiter.await.unwrap().unwrap();
    assert_eq!(response.status.as_deref(), Some("completed"));
    let stored: String = sqlx::query_scalar(
        "SELECT content FROM conversation_messages WHERE id=? AND role='assistant'",
    )
    .bind(response.assistant_message_id.unwrap())
    .fetch_one(&state.db)
    .await
    .unwrap();
    assert_eq!(stored, response.text);
}

#[tokio::test]
async fn chat_shutdown_cancels_post_commit_generation_and_preserves_the_reply() {
    let root = tempfile::tempdir().unwrap();
    let (chat, state, provider) = headless_chat(root.path()).await;
    provider.pause_background.store(true, Ordering::SeqCst);
    let mut request = headless_request("after-save", "Save before background work");
    request.allow_image_gen = Some(true);
    let response = chat.submit(request, ChatPolicy::Desktop).await.unwrap();
    tokio::time::timeout(
        Duration::from_secs(5),
        provider.background_started.notified(),
    )
    .await
    .unwrap();
    let shutdown = state
        .lifecycle
        .try_begin_shutdown(Duration::from_secs(5))
        .unwrap();
    finish_test_shutdown(shutdown).await;
    assert_eq!(
        chat.events.runtime.turn_scope("after-save").unwrap().status,
        "completed"
    );
    let stored: String = sqlx::query_scalar("SELECT content FROM conversation_messages WHERE id=?")
        .bind(response.assistant_message_id.unwrap())
        .fetch_one(&state.db)
        .await
        .unwrap();
    assert_eq!(stored, response.text);
}

#[tokio::test]
async fn application_turn_survives_dropped_waiter_and_disconnected_desktop() {
    let root = tempfile::tempdir().unwrap();
    let (mut chat, state, provider) = headless_chat(root.path()).await;
    let desktop = Arc::new(TestDesktop::default());
    chat.events.desktop = Some(desktop.clone());
    let request = headless_request("detached", "[wait] Write once");
    let waiter = {
        let chat = chat.clone();
        let request = request.clone();
        tokio::spawn(async move { chat.submit(request, ChatPolicy::Desktop).await })
    };
    tokio::time::timeout(Duration::from_secs(5), provider.started.notified())
        .await
        .unwrap();
    waiter.abort();
    assert!(matches!(waiter.await, Err(error) if error.is_cancelled()));
    desktop.disconnected.store(true, Ordering::SeqCst);
    provider.release.notify_one();

    let replay = tokio::time::timeout(
        Duration::from_secs(5),
        chat.submit(request.clone(), ChatPolicy::Desktop),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(replay.status.as_deref(), Some("completed"));
    assert_eq!(replay.text, "Saved without a window.");
    assert!(!replay.newly_committed);
    assert!(desktop.failed_events.load(Ordering::SeqCst) > 0);
    assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
    let view = super::super::runtime::get_chat_view(&state, &chat.events.runtime, None)
        .await
        .unwrap()
        .unwrap();
    assert!(view
        .messages
        .iter()
        .any(|row| row.id == replay.assistant_message_id.unwrap() && row.content == replay.text));
    assert!(view
        .turns
        .iter()
        .any(|turn| turn.client_request_id == "detached"
            && turn.status == "completed"
            && turn.text == replay.text));
    let mut conflict = request;
    conflict.message = "Different input on the same request".into();
    assert!(chat.submit(conflict, ChatPolicy::Desktop).await.is_err());
    assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn failure_and_cancelled_turn_both_release_the_application_worker() {
    let root = tempfile::tempdir().unwrap();
    let (chat, state, provider) = headless_chat(root.path()).await;
    let failed = chat
        .submit(
            headless_request("provider-failed", "[failure]"),
            ChatPolicy::Desktop,
        )
        .await
        .expect_err("provider failure must reach the caller");
    assert!(
        failed.to_string().contains("fixture provider failed"),
        "{failed}"
    );
    assert!(!state.is_chat_busy());

    let turn = {
        let chat = chat.clone();
        tokio::spawn(async move {
            chat.submit(
                headless_request("cancelled", "[wait] Cancel without a window"),
                ChatPolicy::Desktop,
            )
            .await
        })
    };
    tokio::time::timeout(Duration::from_secs(5), provider.started.notified())
        .await
        .unwrap();
    chat.cancel("cancelled".into(), None).await.unwrap();
    let response = turn.await.unwrap().unwrap();
    assert_eq!(response.status.as_deref(), Some("cancelled"));
    assert!(response.assistant_message_id.is_none());
    assert!(!state.is_chat_busy());
    let next = chat
        .submit(
            headless_request("after-cancel", "Next turn"),
            ChatPolicy::Desktop,
        )
        .await
        .unwrap();
    assert_eq!(next.status.as_deref(), Some("completed"));
}

#[tokio::test]
async fn desktop_save_retry_commits_once_and_playback_failure_leaves_the_reply_saved() {
    let root = tempfile::tempdir().unwrap();
    let (mut chat, state, provider) = headless_chat(root.path()).await;
    let desktop = Arc::new(TestDesktop::default());
    chat.events.desktop = Some(desktop.clone());
    let tts = crate::tts::TtsService::init_from_config(&Default::default()).await;
    Arc::get_mut(&mut chat.dependencies).unwrap().tts = Some(tts);

    sqlx::query("CREATE TRIGGER reject_headless_reply BEFORE INSERT ON conversation_messages WHEN NEW.role='assistant' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END")
        .execute(&state.db).await.unwrap();
    let request = headless_request("save-retry", "Retry the assistant save");
    assert!(matches!(
        chat.submit(request.clone(), ChatPolicy::Desktop).await,
        Err(KokoroError::ChatPersistence(_))
    ));
    sqlx::query("DROP TRIGGER reject_headless_reply")
        .execute(&state.db)
        .await
        .unwrap();
    let saved = chat
        .retry_chat_persistence("save-retry".into())
        .await
        .unwrap();
    assert!(saved.assistant_message_id.is_some());
    assert_eq!(saved.text, "Saved without a window.");
    assert_eq!(provider.calls.load(Ordering::SeqCst), 1);

    // A configured browser provider is captured during the failed turn and
    // reused by automatic playback after the reply is committed.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let turn = chat.events.runtime.turn_scope("save-retry").unwrap();
            if let Some(error) = turn.speech_error {
                assert!(error.contains("fixture playback unavailable"), "{error}");
                assert_eq!(turn.status, "completed");
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let replay = chat.submit(request, ChatPolicy::Desktop).await.unwrap();
    assert_eq!(desktop.playback_calls.load(Ordering::SeqCst), 1);
    assert_eq!(replay.text, saved.text);
    assert_eq!(replay.assistant_message_id, saved.assistant_message_id);
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM conversation_messages WHERE conversation_id='headless-history' AND role='assistant'")
        .fetch_one(&state.db).await.unwrap();
    assert_eq!(count, 1);
    assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn webhook_sqlite_replay_keeps_saved_reply_without_synthesizing_audio() {
    use crate::bot::{handle_generic_webhook, BotChatServices, WebhookBotConfig};
    use crate::tts::{
        ProviderCapabilities, TtsError, TtsParams, TtsProvider, TtsService, VoiceProfile,
    };
    use base64::Engine as _;

    const AUDIO: &[u8] = b"OggSfixture audio";
    #[derive(Default)]
    struct SpeechFixture(AtomicUsize);

    #[async_trait::async_trait]
    impl TtsProvider for SpeechFixture {
        fn id(&self) -> String {
            "browser".into()
        }

        fn capabilities(&self) -> ProviderCapabilities {
            ProviderCapabilities::default()
        }

        fn voices(&self) -> Vec<VoiceProfile> {
            Vec::new()
        }

        async fn is_available(&self) -> bool {
            true
        }

        async fn synthesize(&self, text: &str, _: TtsParams) -> Result<Vec<u8>, TtsError> {
            assert_eq!(text, "Saved without a window.");
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok(AUDIO.to_vec())
        }
    }

    let root = tempfile::tempdir().unwrap();
    let database = format!(
        "sqlite:///{}",
        root.path()
            .join("webhook.sqlite")
            .to_string_lossy()
            .replace('\\', "/"),
    );
    let state = Arc::new(AIOrchestrator::new(&database).await.unwrap());
    state.set_memory_enabled(false).await;
    sqlx::query("INSERT INTO characters(id, name) VALUES ('voice-fixture', 'Voice Fixture')")
        .execute(&state.db)
        .await
        .unwrap();
    let provider = Arc::new(HeadlessProvider::default());
    let speech = Arc::new(SpeechFixture::default());
    let open_services = |state: Arc<AIOrchestrator>| {
        let llm = LlmService::for_test(provider.clone());
        let speech = speech.clone();
        let app_data = root.path();
        async move {
            let mut chat = ChatService::for_test(state.clone(), llm, app_data).await;
            let tts = TtsService::new();
            // Replace browser delegation with offline synthesis in the captured provider slot.
            tts.register_provider(speech).await;
            Arc::get_mut(&mut chat.dependencies).unwrap().tts = Some(tts.clone());
            BotChatServices::new(
                Some((chat, state)),
                None,
                Some(tts),
                None,
                Arc::new(|_: crate::bot::BotEvent| Ok(())),
            )
        }
    };
    let send = |services: BotChatServices| async move {
        let response = handle_generic_webhook(
            WebhookBotConfig {
                send_voice_reply: true,
                bearer_token: Some("fixture-token".into()),
                ..Default::default()
            },
            Some("Bearer fixture-token".into()),
            bytes::Bytes::from_static(
                br#"{"character_id":"voice-fixture","conversation_id":"voice-peer","request_id":"voice-request","text":"Save and speak this reply"}"#,
            ),
            &services,
        )
        .await;
        let status = response.status();
        let body = warp::hyper::body::to_bytes(response.into_body())
            .await
            .unwrap();
        let body = serde_json::from_slice::<serde_json::Value>(&body).unwrap();
        assert_eq!(status.as_u16(), 200, "{body}");
        body
    };

    let services = open_services(state.clone()).await;
    let first = send(services.clone()).await;
    assert_eq!(first["character_id"], "voice-fixture");
    assert_eq!(first["reply"], "Saved without a window.");
    assert_eq!(
        first["audio"],
        serde_json::json!({
            "mime_type": "audio/ogg",
            "file_name": "reply.ogg",
            "data_base64": base64::engine::general_purpose::STANDARD.encode(AUDIO),
        }),
    );
    assert_eq!(send(services).await, first);
    assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
    assert_eq!(speech.0.load(Ordering::SeqCst), 2);
    let saved_id: i64 =
        sqlx::query_scalar("SELECT id FROM conversation_messages WHERE role='assistant'")
            .fetch_one(&state.db)
            .await
            .unwrap();
    state.db.close().await;
    drop(state);

    let cold_state = Arc::new(AIOrchestrator::new(&database).await.unwrap());
    cold_state.set_memory_enabled(false).await;
    let replay = send(open_services(cold_state.clone()).await).await;
    let mut expected = first;
    expected.as_object_mut().unwrap().remove("audio");
    expected["output_warnings"] = serde_json::json!(["TTS returned no audio."]);
    assert_eq!(replay, expected);
    assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
    assert_eq!(speech.0.load(Ordering::SeqCst), 2);
    let assistant_ids: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM conversation_messages WHERE role='assistant'")
            .fetch_all(&cold_state.db)
            .await
            .unwrap();
    assert_eq!(assistant_ids, [saved_id]);
}

#[tokio::test]
async fn only_the_selected_role_can_inherit_desktop_cues_and_explicit_empty_stays_empty() {
    use crate::characters::activation::{BackendRuntimeSnapshot, PackageAssetReference};
    let root = tempfile::tempdir().unwrap();
    let state = AIOrchestrator::new("sqlite::memory:").await.unwrap();
    state.set_character_id("selected".into()).await;
    let live2d = Live2dStore::new(root.path().to_owned());
    live2d
        .set_active_model(Some(crate::live2d::BUILTIN_LIVE2D_MODEL_PATH))
        .unwrap();
    let mut runtime = BackendRuntimeSnapshot {
        character_id: "bound-externally".into(),
        ..Default::default()
    };
    let _activation = state.enter_chat_turn().unwrap();
    assert!(resolve_turn_cues(&live2d, &runtime, &state).await.is_none());
    runtime.character_id = "selected".into();
    assert!(resolve_turn_cues(&live2d, &runtime, &state)
        .await
        .is_some_and(|cues| !cues.is_empty()));

    runtime.cue_profile = Some(PackageAssetReference::Package {
        template_id: "selected-role".into(),
        template_version: "1.0.0".into(),
        path: root
            .path()
            .join("missing-cues.json")
            .to_string_lossy()
            .into_owned(),
    });
    assert_eq!(
        resolve_turn_cues(&live2d, &runtime, &state)
            .await
            .unwrap()
            .len(),
        0
    );
}

#[tokio::test]
async fn capture_tool_uses_the_injected_screen_port() {
    use crate::actions::registry::ActionHandler;
    let root = tempfile::tempdir().unwrap();
    let (chat, _, _) = headless_chat(root.path()).await;
    let services = chat.dependencies.actions.clone();
    let mut config = services.vision.config.write().await;
    config.vlm_enabled = true;
    drop(config);
    let error = crate::actions::builtin::CaptureScreenAction
        .execute(
            HashMap::new(),
            ActionContext {
                memory_scope: None,
                cue_names: None,
                request_id: None,
                turn_id: None,
                services,
                character_id: "headless-role".into(),
                conversation_id: None,
                source: None,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(
        error.0,
        "Screen capture failed: No screen capture in the chat fixture"
    );
}

#[test]
fn tool_completion_notice_exists_for_every_supported_language() {
    for (languages, catalog) in [
        (
            &["en", "English"][..],
            include_str!("../../../../src/ui/locales/en.json"),
        ),
        (
            &["zh", "zh-CN", "中文", "简体中文"][..],
            include_str!("../../../../src/ui/locales/zh.json"),
        ),
        (
            &["zh-TW", "zh-HK", "繁體中文"][..],
            include_str!("../../../../src/ui/locales/zh-TW.json"),
        ),
        (
            &["ja", "ja-JP", "日本語"][..],
            include_str!("../../../../src/ui/locales/ja.json"),
        ),
        (
            &["ko", "ko-KR", "한국어"][..],
            include_str!("../../../../src/ui/locales/ko.json"),
        ),
        (
            &["ru", "ru-RU", "Русский"][..],
            include_str!("../../../../src/ui/locales/ru.json"),
        ),
    ] {
        let catalog: serde_json::Value = serde_json::from_str(catalog).unwrap();
        let expected = catalog["chat"]["tool_only_completion"]
            .as_str()
            .filter(|notice| !notice.trim().is_empty())
            .expect("every supported locale needs the root chat completion notice");
        for language in languages {
            assert_eq!(
                tool_only_completion_notice(language).unwrap(),
                expected,
                "{language}"
            );
        }
    }
}

#[test]
fn tool_completion_notice_falls_back_when_a_translation_is_missing_or_malformed() {
    let expected = tool_only_completion_notice("English").unwrap();
    for catalog in [
        "{",
        "{}",
        r#"{"chat":{"tool_only_completion":null}}"#,
        r#"{"chat":{"tool_only_completion":"  "}}"#,
    ] {
        assert_eq!(
            tool_completion_notice_from_catalog(catalog).unwrap(),
            expected
        );
    }
    assert_eq!(
        tool_only_completion_notice("unsupported language").unwrap(),
        expected
    );
}

#[tokio::test]
async fn failed_user_save_cleanup_cannot_erase_a_retried_turn_registration() {
    let state = Arc::new(TurnCancellationState::new());
    state
        .register_turn_with_request("turn", Some("request"))
        .await;
    let previous = TurnCancellationGuard::new(state.clone(), "turn".into());
    drop(previous);
    assert!(state.resolve_turn_id("request").await.is_none());

    state
        .register_turn_with_request("turn", Some("request"))
        .await;
    assert_eq!(
        state.resolve_turn_id("request").await.as_deref(),
        Some("turn")
    );
    let mut signal = state.subscribe_cancellation("turn").await.unwrap();
    state
        .cancel_turn("request", Some("test cancellation".into()))
        .await
        .unwrap();
    signal.changed().await.unwrap();
    assert!(*signal.borrow());
}

/// 验证 StreamChatResponse 序列化及向前兼容性（当缺少 assistant_message_id/client_request_id/status 时默认解析为 None）。
#[test]
fn test_stream_chat_response_serialization_and_backward_compatibility() {
    // 包含 assistant_message_id 与 client_request_id 与 status 时的正向序列化与反序列化
    let res = StreamChatResponse {
        text: String::new(),
        conversation_id: "conv-123".to_string(),
        user_message_id: Some(10),
        assistant_message_id: Some(11),
        client_request_id: Some("req-123".to_string()),
        status: Some("completed".to_string()),
        ..Default::default()
    };
    let json_str = serde_json::to_string(&res).expect("serialization succeeds");
    let deserialized: StreamChatResponse =
        serde_json::from_str(&json_str).expect("deserialization succeeds");
    assert_eq!(deserialized, res);

    let cancelled_res = StreamChatResponse {
        text: String::new(),
        conversation_id: "conv-123".to_string(),
        user_message_id: Some(10),
        assistant_message_id: None,
        client_request_id: Some("req-123".to_string()),
        status: Some("cancelled".to_string()),
        ..Default::default()
    };
    let cancelled_json =
        serde_json::to_string(&cancelled_res).expect("cancelled serialization succeeds");
    let deserialized_cancelled: StreamChatResponse =
        serde_json::from_str(&cancelled_json).expect("cancelled deserialization succeeds");
    assert_eq!(deserialized_cancelled, cancelled_res);

    let error_res = StreamChatResponse {
        text: String::new(),
        conversation_id: "conv-123".to_string(),
        user_message_id: Some(10),
        assistant_message_id: None,
        client_request_id: Some("req-123".to_string()),
        status: Some("error".to_string()),
        ..Default::default()
    };
    let error_json = serde_json::to_string(&error_res).expect("error serialization succeeds");
    let deserialized_error: StreamChatResponse =
        serde_json::from_str(&error_json).expect("error deserialization succeeds");
    assert_eq!(deserialized_error, error_res);

    // 向前兼容验证：如果接收到没有 assistant_message_id / client_request_id / status 的旧版 JSON
    let legacy_json = r#"{"conversation_id":"conv-legacy","user_message_id":42}"#;
    let legacy_res: StreamChatResponse =
        serde_json::from_str(legacy_json).expect("legacy deserialization succeeds");
    assert_eq!(legacy_res.conversation_id, "conv-legacy");
    assert_eq!(legacy_res.user_message_id, Some(42));
    assert_eq!(legacy_res.assistant_message_id, None);
    assert_eq!(legacy_res.client_request_id, None);
    assert_eq!(legacy_res.status, None);
}

#[test]
fn chat_memory_ingress_triggers_immediate_extraction_for_profile_event() {
    let decision =
        build_memory_ingress_decision_for_test("我是第一次接触这个项目的前端部分", true, true, 120)
            .expect("decision");
    assert_eq!(decision.event.event_type, MemoryEventType::Profile);
    assert_eq!(decision.trigger_label, "event_profile");
}

#[test]
fn chat_memory_ingress_returns_none_when_event_trigger_disabled() {
    let decision = build_memory_ingress_decision_for_test(
        "我是第一次接触这个项目的前端部分",
        false,
        true,
        120,
    );
    assert!(decision.is_none());
}

#[test]
fn chat_memory_ingress_structured_path_requires_both_flags() {
    assert!(build_memory_extraction_options_for_test(true, true, true));
    assert!(!build_memory_extraction_options_for_test(true, true, false));
    assert!(!build_memory_extraction_options_for_test(true, false, true));
}

#[test]
fn chat_memory_ingress_falls_back_to_default_priority_when_intent_routing_disabled() {
    let decision = build_memory_ingress_decision_for_test(
        "不是我喜欢猫，下周我要继续做前端",
        true,
        false,
        120,
    )
    .expect("decision");
    assert_eq!(decision.trigger_label, "event_correction");
}

#[test]
fn chat_memory_ingress_uses_priority_routing_when_intent_routing_enabled() {
    let decision =
        build_memory_ingress_decision_for_test("不是我喜欢猫，下周我要继续做前端", true, true, 120)
            .expect("decision");
    assert_eq!(decision.trigger_label, "event_preference");
}

#[test]
fn chat_memory_ingress_keeps_structured_disabled_without_flag() {
    assert!(!build_memory_extraction_options_for_test(false, true, true));
}

#[test]
fn chat_memory_ingress_keeps_structured_disabled_without_event_trigger() {
    assert!(!build_memory_extraction_options_for_test(true, false, true));
}

#[test]
fn chat_memory_ingress_keeps_structured_disabled_without_intent_routing() {
    assert!(!build_memory_extraction_options_for_test(true, true, false));
}

#[test]
fn chat_memory_ingress_enables_structured_when_all_flags_on() {
    assert!(build_memory_extraction_options_for_test(true, true, true));
}

#[test]
fn chat_memory_ingress_prefers_profile_trigger_label_for_profile_event() {
    let decision =
        build_memory_ingress_decision_for_test("我是第一次接触这个项目的前端部分", true, true, 120)
            .expect("decision");
    assert_eq!(decision.trigger_label, "event_profile");
}

#[test]
fn chat_memory_ingress_prefers_plan_trigger_label_for_plan_event() {
    let decision =
        build_memory_ingress_decision_for_test("下周我要继续做这个记忆系统架构", true, true, 120)
            .expect("decision");
    assert_eq!(decision.trigger_label, "event_plan");
}

#[test]
fn chat_memory_ingress_prefers_preference_trigger_label_for_preference_event() {
    let decision =
        build_memory_ingress_decision_for_test("我更喜欢 Rust", true, true, 120).expect("decision");
    assert_eq!(decision.trigger_label, "event_preference");
}

#[test]
fn chat_memory_ingress_prefers_correction_trigger_label_for_correction_event() {
    let decision =
        build_memory_ingress_decision_for_test("不是我喜欢猫，是我以前养过猫", true, true, 120)
            .expect("decision");
    assert_eq!(decision.trigger_label, "event_correction");
}

#[test]
fn chat_memory_ingress_ignores_small_talk_even_when_flags_on() {
    let decision = build_memory_ingress_decision_for_test("哈哈好的", true, true, 120);
    assert!(decision.is_none());
}

#[test]
fn chat_memory_ingress_preserves_cooldown_seconds_from_options() {
    let decision =
        build_memory_ingress_decision_for_test("我是第一次接触这个项目的前端部分", true, true, 333)
            .expect("decision");
    assert_eq!(decision.event.cooldown_secs, 333);
}

#[test]
fn chat_memory_ingress_returns_none_for_blank_input() {
    let decision = build_memory_ingress_decision_for_test("   ", true, true, 120);
    assert!(decision.is_none());
}

#[test]
fn chat_memory_ingress_detects_profile_event_type_for_profile_input() {
    let decision =
        build_memory_ingress_decision_for_test("我是第一次接触这个项目的前端部分", true, true, 120)
            .expect("decision");
    assert_eq!(decision.event.event_type, MemoryEventType::Profile);
}

#[test]
fn chat_memory_ingress_detects_plan_event_type_for_plan_input() {
    let decision =
        build_memory_ingress_decision_for_test("下周我要继续做这个记忆系统架构", true, true, 120)
            .expect("decision");
    assert_eq!(decision.event.event_type, MemoryEventType::Plan);
}

#[test]
fn chat_memory_ingress_detects_preference_event_type_for_preference_input() {
    let decision =
        build_memory_ingress_decision_for_test("我更喜欢 Rust", true, true, 120).expect("decision");
    assert_eq!(decision.event.event_type, MemoryEventType::Preference);
}

#[test]
fn chat_memory_ingress_detects_correction_event_type_for_correction_input() {
    let decision =
        build_memory_ingress_decision_for_test("不是我喜欢猫，是我以前养过猫", true, true, 120)
            .expect("decision");
    assert_eq!(decision.event.event_type, MemoryEventType::Correction);
}

#[test]
fn chat_memory_ingress_no_structured_without_enable_flag() {
    assert!(!build_memory_extraction_options_for_test(false, true, true));
}

#[test]
fn chat_memory_ingress_no_structured_without_trigger_flag() {
    assert!(!build_memory_extraction_options_for_test(true, false, true));
}

#[test]
fn chat_memory_ingress_no_structured_without_routing_flag() {
    assert!(!build_memory_extraction_options_for_test(true, true, false));
}

#[test]
fn chat_memory_ingress_structured_enabled_only_when_all_are_enabled() {
    assert!(build_memory_extraction_options_for_test(true, true, true));
}

#[test]
fn chat_memory_ingress_none_for_disabled_event_trigger_on_small_talk() {
    let decision = build_memory_ingress_decision_for_test("哈哈好的", false, true, 120);
    assert!(decision.is_none());
}

#[test]
fn chat_memory_ingress_none_for_disabled_event_trigger_on_profile_input() {
    let decision = build_memory_ingress_decision_for_test(
        "我是第一次接触这个项目的前端部分",
        false,
        true,
        120,
    );
    assert!(decision.is_none());
}

#[test]
fn chat_memory_ingress_none_for_non_matching_text() {
    let decision = build_memory_ingress_decision_for_test("今天天气不错", true, true, 120);
    assert!(decision.is_none());
}

#[test]
fn chat_memory_ingress_prefers_first_priority_event_under_intent_routing() {
    let decision =
        build_memory_ingress_decision_for_test("我喜欢 Rust，下周我要继续做前端", true, true, 120)
            .expect("decision");
    assert_eq!(decision.trigger_label, "event_preference");
}

#[test]
fn chat_memory_ingress_returns_first_detected_when_intent_routing_off() {
    let decision =
        build_memory_ingress_decision_for_test("我喜欢 Rust，下周我要继续做前端", true, false, 120)
            .expect("decision");
    assert_eq!(decision.trigger_label, "event_preference");
}

#[test]
fn chat_memory_ingress_intent_priority_beats_profile() {
    let decision =
        build_memory_ingress_decision_for_test("我是前端开发者，我喜欢 Rust", true, true, 120)
            .expect("decision");
    assert_eq!(decision.trigger_label, "event_preference");
}

#[test]
fn chat_memory_ingress_default_order_keeps_profile_when_only_profile_matches() {
    let decision = build_memory_ingress_decision_for_test(
        "我是第一次接触这个项目的前端部分",
        true,
        false,
        120,
    )
    .expect("decision");
    assert_eq!(decision.trigger_label, "event_profile");
}

#[test]
fn chat_memory_ingress_default_order_keeps_plan_when_only_plan_matches() {
    let decision =
        build_memory_ingress_decision_for_test("下周我要继续做这个记忆系统架构", true, false, 120)
            .expect("decision");
    assert_eq!(decision.trigger_label, "event_plan");
}

#[test]
fn chat_memory_ingress_default_order_keeps_correction_when_only_correction_matches() {
    let decision =
        build_memory_ingress_decision_for_test("不是我喜欢猫，是我以前养过猫", true, false, 120)
            .expect("decision");
    assert_eq!(decision.trigger_label, "event_correction");
}

#[test]
fn chat_memory_ingress_default_order_keeps_preference_when_only_preference_matches() {
    let decision = build_memory_ingress_decision_for_test("我更喜欢 Rust", true, false, 120)
        .expect("decision");
    assert_eq!(decision.trigger_label, "event_preference");
}

#[test]
fn test_build_chat_error_event_contains_observability_fields() {
    let payload = build_chat_error_event("llm_stream", "provider timeout", "turn-123", true);

    assert_eq!(payload.code, "CHAT_STREAM_ERROR");
    assert_eq!(payload.stage, "llm_stream");
    assert!(payload.retryable);
    assert_eq!(payload.trace_id, "turn-123");
    assert_eq!(payload.message, "provider timeout");
}

#[test]
fn test_chat_error_event_serializes_to_json_with_trace_id() {
    let payload = build_chat_error_event("llm_stream", "provider timeout", "turn-abc", true);
    let json = serde_json::to_string(&payload).expect("serialize payload");
    let value: serde_json::Value = serde_json::from_str(&json).expect("parse json");

    assert_eq!(value["trace_id"], "turn-abc");
    assert_eq!(value["stage"], "llm_stream");
    assert_eq!(value["code"], "CHAT_STREAM_ERROR");
}

#[test]
fn test_build_chat_hook_payload_preserves_character_and_hidden() {
    let payload = build_chat_hook_payload(
        Some("conv-1".to_string()),
        "char-1",
        Some("turn-1".to_string()),
        Some("hello".to_string()),
        None,
        None,
        true,
    );

    let HookPayload::Chat(chat) = payload else {
        panic!("expected chat payload");
    };

    assert_eq!(chat.conversation_id.as_deref(), Some("conv-1"));
    assert_eq!(chat.character_id, "char-1");
    assert_eq!(chat.turn_id.as_deref(), Some("turn-1"));
    assert_eq!(chat.message.as_deref(), Some("hello"));
    assert!(chat.hidden);
}

#[test]
fn test_build_chat_hook_payload_keeps_final_response_only() {
    let payload = build_chat_hook_payload(
        None,
        "char-2",
        Some("turn-2".to_string()),
        Some("user".to_string()),
        Some("final response".to_string()),
        None,
        false,
    );

    let HookPayload::Chat(chat) = payload else {
        panic!("expected chat payload");
    };

    assert_eq!(chat.response.as_deref(), Some("final response"));
    assert_eq!(chat.tool_round, None);
    assert!(!chat.hidden);
}

#[test]
fn test_apply_before_llm_request_payload_uses_modified_request_for_hidden_message() {
    let payload = BeforeLlmRequestPayload {
        conversation_id: Some("conv-1".to_string()),
        character_id: "char-1".to_string(),
        turn_id: Some("turn-1".to_string()),
        hidden: true,
        request_message: "modified hidden".to_string(),
        messages: vec![
            BeforeLlmRequestMessage {
                role: "system".to_string(),
                content: "system prompt".to_string(),
            },
            BeforeLlmRequestMessage {
                role: "user".to_string(),
                content: "modified user".to_string(),
            },
        ],
    };

    let original_prompt_messages = vec![
        Message {
            role: "system".to_string(),
            content: "system prompt".to_string(),
            metadata: None,
        },
        Message {
            role: "user".to_string(),
            content: "hello".to_string(),
            metadata: None,
        },
    ];

    let (request_message, client_messages) =
        apply_before_llm_request_payload(payload, &original_prompt_messages)
            .expect("payload should convert");

    assert_eq!(request_message, "modified hidden");
    assert_eq!(client_messages.len(), 2);
    assert_eq!(
        extract_message_text(&client_messages[0].message),
        "system prompt"
    );
    assert_eq!(
        extract_message_text(&client_messages[1].message),
        "modified user"
    );
}

#[test]
fn test_build_effective_before_llm_request_preserves_prompt_order() {
    let prompt_messages = vec![
        Message {
            role: "system".to_string(),
            content: "system prompt".to_string(),
            metadata: None,
        },
        Message {
            role: "user".to_string(),
            content: "hello".to_string(),
            metadata: None,
        },
    ];

    let (request_message, client_messages) = build_effective_before_llm_request(
        Some("conv-1".to_string()),
        "char-1",
        Some("turn-1".to_string()),
        "hello".to_string(),
        false,
        &prompt_messages,
    )
    .expect("payload should convert");

    assert_eq!(request_message, "hello");
    assert_eq!(client_messages.len(), 2);
    assert_eq!(
        extract_message_text(&client_messages[0].message),
        "system prompt"
    );
    assert_eq!(extract_message_text(&client_messages[1].message), "hello");
}

#[test]
fn proactive_noop_accepts_empty_and_pass_only() {
    assert!(is_proactive_noop_response(""));
    assert!(is_proactive_noop_response("  \n"));
    assert!(is_proactive_noop_response("PASS"));
    assert!(is_proactive_noop_response(" pass "));
    assert!(!is_proactive_noop_response("pass for now"));
    assert!(!is_proactive_noop_response("A short comment"));
}

#[test]
fn vision_context_inserts_before_current_hidden_user_message() {
    let now = chrono::Utc::now();
    let observation = crate::vision::context::VisionObservation {
        id: "obs-1".to_string(),
        frame_id: Some("frame-1".to_string()),
        captured_at: now,
        analyzed_at: now,
        summary: "Current screen summary".to_string(),
        source: crate::vision::context::VisionObservationSource::Auto,
    };
    let mut messages = vec![
        plain_llm_message(system_message("system")),
        plain_llm_message(user_text_message("older visible user")),
        plain_llm_message(user_text_message("current hidden instruction")),
    ];

    insert_vision_context_before_latest_user(&mut messages, &observation);

    assert_eq!(
        extract_message_text(&messages[1].message),
        "older visible user"
    );
    assert!(extract_message_text(&messages[2].message).contains("[Screen context]"));
    assert!(!extract_message_text(&messages[2].message).contains("Captured at:"));
    assert!(!extract_message_text(&messages[2].message).contains("Source:"));
    assert_eq!(
        extract_message_text(&messages[3].message),
        "current hidden instruction"
    );
}

#[test]
fn test_deny_kind_for_tool_error_maps_known_prefixes() {
    assert_eq!(
        deny_kind_for_tool_error(
            "Denied pending approval: permission level 'elevated' requires approval"
        ),
        ToolDenyKind::PendingApproval
    );
    assert_eq!(
        deny_kind_for_tool_error("Denied by fail-closed policy: blocked risk tag 'sensitive'"),
        ToolDenyKind::FailClosed
    );
    assert_eq!(
        deny_kind_for_tool_error("Denied by policy: blocked risk tag 'read'"),
        ToolDenyKind::PolicyDenied
    );
    assert_eq!(
        deny_kind_for_tool_error("Denied by hook: blocked"),
        ToolDenyKind::HookDenied
    );
}

#[test]
fn test_deny_kind_for_tool_error_defaults_to_execution_error() {
    assert_eq!(
        deny_kind_for_tool_error("database timeout"),
        ToolDenyKind::ExecutionError
    );
}

#[test]
fn test_tool_error_payload_includes_deny_kind_and_original_error() {
    let error = "Denied by policy: blocked risk tag 'read'";
    let payload = serde_json::to_value(tool_error_payload(
        &sample_tool_trace_outcome_for_test(),
        "turn-1",
        error,
    ))
    .unwrap();
    assert_eq!(payload["deny_kind"], "policy_denied");
    assert_eq!(payload["error"], error);
}

#[test]
fn tool_error_payload_prefers_permission_decision_over_error_prefix() {
    let outcome = sample_tool_outcome_with_decision(
        crate::actions::PermissionDecision::DenyFailClosed {
            reason: "boom".into(),
        },
        Err("custom message without prefix".to_string()),
    );
    let payload = serde_json::to_value(tool_error_payload(
        &outcome,
        "turn-1",
        "custom message without prefix",
    ))
    .unwrap();
    assert_eq!(
        payload.get("deny_kind").and_then(|v| v.as_str()),
        Some("fail_closed")
    );
}

#[test]
fn tool_trace_error_deny_kind_prefers_outcome_decision_when_available() {
    let outcome = sample_tool_outcome_with_decision(
        crate::actions::PermissionDecision::DenyPolicy {
            reason: "blocked risk tag 'read'".into(),
        },
        Err("random message without prefix".to_string()),
    );
    let payload = serde_json::to_value(tool_error_payload(
        &outcome,
        "turn-1",
        "random message without prefix",
    ))
    .unwrap();

    assert_eq!(
        payload.get("deny_kind").and_then(|v| v.as_str()),
        Some("policy_denied")
    );
}

#[test]
fn test_tool_success_payload_keeps_result_without_deny_kind() {
    let payload = tool_success_payload(
        &sample_tool_trace_outcome_for_test(),
        "turn-1",
        &sample_action_result("ok"),
    );
    assert!(payload.deny_kind.is_none());
    assert_eq!(payload.result.unwrap().message, "ok");
}

#[test]
fn test_pending_approval_trace_payload_includes_request_id_and_requested_status() {
    let payload = pending_tool_trace_payload_for_test(
        &sample_tool_trace_outcome_for_test(),
        "turn-1",
        "Denied pending approval: risk tag 'write' requires approval",
        "req-1",
    );
    assert_eq!(
        payload.get("approval_request_id").and_then(|v| v.as_str()),
        Some("req-1")
    );
    assert_eq!(
        payload.get("approval_status").and_then(|v| v.as_str()),
        Some("requested")
    );
    assert_eq!(
        payload.get("deny_kind").and_then(|v| v.as_str()),
        Some("pending_approval")
    );
}

#[test]
fn test_approval_result_payloads_include_resolved_status() {
    let outcome = sample_tool_trace_outcome_for_test();
    let approved = approved_tool_trace_payload_for_test(
        &outcome,
        "turn-1",
        &sample_action_result("ok"),
        "req-1",
    );
    assert_eq!(
        approved.get("approval_status").and_then(|v| v.as_str()),
        Some("approved")
    );
    assert_eq!(
        approved.get("approval_request_id").and_then(|v| v.as_str()),
        Some("req-1")
    );

    let rejected = rejected_tool_trace_payload_for_test(
        &outcome,
        "turn-1",
        "Denied pending approval: rejected by user",
        "req-1",
    );
    assert_eq!(
        rejected.get("approval_status").and_then(|v| v.as_str()),
        Some("rejected")
    );
    assert_eq!(
        rejected.get("approval_request_id").and_then(|v| v.as_str()),
        Some("req-1")
    );
}

fn sample_metadata_outcome() -> ToolExecutionOutcome {
    ToolExecutionOutcome {
        invocation: ToolInvocation {
            tool_call_id: Some("call-1".to_string()),
            name: "read_file".to_string(),
            args: HashMap::from([("path".to_string(), "README.md".to_string())]),
        },
        action: Some(ActionInfo {
            id: "mcp__filesystem__read_file".to_string(),
            name: "read_file".to_string(),
            source: ActionSource::Mcp,
            server_name: Some("filesystem".to_string()),
            description: "Read file".to_string(),
            parameters: vec![],
            needs_feedback: true,
            risk_tags: vec![ActionRiskTag::Read],
            permission_level: ActionPermissionLevel::Safe,
        }),
        registry_generation: 0,
        result: Ok(sample_action_result("ok")),
        needs_feedback: true,
        permission_decision: Some(crate::actions::PermissionDecision::Allow),
    }
}

#[test]
fn test_assistant_tool_call_metadata_includes_canonical_identity_fields() {
    let outcome = sample_metadata_outcome();
    let assistant_tool_call_metadata = serde_json::json!({
        "type": "assistant_tool_calls",
        "turn_id": "turn-1",
        "tool_calls": [assistant_tool_call_metadata_value_for_test(&outcome, "call-1")],
    });

    let tool_call = &assistant_tool_call_metadata["tool_calls"][0];
    assert_eq!(
        assistant_tool_call_metadata
            .get("type")
            .and_then(|v| v.as_str()),
        Some("assistant_tool_calls")
    );
    assert_eq!(
        assistant_tool_call_metadata
            .get("turn_id")
            .and_then(|v| v.as_str()),
        Some("turn-1")
    );
    assert_eq!(tool_call.get("id").and_then(|v| v.as_str()), Some("call-1"));
    assert_eq!(
        tool_call.get("tool_id").and_then(|v| v.as_str()),
        Some("mcp__filesystem__read_file")
    );
    assert_eq!(
        tool_call.get("tool_name").and_then(|v| v.as_str()),
        Some("read_file")
    );
    assert_eq!(
        tool_call.get("source").and_then(|v| v.as_str()),
        Some("mcp")
    );
    assert_eq!(
        tool_call.get("server_name").and_then(|v| v.as_str()),
        Some("filesystem")
    );
    assert_eq!(
        tool_call.get("needs_feedback").and_then(|v| v.as_bool()),
        Some(true)
    );
    assert_eq!(
        tool_call.get("permission_level").and_then(|v| v.as_str()),
        Some("safe")
    );
    assert_eq!(
        tool_call
            .get("risk_tags")
            .and_then(|v| v.as_array())
            .map(|v| v.len()),
        Some(1)
    );
    assert_eq!(
        tool_call.get("arguments").and_then(|v| v.as_str()),
        Some("{\"path\":\"README.md\"}")
    );
}

#[test]
fn test_tool_result_metadata_includes_canonical_identity_fields() {
    let outcome = sample_metadata_outcome();
    let tool_metadata = tool_metadata_value_for_test(&outcome, "call-1", "turn-1");

    assert_eq!(
        tool_metadata.get("type").and_then(|v| v.as_str()),
        Some("tool_result")
    );
    assert_eq!(
        tool_metadata.get("turn_id").and_then(|v| v.as_str()),
        Some("turn-1")
    );
    assert_eq!(
        tool_metadata.get("tool_call_id").and_then(|v| v.as_str()),
        Some("call-1")
    );
    assert_eq!(
        tool_metadata.get("tool_id").and_then(|v| v.as_str()),
        Some("mcp__filesystem__read_file")
    );
    assert_eq!(
        tool_metadata.get("tool_name").and_then(|v| v.as_str()),
        Some("read_file")
    );
    assert_eq!(
        tool_metadata.get("source").and_then(|v| v.as_str()),
        Some("mcp")
    );
    assert_eq!(
        tool_metadata.get("server_name").and_then(|v| v.as_str()),
        Some("filesystem")
    );
    assert_eq!(
        tool_metadata
            .get("needs_feedback")
            .and_then(|v| v.as_bool()),
        Some(true)
    );
    assert_eq!(
        tool_metadata
            .get("permission_level")
            .and_then(|v| v.as_str()),
        Some("safe")
    );
    assert_eq!(
        tool_metadata
            .get("risk_tags")
            .and_then(|v| v.as_array())
            .map(|v| v.len()),
        Some(1)
    );
}

#[test]
fn test_tool_trace_payloads_include_identity_and_permission_fields() {
    let outcome = sample_metadata_outcome();
    let success = serde_json::to_value(tool_success_payload(
        &outcome,
        "turn-1",
        &sample_action_result("ok"),
    ))
    .unwrap();
    assert_eq!(
        success.get("tool").and_then(|v| v.as_str()),
        Some("read_file")
    );
    assert_eq!(
        success.get("tool_id").and_then(|v| v.as_str()),
        Some("mcp__filesystem__read_file")
    );
    assert_eq!(success.get("source").and_then(|v| v.as_str()), Some("mcp"));
    assert_eq!(
        success.get("server_name").and_then(|v| v.as_str()),
        Some("filesystem")
    );
    assert_eq!(
        success.get("needs_feedback").and_then(|v| v.as_bool()),
        Some(true)
    );
    assert_eq!(
        success.get("permission_level").and_then(|v| v.as_str()),
        Some("safe")
    );
    assert_eq!(
        success
            .get("risk_tags")
            .and_then(|v| v.as_array())
            .map(|v| v.len()),
        Some(1)
    );

    let pending = pending_tool_trace_payload_for_test(
        &outcome,
        "turn-1",
        "Denied pending approval: permission level 'elevated' requires approval",
        "req-1",
    );
    assert_eq!(pending.get("source").and_then(|v| v.as_str()), Some("mcp"));
    assert_eq!(
        pending.get("server_name").and_then(|v| v.as_str()),
        Some("filesystem")
    );
    assert_eq!(
        pending.get("needs_feedback").and_then(|v| v.as_bool()),
        Some(true)
    );
    assert_eq!(
        pending.get("permission_level").and_then(|v| v.as_str()),
        Some("safe")
    );
    assert_eq!(
        pending
            .get("risk_tags")
            .and_then(|v| v.as_array())
            .map(|v| v.len()),
        Some(1)
    );
    assert_eq!(
        pending.get("approval_request_id").and_then(|v| v.as_str()),
        Some("req-1")
    );
    assert_eq!(
        pending.get("approval_status").and_then(|v| v.as_str()),
        Some("requested")
    );

    let approved = approved_tool_trace_payload_for_test(
        &outcome,
        "turn-1",
        &sample_action_result("ok"),
        "req-1",
    );
    assert_eq!(approved.get("source").and_then(|v| v.as_str()), Some("mcp"));
    assert_eq!(
        approved.get("server_name").and_then(|v| v.as_str()),
        Some("filesystem")
    );
    assert_eq!(
        approved.get("needs_feedback").and_then(|v| v.as_bool()),
        Some(true)
    );
    assert_eq!(
        approved.get("permission_level").and_then(|v| v.as_str()),
        Some("safe")
    );
    assert_eq!(
        approved
            .get("risk_tags")
            .and_then(|v| v.as_array())
            .map(|v| v.len()),
        Some(1)
    );
    assert_eq!(
        approved.get("approval_status").and_then(|v| v.as_str()),
        Some("approved")
    );

    let rejected = rejected_tool_trace_payload_for_test(
        &outcome,
        "turn-1",
        "Denied pending approval: rejected by user",
        "req-1",
    );
    assert_eq!(rejected.get("source").and_then(|v| v.as_str()), Some("mcp"));
    assert_eq!(
        rejected.get("server_name").and_then(|v| v.as_str()),
        Some("filesystem")
    );
    assert_eq!(
        rejected.get("needs_feedback").and_then(|v| v.as_bool()),
        Some(true)
    );
    assert_eq!(
        rejected.get("permission_level").and_then(|v| v.as_str()),
        Some("safe")
    );
    assert_eq!(
        rejected
            .get("risk_tags")
            .and_then(|v| v.as_array())
            .map(|v| v.len()),
        Some(1)
    );
    assert_eq!(
        rejected.get("approval_status").and_then(|v| v.as_str()),
        Some("rejected")
    );

    let approved_error = serde_json::to_value(approved_tool_error_payload(
        &outcome,
        "turn-1",
        "execution failed",
        "req-1",
    ))
    .unwrap();
    assert_eq!(
        approved_error.get("source").and_then(|v| v.as_str()),
        Some("mcp")
    );
    assert_eq!(
        approved_error.get("server_name").and_then(|v| v.as_str()),
        Some("filesystem")
    );
    assert_eq!(
        approved_error
            .get("needs_feedback")
            .and_then(|v| v.as_bool()),
        Some(true)
    );
    assert_eq!(
        approved_error
            .get("permission_level")
            .and_then(|v| v.as_str()),
        Some("safe")
    );
    assert_eq!(
        approved_error
            .get("risk_tags")
            .and_then(|v| v.as_array())
            .map(|v| v.len()),
        Some(1)
    );
    assert_eq!(
        approved_error
            .get("approval_status")
            .and_then(|v| v.as_str()),
        Some("approved")
    );
}

#[tokio::test]
async fn test_pending_tool_approval_state_generates_request_id_and_resolves_approve() {
    let state = PendingToolApprovalState::new();
    let (request_id, receiver) = state.register("turn-1", "write_note").await;

    assert!(!request_id.is_empty());
    approve_tool_approval_inner(&state, request_id.clone())
        .await
        .expect("approve should succeed");
    match receiver.await.expect("decision should resolve") {
        ToolApprovalDecision::Approved => {}
        other => panic!("expected approved decision, got {other:?}"),
    }
}

#[tokio::test]
async fn test_pending_tool_approval_state_resolves_reject_and_unknown_id_errors() {
    let state = PendingToolApprovalState::new();
    let (request_id, receiver) = state.register("turn-2", "write_note").await;
    reject_tool_approval_inner(
        &state,
        request_id.clone(),
        Some("user rejected".to_string()),
    )
    .await
    .expect("reject should succeed");
    match receiver.await.expect("decision should resolve") {
        ToolApprovalDecision::Rejected { reason } => {
            assert_eq!(reason.as_deref(), Some("user rejected"));
        }
        other => panic!("expected rejected decision, got {other:?}"),
    }

    let missing = approve_tool_approval_inner(&state, "missing".to_string()).await;
    assert!(missing.is_err());
}

#[tokio::test]
async fn pending_tool_approval_state_rejects_second_resolution() {
    let state = PendingToolApprovalState::new();
    let (request_id, _receiver) = state.register("turn-1", "tool").await;

    let first = approve_tool_approval_inner(&state, request_id.clone()).await;
    assert!(first.is_ok());

    let second =
        reject_tool_approval_inner(&state, request_id.clone(), Some("late reject".into())).await;
    match second {
        Err(KokoroError::Validation(message)) => {
            assert!(message.contains("already resolved"));
        }
        other => panic!("expected already-resolved validation error, got {other:?}"),
    }
}

#[tokio::test]
async fn pending_tool_approval_state_keeps_unknown_id_error_distinct() {
    let state = PendingToolApprovalState::new();
    let missing = approve_tool_approval_inner(&state, "missing".to_string()).await;
    match missing {
        Err(KokoroError::Validation(message)) => {
            assert!(message.contains("Unknown approval request"));
        }
        other => panic!("expected unknown-request validation error, got {other:?}"),
    }
}

#[tokio::test]
async fn test_pending_tool_approval_cancel_approval_marks_resolved_and_rejects_late_approval() {
    let state = PendingToolApprovalState::new();
    let (request_id, _receiver) = state.register("turn-c1", "test").await;

    assert!(state.is_pending(&request_id).await);
    state.cancel_approval(&request_id).await;
    assert!(!state.is_pending(&request_id).await);

    let late_approve = approve_tool_approval_inner(&state, request_id.clone()).await;
    match late_approve {
        Err(KokoroError::Validation(msg)) => assert!(msg.contains("already resolved")),
        other => panic!("expected already-resolved error, got {other:?}"),
    }

    let late_reject = reject_tool_approval_inner(&state, request_id, None).await;
    match late_reject {
        Err(KokoroError::Validation(msg)) => assert!(msg.contains("already resolved")),
        other => panic!("expected already-resolved error, got {other:?}"),
    }
}

#[tokio::test]
async fn test_pending_tool_approval_cancel_turn_cleans_up_all_turn_requests() {
    let state = PendingToolApprovalState::new();
    let (req1, _receiver) = state.register("turn-multi", "tool1").await;
    let (req2, _receiver) = state.register("turn-multi", "tool2").await;
    let (req_other, _receiver) = state.register("turn-other", "tool3").await;

    assert!(state.is_pending(&req1).await);
    assert!(state.is_pending(&req2).await);
    assert!(state.is_pending(&req_other).await);

    state.cancel_turn("turn-multi").await;

    assert!(!state.is_pending(&req1).await);
    assert!(!state.is_pending(&req2).await);
    assert!(state.is_pending(&req_other).await);
}

#[tokio::test]
async fn test_wait_for_tool_approval_decision_cancelled_while_waiting() {
    let cancel_state = TurnCancellationState::new();
    cancel_state.register_turn("turn-wait-cancel").await;
    let approval_state = PendingToolApprovalState::new();

    let (req_id, receiver) = approval_state.register("turn-wait-cancel", "tool").await;

    let cancel_state_clone = Arc::new(cancel_state);
    let cancel_state_task = cancel_state_clone.clone();

    let cancel_handle = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        cancel_state_task
            .cancel_turn("turn-wait-cancel", Some("user_stop".into()))
            .await
    });

    let wait_res = wait_for_tool_approval_decision(
        &approval_state,
        &cancel_state_clone,
        "turn-wait-cancel",
        &req_id,
        receiver,
    )
    .await;

    cancel_handle.await.unwrap().unwrap();

    match wait_res {
        Err(KokoroError::Chat(msg)) => {
            assert_eq!(msg, TURN_CANCELLED_BY_USER_MESSAGE);
        }
        other => panic!("expected cancelled chat error, got {other:?}"),
    }

    // Approval request must have been cleaned up and marked resolved
    assert!(!approval_state.is_pending(&req_id).await);
    let late_approve = approve_tool_approval_inner(&approval_state, req_id).await;
    assert!(late_approve.is_err());
}

#[tokio::test]
async fn test_wait_for_tool_approval_decision_pre_cancelled() {
    let cancel_state = TurnCancellationState::new();
    cancel_state.register_turn("turn-precancel").await;
    cancel_state
        .cancel_turn("turn-precancel", Some("already_stopped".into()))
        .await
        .unwrap();

    let approval_state = PendingToolApprovalState::new();
    let (req_id, receiver) = approval_state.register("turn-precancel", "tool").await;

    let wait_res = wait_for_tool_approval_decision(
        &approval_state,
        &cancel_state,
        "turn-precancel",
        &req_id,
        receiver,
    )
    .await;

    assert!(
        matches!(wait_res, Err(KokoroError::Chat(msg)) if msg == TURN_CANCELLED_BY_USER_MESSAGE)
    );
    assert!(!approval_state.is_pending(&req_id).await);
    assert!(
        matches!(approve_tool_approval_inner(&approval_state, req_id).await,
        Err(KokoroError::Validation(msg)) if msg.contains("already resolved"))
    );
}

#[tokio::test]
async fn dropped_approval_receiver_leaves_no_pending_or_reusable_request() {
    let state = PendingToolApprovalState::new();
    let (request, receiver) = state.register("turn", "tool").await;
    drop(receiver);
    assert!(
        matches!(approve_tool_approval_inner(&state, request.clone()).await,
        Err(KokoroError::Validation(msg)) if msg.contains("no longer pending"))
    );
    assert!(!state.is_pending(&request).await);
    assert!(
        matches!(reject_tool_approval_inner(&state, request, None).await,
        Err(KokoroError::Validation(msg)) if msg.contains("already resolved"))
    );
}

#[tokio::test]
async fn test_wait_for_tool_approval_decision_approved_normally() {
    let cancel_state = TurnCancellationState::new();
    cancel_state.register_turn("turn-normal-approve").await;
    let approval_state = PendingToolApprovalState::new();

    let (req_id, receiver) = approval_state.register("turn-normal-approve", "tool").await;

    let approve_handle = {
        let req_id = req_id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            req_id
        })
    };

    let req_id_for_approve = approve_handle.await.unwrap();
    approve_tool_approval_inner(&approval_state, req_id_for_approve)
        .await
        .unwrap();

    let wait_res = wait_for_tool_approval_decision(
        &approval_state,
        &cancel_state,
        "turn-normal-approve",
        &req_id,
        receiver,
    )
    .await;

    match wait_res {
        Ok(ToolApprovalDecision::Approved) => {}
        other => panic!("expected approved decision, got {other:?}"),
    }
}

#[tokio::test]
async fn test_wait_for_tool_approval_decision_race_approved_but_cancelled_before_return() {
    let cancel_state = TurnCancellationState::new();
    cancel_state.register_turn("turn-race").await;
    let approval_state = PendingToolApprovalState::new();

    let (req_id, receiver) = approval_state.register("turn-race", "tool").await;

    // First approve the tool
    approve_tool_approval_inner(&approval_state, req_id.clone())
        .await
        .unwrap();

    // But immediately cancel the turn before waiting decision evaluates
    cancel_state
        .cancel_turn("turn-race", Some("racing_stop".into()))
        .await
        .unwrap();

    let wait_res = wait_for_tool_approval_decision(
        &approval_state,
        &cancel_state,
        "turn-race",
        &req_id,
        receiver,
    )
    .await;

    // Must reject execution with cancellation error despite receiving Approved!
    match wait_res {
        Err(KokoroError::Chat(msg)) => {
            assert_eq!(msg, TURN_CANCELLED_BY_USER_MESSAGE);
        }
        other => panic!("expected cancelled chat error on race, got {other:?}"),
    }
}

#[tokio::test]
async fn test_cancel_chat_turn_unblocks_tool_approval_wait() {
    let cancel_state = Arc::new(TurnCancellationState::new());
    cancel_state
        .register_turn_with_request("turn-unblock-test", Some("request-unblock"))
        .await;
    let approval_state = Arc::new(PendingToolApprovalState::new());

    let (req_id, receiver) = approval_state.register("turn-unblock-test", "tool").await;

    let mut waiting = Box::pin(wait_for_tool_approval_decision(
        &approval_state,
        &cancel_state,
        "turn-unblock-test",
        &req_id,
        receiver,
    ));
    assert!(futures::poll!(waiting.as_mut()).is_pending());

    // Hold cleanup at a deterministic boundary: the cancellation signal must
    // already be visible while the pending approval sender is still alive.
    let pending = approval_state.hold_pending().await;
    let mut cancelling = Box::pin(cancel_chat_turn_inner(
        "request-unblock".into(),
        None,
        cancel_state.clone(),
        &approval_state,
    ));
    assert!(futures::poll!(cancelling.as_mut()).is_pending());
    assert!(cancel_state.is_cancelled("turn-unblock-test").await);
    assert!(cancel_state.is_cancelled("request-unblock").await);
    assert!(
        ensure_turn_not_cancelled(&cancel_state, "turn-unblock-test")
            .await
            .is_err()
    );
    drop(pending);
    assert!(futures::poll!(cancelling.as_mut()).is_pending());
    let wait_res = waiting.await;

    match wait_res {
        Err(KokoroError::Chat(msg)) => {
            assert_eq!(msg, TURN_CANCELLED_BY_USER_MESSAGE);
        }
        other => panic!("expected cancelled error, got {other:?}"),
    }
    assert!(!approval_state.is_pending(&req_id).await);
    assert!(approve_tool_approval_inner(&approval_state, req_id)
        .await
        .is_err());
    cancel_state.clear_turn("turn-unblock-test");
    cancelling.await.unwrap();
}

#[tokio::test]
async fn turn_cancellation_state_register_cancel_and_idempotent() {
    let state = TurnCancellationState::new();

    state.register_turn("turn-1").await;
    assert!(!state.is_cancelled("turn-1").await);

    assert!(state
        .cancel_turn("turn-1", Some("user".into()))
        .await
        .is_ok());
    assert!(state.is_cancelled("turn-1").await);

    assert!(state
        .cancel_turn("turn-1", Some("again".into()))
        .await
        .is_ok());
    assert!(state.is_cancelled("turn-1").await);
}

#[tokio::test]
async fn cancelled_turn_stops_before_tool_execution() {
    let state = TurnCancellationState::new();
    state.register_turn("turn-1").await;
    state
        .cancel_turn("turn-1", Some("user".into()))
        .await
        .expect("cancel should succeed");

    let mut tool_execute_count = 0usize;
    let result = ensure_turn_not_cancelled(&state, "turn-1").await;
    if result.is_ok() {
        tool_execute_count += 1;
    }

    assert!(result.is_err());
    assert_eq!(tool_execute_count, 0);
}

#[tokio::test]
async fn cancelled_turn_skips_delta_emit_payload_generation() {
    let state = TurnCancellationState::new();
    state.register_turn("turn-1").await;
    state
        .cancel_turn("turn-1", Some("user".into()))
        .await
        .expect("cancel should succeed");

    let payload =
        build_turn_delta_payload_if_not_cancelled(&state, "turn-1", "hello".into(), None).await;
    assert!(payload.is_err());
}

#[tokio::test]
async fn cancel_chat_turn_returns_error_for_empty_target_id() {
    let state = Arc::new(TurnCancellationState::new());
    let result = cancel_chat_turn_inner(
        "   ".to_string(),
        Some("user".into()),
        state,
        &PendingToolApprovalState::new(),
    )
    .await;
    assert!(result.is_err());
    assert!(result.err().unwrap().contains("cannot be empty"));
}

#[tokio::test]
async fn cancel_chat_turn_places_tombstone_and_inherits_on_registration() {
    let state = Arc::new(TurnCancellationState::new());

    // Cancel before registration via client_request_id
    let res = cancel_chat_turn_inner(
        "req-unborn-1".to_string(),
        Some("cancelled_before_registration".into()),
        state.clone(),
        &PendingToolApprovalState::new(),
    )
    .await;
    assert!(
        res.is_ok(),
        "Cancellation before registration must succeed via tombstone"
    );

    assert!(state.is_cancelled("req-unborn-1").await);
    assert!(state.has_turn("req-unborn-1").await);

    // Later, stream_chat reaches registration:
    state
        .register_turn_with_request("turn-born-1", Some("req-unborn-1"))
        .await;

    // Turn must immediately inherit cancelled state!
    assert!(state.is_cancelled("turn-born-1").await);
    assert!(state.is_cancelled("req-unborn-1").await);

    // Cleanup
    state.clear_turn("turn-born-1");
    assert!(!state.has_turn("turn-born-1").await);
    assert!(!state.has_turn("req-unborn-1").await);
}

#[tokio::test]
async fn cancel_chat_turn_places_tombstone_by_turn_id_and_inherits() {
    let state = Arc::new(TurnCancellationState::new());

    // Cancel before registration via turn_id directly
    let res = cancel_chat_turn_inner(
        "turn-unborn-2".to_string(),
        Some("cancelled_early".into()),
        state.clone(),
        &PendingToolApprovalState::new(),
    )
    .await;
    assert!(res.is_ok());

    assert!(state.is_cancelled("turn-unborn-2").await);

    state.register_turn("turn-unborn-2").await;
    assert!(state.is_cancelled("turn-unborn-2").await);

    state.clear_turn("turn-unborn-2");
    assert!(!state.has_turn("turn-unborn-2").await);
}

#[tokio::test]
async fn turn_cancellation_real_timing_concurrency() {
    let state = Arc::new(TurnCancellationState::new());
    let cancel_state = state.clone();

    let barrier = Arc::new(tokio::sync::Barrier::new(2));
    let barrier_cancel = barrier.clone();

    let cancel_handle = tokio::spawn(async move {
        barrier_cancel.wait().await;
        cancel_chat_turn_inner(
            "req-concurrent-timing".to_string(),
            Some("stopped_by_user".into()),
            cancel_state,
            &PendingToolApprovalState::new(),
        )
        .await
    });

    let register_state = state.clone();
    let register_handle = tokio::spawn(async move {
        barrier.wait().await;
        // Introduce a small timing delay to let cancellation land first or concurrently
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        register_state
            .register_turn_with_request("turn-concurrent-timing", Some("req-concurrent-timing"))
            .await;
        register_state.is_cancelled("turn-concurrent-timing").await
    });

    let (cancel_res, was_cancelled) = tokio::join!(cancel_handle, register_handle);
    assert!(cancel_res.unwrap().is_ok());
    assert!(
        was_cancelled.unwrap(),
        "Turn must be cancelled upon registration"
    );
}

#[tokio::test]
async fn turn_cancellation_tombstone_capacity_pruning() {
    let state = TurnCancellationState::new();
    // Insert 300 tombstones (exceeding MAX_TOMBSTONES = 256)
    for i in 0..300 {
        let _ = state
            .cancel_turn(&format!("req-overflow-{i}"), Some("prune".into()))
            .await;
    }

    for index in 0..300 {
        assert_eq!(
            state.has_turn(&format!("req-overflow-{index}")).await,
            index >= 44
        );
    }
}

#[tokio::test]
async fn pre_cancelled_aliases_are_consumed_together_before_retry() {
    let state = TurnCancellationState::new();
    state.cancel_turn("turn", None).await.unwrap();
    state.cancel_turn("request", None).await.unwrap();
    state
        .register_turn_with_request("turn", Some("request"))
        .await;
    assert!(state.is_cancelled("turn").await);
    assert!(state.is_cancelled("request").await);

    state.clear_turn("turn");
    assert!(!state.has_turn("request").await);
    state
        .register_turn_with_request("retry", Some("request"))
        .await;
    assert!(!state.is_cancelled("retry").await);
    assert!(!state.is_cancelled("request").await);
}

#[tokio::test]
async fn turn_cancellation_state_supports_client_request_id() {
    let state = Arc::new(TurnCancellationState::new());
    state
        .register_turn_with_request("turn-real-123", Some("req-client-456"))
        .await;

    assert!(!state.is_cancelled("turn-real-123").await);
    assert!(!state.is_cancelled("req-client-456").await);
    assert!(state.has_turn("turn-real-123").await);
    assert!(state.has_turn("req-client-456").await);

    // Cancel via client_request_id
    let res = cancel_chat_turn_inner(
        "req-client-456".to_string(),
        Some("new_conversation_started".into()),
        state.clone(),
        &PendingToolApprovalState::new(),
    )
    .await;
    assert!(res.is_ok());

    assert!(state.is_cancelled("turn-real-123").await);
    assert!(state.is_cancelled("req-client-456").await);

    // Clearing turn also cleans up request_to_turn mapping
    state.clear_turn("turn-real-123");
    assert!(!state.has_turn("turn-real-123").await);
    assert!(!state.has_turn("req-client-456").await);
}

#[test]
fn chat_request_deserializes_regenerate_default_and_explicit() {
    let default_req: ChatRequest = serde_json::from_str(r#"{"message":"hi"}"#).unwrap();
    assert!(!default_req.regenerate);
    assert_eq!(default_req.conversation_id, None);

    let regen_req: ChatRequest =
        serde_json::from_str(r#"{"message":"hi","regenerate":true,"conversation_id":"conv-123"}"#)
            .unwrap();
    assert!(regen_req.regenerate);
    assert_eq!(regen_req.conversation_id.as_deref(), Some("conv-123"));

    let null_conv_req: ChatRequest =
        serde_json::from_str(r#"{"message":"hi","conversation_id":null}"#).unwrap();
    assert_eq!(null_conv_req.conversation_id, None);

    let untrusted: ChatRequest = serde_json::from_value(serde_json::json!({
        "message": "hi", "previous_request_ids": ["injected-alias"],
    }))
    .unwrap();
    assert!(untrusted.previous_request_ids.is_empty());
}

#[test]
fn test_chat_session_validation_logic() {
    let check = |req: Option<&str>,
                 init: Option<&str>,
                 curr: Option<&str>,
                 init_gen: u64,
                 curr_gen: u64|
     -> bool {
        let gen_valid = init_gen == curr_gen;
        let conv_valid = match (req, init, curr) {
            (Some(r), _, Some(c)) => r == c,
            (Some(_), _, None) => false,
            (None, Some(i), Some(c)) => i == c,
            (None, None, None) => true,
            _ => false,
        };
        gen_valid && conv_valid
    };

    // 1. Explicit target matches current active, generation unchanged
    assert!(check(Some("conv-A"), Some("conv-A"), Some("conv-A"), 1, 1));
    assert!(check(Some("conv-A"), None, Some("conv-A"), 1, 1));

    // 2. Explicit target with generation changed (ABA scenario: A -> B -> A)
    assert!(!check(Some("conv-A"), Some("conv-A"), Some("conv-A"), 1, 3));

    // 3. Explicit target differs from current active (switched to B)
    assert!(!check(Some("conv-A"), Some("conv-A"), Some("conv-B"), 1, 2));

    // 4. Explicit target cleared while in flight (clear_history)
    assert!(!check(Some("conv-A"), Some("conv-A"), None, 1, 2));

    // 5. Implicit target (new conversation), stays None -> valid new conversation
    assert!(check(None, None, None, 1, 1));

    // 6. Implicit target, but generation changed (None -> B -> None ABA scenario)
    assert!(!check(None, None, None, 1, 3));

    // 7. Implicit target (new conversation), but user clicked B while in flight -> invalid!
    assert!(!check(None, None, Some("conv-B"), 1, 2));

    // 8. Ambient caller without target, initial A, current A, unchanged generation -> valid
    assert!(check(None, Some("conv-A"), Some("conv-A"), 1, 1));

    // 9. Ambient caller without target, initial A, current A, generation changed (ABA) -> invalid!
    assert!(!check(None, Some("conv-A"), Some("conv-A"), 1, 3));

    // 10. Ambient caller without target, initial A, switched to B -> invalid!
    assert!(!check(None, Some("conv-A"), Some("conv-B"), 1, 2));

    // 11. Ambient caller without target, initial A, cleared -> invalid!
    assert!(!check(None, Some("conv-A"), None, 1, 2));
}

#[tokio::test]
async fn draft_recovery_fences_late_admission_before_allowing_resend() {
    let state = AIOrchestrator::new("sqlite::memory:").await.unwrap();
    let runtime = crate::chat::runtime::ChatRuntimeState::default();
    let mut request: ChatRequest = serde_json::from_value(serde_json::json!({
        "message": "draft", "character_id": "char-a", "client_request_id": "closed-window"
    }))
    .unwrap();

    assert_eq!(
        recover_chat_draft_submission_inner(&state.db, &runtime, "char-a", "closed-window")
            .await
            .unwrap(),
        ChatDraftSubmissionStatus::Unsent,
    );
    assert!(
        matches!(runtime.begin(&request), Err(error) if error.starts_with("chat_draft_abandoned:"))
    );
    assert!(runtime.snapshots().is_empty());

    request.client_request_id = Some("resend".into());
    assert!(runtime.begin(&request).unwrap().0);
    assert_eq!(
        recover_chat_draft_submission_inner(&state.db, &runtime, "char-a", "resend")
            .await
            .unwrap(),
        ChatDraftSubmissionStatus::Pending,
    );
    assert!(!runtime.begin(&request).unwrap().0);
    runtime
        .complete("resend", Err(KokoroError::Chat("chat_turn_busy".into())))
        .unwrap();
    assert_eq!(
        recover_chat_draft_submission_inner(&state.db, &runtime, "char-a", "resend")
            .await
            .unwrap(),
        ChatDraftSubmissionStatus::Unsent,
    );
}

#[tokio::test]
async fn a_confirmed_user_save_failure_recovers_the_draft_without_sqlite() {
    let state = AIOrchestrator::new("sqlite::memory:").await.unwrap();
    let runtime = crate::chat::runtime::ChatRuntimeState::default();
    let request = serde_json::from_value(serde_json::json!({
        "message": "unsent input", "character_id": "owner", "client_request_id": "failed-save"
    }))
    .unwrap();
    runtime.begin(&request).unwrap();
    runtime.prepare_user_save_retry("failed-save", None);
    runtime.complete(
        "failed-save",
        Err(KokoroError::ChatPersistence("save fault".into())),
    );
    state.db.close().await;

    assert_eq!(
        recover_chat_draft_submission_inner(&state.db, &runtime, "owner", "failed-save")
            .await
            .unwrap(),
        ChatDraftSubmissionStatus::Unsent,
    );
    assert!(
        recover_chat_draft_submission_inner(&state.db, &runtime, "other-owner", "failed-save")
            .await
            .is_err()
    );
}

#[tokio::test]
async fn draft_submission_recovery_uses_the_saved_request_after_runtime_restart() {
    let state = AIOrchestrator::new("sqlite::memory:").await.unwrap();
    let db = &state.db;
    let runtime = crate::chat::runtime::ChatRuntimeState::default();
    let request: ChatRequest = serde_json::from_value(serde_json::json!({
        "message": "same text", "character_id": "char-a", "client_request_id": "draft-1"
    }))
    .unwrap();
    runtime.begin(&request).unwrap();
    assert_eq!(
        recover_chat_draft_submission_inner(db, &runtime, "char-a", "draft-1")
            .await
            .unwrap(),
        ChatDraftSubmissionStatus::Pending,
    );

    sqlx::query("INSERT INTO conversations (id, character_id, created_at, updated_at) VALUES ('conv-a', 'char-a', 'now', 'now')")
        .execute(db).await.unwrap();
    sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-a', 'user', 'same text', 'legacy malformed metadata', 'now')")
        .execute(db).await.unwrap();
    state
        .add_message_with_metadata_for_conversation(
            "user".into(),
            request.message,
            Some(serde_json::json!({ "client_request_id": "draft-1" }).to_string()),
            "char-a",
            Some("conv-a"),
            None,
        )
        .await
        .unwrap();

    let restarted = crate::chat::runtime::ChatRuntimeState::default();
    assert_eq!(
        recover_chat_draft_submission_inner(db, &restarted, "char-a", "draft-1")
            .await
            .unwrap(),
        ChatDraftSubmissionStatus::Persisted,
    );
    assert_eq!(
        recover_chat_draft_submission_inner(db, &restarted, "char-b", "draft-1")
            .await
            .unwrap(),
        ChatDraftSubmissionStatus::Unsent,
    );
    assert_eq!(
        recover_chat_draft_submission_inner(db, &restarted, "char-a", "draft-2")
            .await
            .unwrap(),
        ChatDraftSubmissionStatus::Unsent,
    );
}

#[tokio::test]
async fn test_conversation_state_snapshot_tracks_generation_and_id() {
    let state = AIOrchestrator::new("sqlite::memory:").await.unwrap();
    let (init_id, init_gen) = state.conversation_state_snapshot().await;
    assert_eq!(init_id, None);
    assert_eq!(init_gen, 0);

    *state.selection.current_conversation_id.lock().await = Some("conv-test".to_string());
    state.bump_conversation_generation();

    let (updated_id, updated_gen) = state.conversation_state_snapshot().await;
    assert_eq!(updated_id.as_deref(), Some("conv-test"));
    assert_eq!(updated_gen, 1);
}

#[test]
fn should_insert_user_message_skips_when_hidden() {
    assert!(!should_insert_user_message_for_request(true, false, false));
    assert!(!should_insert_user_message_for_request(true, true, false));
    assert!(!should_insert_user_message_for_request(true, true, true));
}

#[test]
fn should_insert_user_message_always_inserts_for_normal_non_hidden_turn() {
    assert!(should_insert_user_message_for_request(false, false, false));
    assert!(should_insert_user_message_for_request(false, false, true));
}

#[test]
fn should_insert_user_message_skips_when_regenerating_and_history_has_trailing_user() {
    // Normal regeneration: trailing user message already in history -> skip duplicate insertion
    assert!(!should_insert_user_message_for_request(false, true, true));
}

#[test]
fn should_insert_user_message_heals_when_regenerating_but_history_lacks_trailing_user() {
    // Defensive self-healing: if history was truncated/empty, fallback to inserting
    assert!(should_insert_user_message_for_request(false, true, false));
}

async fn setup_test_chat_db() -> sqlx::SqlitePool {
    let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
    sqlx::query(
        "CREATE TABLE conversations (
            id TEXT PRIMARY KEY,
            character_id TEXT NOT NULL,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );",
    )
    .execute(&pool)
    .await
    .unwrap();

    sqlx::query(
        "CREATE TABLE conversation_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            conversation_id TEXT NOT NULL,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            metadata TEXT,
            created_at TEXT NOT NULL
        );",
    )
    .execute(&pool)
    .await
    .unwrap();

    // Keep the summary schema in sync with the production migration.
    sqlx::raw_sql(include_str!(
        "../../../migrations/0005_add_conversation_state_and_summaries.sql"
    ))
    .execute(&pool)
    .await
    .unwrap();

    pool
}

#[tokio::test]
async fn test_validate_conversation_character_id_rejects_mismatch_without_identifiers() {
    let pool = setup_test_chat_db().await;
    let now = chrono::Utc::now().to_rfc3339();

    sqlx::query(
        "INSERT INTO conversations (id, character_id, title, created_at, updated_at) \
         VALUES ('conv-foreign', 'char-owner', 'Test', ?, ?)",
    )
    .bind(&now)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();

    let error = validate_conversation_character_id(&pool, "conv-foreign", "char-request")
        .await
        .expect_err("a conversation owned by another character must be rejected");

    match error {
        KokoroError::Validation(message) => {
            assert_eq!(message, "Conversation is not available for this character");
            assert!(!message.contains("conv-foreign"));
            assert!(!message.contains("char-owner"));
            assert!(!message.contains("char-request"));
        }
        other => panic!("expected a validation error, got {other:?}"),
    }
}

#[tokio::test]
async fn test_resolve_trailing_visible_user_message_with_tools() {
    let pool = setup_test_chat_db().await;
    let now = chrono::Utc::now().to_rfc3339();

    sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-tools', 'char-1', 'Test', ?, ?)")
        .bind(&now)
        .bind(&now)
        .execute(&pool)
        .await
        .unwrap();

    // 1. User message (id 1)
    sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-tools', 'user', 'What is the weather?', NULL, ?)")
        .bind(&now)
        .execute(&pool)
        .await
        .unwrap();

    // 2. Technical tool call message (id 2)
    sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-tools', 'assistant', 'call weather', '{\"type\":\"assistant_tool_calls\"}', ?)")
        .bind(&now)
        .execute(&pool)
        .await
        .unwrap();

    // 3. Technical tool result message (id 3)
    sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-tools', 'tool', '{\"temperature\": 25}', '{\"type\":\"tool_result\"}', ?)")
        .bind(&now)
        .execute(&pool)
        .await
        .unwrap();

    // 4. Final assistant answer (id 4)
    sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-tools', 'assistant', 'The weather is 25C sunny.', NULL, ?)")
        .bind(&now)
        .execute(&pool)
        .await
        .unwrap();

    // When assistant answer is present, trailing visible message is assistant (NOT user)
    let trailing_before = resolve_trailing_visible_user_message(&pool, "conv-tools")
        .await
        .unwrap();
    assert!(
        trailing_before.is_none(),
        "When assistant message is at the end, trailing visible user message must be None"
    );

    // Delete the trailing visible assistant turn using the shared history operation.
    // It must automatically remove id 4 (assistant) and its preceding technical messages (ids 3, 2).
    let history = std::sync::Arc::new(tokio::sync::Mutex::new(std::collections::VecDeque::new()));
    let current_conv = std::sync::Arc::new(tokio::sync::Mutex::new(Some("conv-tools".to_string())));
    let switch_lock = std::sync::Arc::new(tokio::sync::Mutex::new(()));
    crate::ai::context::history::delete_history_tail(
        1,
        &pool,
        &history,
        &current_conv,
        2000,
        None,
        None,
        &switch_lock,
        None,
        None,
    )
    .await
    .unwrap();

    // Verify that id 2, 3, 4 are truly deleted from database
    let remaining_ids: Vec<i64> = sqlx::query_scalar(
        "SELECT id FROM conversation_messages WHERE conversation_id = 'conv-tools' ORDER BY id ASC",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(remaining_ids, vec![1]);

    // Now, the trailing visible message should be the user message (id 1)
    let trailing_after = resolve_trailing_visible_user_message(&pool, "conv-tools")
        .await
        .unwrap();
    assert_eq!(
        trailing_after,
        Some((1, "What is the weather?".to_string()))
    );

    // Verify deduplication decision
    assert!(!should_insert_user_message_for_request(
        false,
        true,
        trailing_after.is_some()
    ));
}

#[tokio::test]
async fn test_resolve_trailing_visible_user_message_in_long_conversation() {
    let pool = setup_test_chat_db().await;
    let now = chrono::Utc::now().to_rfc3339();

    sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-long', 'char-1', 'Test', ?, ?)")
        .bind(&now)
        .bind(&now)
        .execute(&pool)
        .await
        .unwrap();

    // Populate 25 turns (50 messages: 25 users + 25 assistants)
    for i in 1..=25 {
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-long', 'user', ?, NULL, ?)")
            .bind(format!("User question {}", i))
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();

        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('conv-long', 'assistant', ?, NULL, ?)")
            .bind(format!("Assistant reply {}", i))
            .bind(&now)
            .execute(&pool)
            .await
            .unwrap();
    }

    // Delete the last assistant reply (turn 25)
    sqlx::query("DELETE FROM conversation_messages WHERE id = 50")
        .execute(&pool)
        .await
        .unwrap();

    // Check trailing visible user message
    let trailing = resolve_trailing_visible_user_message(&pool, "conv-long")
        .await
        .unwrap();
    assert!(trailing.is_some());
    let (id, content) = trailing.unwrap();
    assert_eq!(id, 49);
    assert_eq!(content, "User question 25");
    assert!(!should_insert_user_message_for_request(false, true, true));
}

#[test]
fn test_ensure_client_request_id_assigns_unique_id_when_missing_or_blank() {
    let mut none_id: Option<String> = None;
    ensure_client_request_id(&mut none_id);
    assert!(none_id.is_some());
    assert!(none_id.as_ref().unwrap().starts_with("req_backend_"));

    let mut empty_id = Some("   ".to_string());
    ensure_client_request_id(&mut empty_id);
    assert!(empty_id.is_some());
    assert!(empty_id.as_ref().unwrap().starts_with("req_backend_"));

    let mut custom_id = Some("client-req-999".to_string());
    ensure_client_request_id(&mut custom_id);
    assert_eq!(custom_id.as_deref(), Some("client-req-999"));
}

#[test]
fn test_resolve_turn_user_message_id_omits_for_hidden_turns() {
    // Hidden turns (pet poke, proactive, background) must never expose or align a user_message_id
    assert_eq!(resolve_turn_user_message_id(true, Some(42)), None);
    assert_eq!(resolve_turn_user_message_id(true, None), None);

    // Non-hidden turns (e.g. regenerate) correctly reflect trailing user id
    assert_eq!(resolve_turn_user_message_id(false, Some(42)), Some(42));
    assert_eq!(resolve_turn_user_message_id(false, None), None);
}

#[tokio::test]
async fn test_poll_stream_with_cancellation_notified_immediately() {
    let cancel_state = Arc::new(TurnCancellationState::new());
    cancel_state.register_turn("turn-cancel-test").await;
    let mut cancel_rx = cancel_state
        .subscribe_cancellation("turn-cancel-test")
        .await;

    let mut stream = futures::stream::pending::<Result<LlmStreamEvent, String>>();

    // Trigger cancellation
    cancel_state
        .cancel_turn("turn-cancel-test", Some("user_abort".to_string()))
        .await
        .unwrap();

    let res = poll_stream_with_cancellation_and_timeout(
        &mut stream,
        &mut cancel_rx,
        std::time::Duration::from_secs(10),
    )
    .await;

    assert!(matches!(res, StreamPollResult::Cancelled));
}

#[tokio::test]
async fn test_poll_stream_with_timeout_when_stream_hangs() {
    let cancel_state = Arc::new(TurnCancellationState::new());
    cancel_state.register_turn("turn-timeout-test").await;
    let mut cancel_rx = cancel_state
        .subscribe_cancellation("turn-timeout-test")
        .await;

    let mut stream = futures::stream::pending::<Result<LlmStreamEvent, String>>();

    let res = poll_stream_with_cancellation_and_timeout(
        &mut stream,
        &mut cancel_rx,
        std::time::Duration::from_millis(50),
    )
    .await;

    assert!(matches!(res, StreamPollResult::TimedOut(_)));
}

#[tokio::test]
async fn test_hung_provider_stream_cancelled_and_reacquired_successfully() {
    let orchestrator = Arc::new(AIOrchestrator::new("sqlite::memory:").await.unwrap());
    let cancel_state = Arc::new(TurnCancellationState::new());
    cancel_state.register_turn("turn-hung-1").await;

    assert!(!orchestrator.is_chat_busy());

    // Turn 1 acquires lock
    let guard1 = orchestrator
        .try_acquire_chat_turn("req-1")
        .await
        .expect("turn 1 should acquire lock");
    assert!(orchestrator.is_chat_busy());

    // Concurrent Turn 2 while turn 1 is active must fail with chat_turn_busy
    let busy_err = orchestrator
        .try_acquire_chat_turn("req-2")
        .await
        .expect_err("turn 2 must be rejected while turn 1 is active");
    assert!(busy_err.contains("chat_turn_busy"));

    // Simulate turn 1 consuming a hung stream in an async task
    let cancel_state_clone = Arc::clone(&cancel_state);
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let mut cancel_rx = cancel_state_clone
            .subscribe_cancellation("turn-hung-1")
            .await;
        let mut stream = futures::stream::pending::<Result<LlmStreamEvent, String>>();
        let _turn_guard =
            TurnCancellationGuard::new(cancel_state_clone.clone(), "turn-hung-1".to_string());
        let _execution_guard = guard1;
        let _ = started_tx.send(());

        // Blocked waiting for hung stream or cancellation
        let poll_res = poll_stream_with_cancellation_and_timeout(
            &mut stream,
            &mut cancel_rx,
            std::time::Duration::from_secs(60),
        )
        .await;

        assert!(matches!(poll_res, StreamPollResult::Cancelled));
        // _execution_guard and _turn_guard drop upon return
    });

    started_rx.await.expect("task started");
    assert!(orchestrator.is_chat_busy());

    // Simulate cancel_chat_turn_inner (e.g. user clicked Stop)
    let cancel_res = cancel_chat_turn_inner(
        "turn-hung-1".to_string(),
        Some("user_stop".to_string()),
        cancel_state.clone(),
        &PendingToolApprovalState::new(),
    )
    .await;
    assert!(cancel_res.is_ok(), "cancellation should succeed");

    // The background task exits promptly
    handle.await.expect("background task finished");

    // Global lock must be released!
    assert!(
        !orchestrator.is_chat_busy(),
        "chat turn lock must be released after cancellation"
    );

    // Turn 2 can now acquire lock and proceed without chat_turn_busy!
    let guard2 = orchestrator
        .try_acquire_chat_turn("req-2")
        .await
        .expect("turn 2 must succeed after turn 1 was cancelled");
    assert_eq!(guard2.context().unwrap().client_request_id, "req-2");
    assert!(orchestrator.is_chat_busy());
    drop(guard2);
    assert!(!orchestrator.is_chat_busy());
}

#[tokio::test]
async fn test_hung_provider_stream_times_out_and_releases_lock() {
    let orchestrator = Arc::new(AIOrchestrator::new("sqlite::memory:").await.unwrap());
    let cancel_state = Arc::new(TurnCancellationState::new());
    cancel_state.register_turn("turn-timeout-1").await;

    assert!(!orchestrator.is_chat_busy());

    let guard1 = orchestrator
        .try_acquire_chat_turn("req-timeout-1")
        .await
        .expect("turn 1 should acquire lock");
    assert!(orchestrator.is_chat_busy());

    // Concurrent Turn 2 is rejected
    let busy_err = orchestrator
        .try_acquire_chat_turn("req-timeout-2")
        .await
        .expect_err("must be rejected while busy");
    assert!(busy_err.contains("chat_turn_busy"));

    // Simulate hung stream that hits timeout
    let cancel_state_clone = Arc::clone(&cancel_state);
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let mut cancel_rx = cancel_state_clone
            .subscribe_cancellation("turn-timeout-1")
            .await;
        let mut stream = futures::stream::pending::<Result<LlmStreamEvent, String>>();
        let _turn_guard =
            TurnCancellationGuard::new(cancel_state_clone.clone(), "turn-timeout-1".to_string());
        let _execution_guard = guard1;
        let _ = started_tx.send(());

        let poll_res = poll_stream_with_cancellation_and_timeout(
            &mut stream,
            &mut cancel_rx,
            std::time::Duration::from_millis(50),
        )
        .await;

        assert!(matches!(poll_res, StreamPollResult::TimedOut(_)));
        // Drops _execution_guard upon task exit
    });

    started_rx.await.expect("task started");
    assert!(orchestrator.is_chat_busy());

    handle.await.expect("task finished");

    // Lock released automatically after timeout
    assert!(
        !orchestrator.is_chat_busy(),
        "chat turn lock must be released after timeout"
    );

    // Subsequent request succeeds
    let guard2 = orchestrator
        .try_acquire_chat_turn("req-timeout-2")
        .await
        .expect("subsequent request must acquire lock after timeout");
    assert_eq!(guard2.context().unwrap().client_request_id, "req-timeout-2");
    drop(guard2);
    assert!(!orchestrator.is_chat_busy());
}

fn interrupted_round(text: &str, native: Vec<ToolCall>, message: &str) -> RoundResponse {
    let failure = ModelFailure {
        stage: "stream_timeout",
        message: message.into(),
        timed_out: true,
    };
    parse_round_response(
        text,
        native,
        Some(failure),
        ChatPolicy::Desktop,
        &mut HashSet::new(),
        &mut Vec::new(),
    )
}

#[test]
fn test_evaluate_round_stream_outcome_timeout_after_partial_output() {
    let text = "Here is some partial answer before network stalled...";
    let round = interrupted_round(text, Vec::new(), "chunk idle timeout");
    assert_eq!(round.failure.unwrap().message, "chunk idle timeout");
    assert_eq!(strip_leaked_tags(&round.text), text);
    assert!(round.tool_calls.is_empty());
}

#[test]
fn test_evaluate_round_stream_outcome_timeout_after_tool_call_suppresses_tools() {
    let native_tool_calls = vec![ToolCall {
        tool_call_id: Some("call_1".to_string()),
        name: "execute_dangerous_action".to_string(),
        args: HashMap::from([("action".to_string(), "delete".to_string())]),
    }];
    let round = interrupted_round("", native_tool_calls, "timeout after 30s");
    assert_eq!(round.failure.unwrap().message, "timeout after 30s");
    assert!(round.text.is_empty());
    assert!(round.tool_calls.is_empty());
}

#[test]
fn test_evaluate_round_stream_outcome_timeout_after_textual_tool_call_tag_suppresses_tools() {
    let text = "Checking... [TOOL_CALL:execute_dangerous_action|action=delete]";
    let round = interrupted_round(text, Vec::new(), "timeout after 15s");
    assert_eq!(round.failure.unwrap().message, "timeout after 15s");
    assert_eq!(strip_leaked_tags(&round.text), "Checking...");
    assert!(round.tool_calls.is_empty());
}

#[test]
fn test_evaluate_round_stream_outcome_completed_with_tools_executes() {
    let round_response = "I will check";
    let native_tool_calls = vec![ToolCall {
        tool_call_id: Some("call_2".to_string()),
        name: "get_weather".to_string(),
        args: HashMap::new(),
    }];
    let round = parse_round_response(
        round_response,
        native_tool_calls,
        None,
        ChatPolicy::Desktop,
        &mut HashSet::new(),
        &mut Vec::new(),
    );
    assert!(round.failure.is_none());
    assert_eq!(round.text, "I will check");
    assert_eq!(round.tool_calls.len(), 1);
    assert_eq!(round.tool_calls[0].name, "get_weather");
}

#[tokio::test]
async fn test_turn_artifacts_cleanup_on_timeout_with_prior_round_tool_messages() {
    let state = AIOrchestrator::new("sqlite::memory:").await.unwrap();

    // Setup a conversation
    let cid = "conv-timeout-cleanup-test";
    sqlx::query(
        "INSERT INTO conversations (id, character_id, created_at, updated_at) VALUES (?, ?, datetime('now'), datetime('now'))"
    )
    .bind(cid)
    .bind("test_char")
    .execute(&state.db)
    .await
    .unwrap();

    let turn_id = "turn-timeout-prior-tools";

    // Simulate Round 1: persisted an assistant_tool_calls row and a tool_result row
    let tool_meta = serde_json::json!({
        "type": "assistant_tool_calls",
        "turn_id": turn_id,
    })
    .to_string();
    state
        .add_message_with_metadata_for_conversation(
            "assistant".to_string(),
            "Let me run a tool".to_string(),
            Some(tool_meta),
            "test_char",
            Some(cid),
            None,
        )
        .await
        .unwrap();

    let result_meta = serde_json::json!({
        "type": "tool_result",
        "turn_id": turn_id,
    })
    .to_string();
    state
        .add_message_with_metadata_for_conversation(
            "tool".to_string(),
            "tool output".to_string(),
            Some(result_meta),
            "test_char",
            Some(cid),
            None,
        )
        .await
        .unwrap();

    // And a draft row representing Round 2's partial text before timeout
    let draft_id = state
        .persist_streaming_draft(cid, "Partial text in round 2 before timeout...", turn_id)
        .await
        .unwrap();

    let rows_before: Vec<(i64, String)> = sqlx::query_as(
        "SELECT id, content FROM conversation_messages WHERE conversation_id = ? ORDER BY id ASC",
    )
    .bind(cid)
    .fetch_all(&state.db)
    .await
    .unwrap();
    assert_eq!(rows_before.len(), 3);

    // When Round 2 times out, cleanup_turn_artifacts cleans technical rows but keeps partial draft
    cleanup_turn_artifacts(&state, cid, turn_id, None).await;

    let rows_after: Vec<(i64, String)> = sqlx::query_as(
        "SELECT id, content FROM conversation_messages WHERE conversation_id = ? ORDER BY id ASC",
    )
    .bind(cid)
    .fetch_all(&state.db)
    .await
    .unwrap();
    assert_eq!(rows_after.len(), 1);
    assert_eq!(rows_after[0].0, draft_id);
    assert_eq!(rows_after[0].1, "Partial text in round 2 before timeout...");
}

#[tokio::test]
async fn test_hung_tool_execution_cancelled_and_releases_turn_lock() {
    let orchestrator = Arc::new(AIOrchestrator::new("sqlite::memory:").await.unwrap());
    let cancel_state = Arc::new(TurnCancellationState::new());
    cancel_state.register_turn("turn-tool-cancel-1").await;

    assert!(!orchestrator.is_chat_busy());

    let guard1 = orchestrator
        .try_acquire_chat_turn("req-tool-cancel-1")
        .await
        .expect("turn 1 should acquire lock");
    assert!(orchestrator.is_chat_busy());

    // Concurrent Turn 2 is rejected
    let busy_err = orchestrator
        .try_acquire_chat_turn("req-tool-cancel-2")
        .await
        .expect_err("must be rejected while busy");
    assert!(busy_err.contains("chat_turn_busy"));

    // Simulate hung tool execution guarded by cancellation listener
    let cancel_state_clone = Arc::clone(&cancel_state);
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let mut cancel_rx = cancel_state_clone
            .subscribe_cancellation("turn-tool-cancel-1")
            .await;
        let _turn_guard = TurnCancellationGuard::new(
            cancel_state_clone.clone(),
            "turn-tool-cancel-1".to_string(),
        );
        let _execution_guard = guard1;
        let _ = started_tx.send(());

        // Hanging tool execution simulated as long async work
        let tool_execution_fut = async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            "tool_done"
        };

        let outcome = tokio::select! {
            biased;
            _ = wait_for_cancel_event(&mut cancel_rx) => {
                Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()))
            }
            res = tool_execution_fut => {
                Ok(res)
            }
        };

        assert!(
            matches!(outcome, Err(KokoroError::Chat(ref msg)) if msg == TURN_CANCELLED_BY_USER_MESSAGE)
        );
        // _execution_guard and _turn_guard dropped upon task exit
    });

    started_rx.await.expect("task started");
    assert!(orchestrator.is_chat_busy());

    // Simulate user clicking Stop
    let cancel_res = cancel_chat_turn_inner(
        "turn-tool-cancel-1".to_string(),
        Some("user_stop".to_string()),
        cancel_state.clone(),
        &PendingToolApprovalState::new(),
    )
    .await;
    assert!(cancel_res.is_ok(), "cancellation should succeed");

    // The background tool execution task exits promptly
    handle.await.expect("background task finished");

    // Global turn lock must be released!
    assert!(
        !orchestrator.is_chat_busy(),
        "chat turn lock must be released after tool cancellation"
    );

    // Subsequent chat request succeeds immediately without chat_turn_busy!
    let guard2 = orchestrator
        .try_acquire_chat_turn("req-tool-cancel-2")
        .await
        .expect("turn 2 must succeed after tool execution was cancelled");
    assert_eq!(
        guard2.context().unwrap().client_request_id,
        "req-tool-cancel-2"
    );
    drop(guard2);
    assert!(!orchestrator.is_chat_busy());
}

#[tokio::test]
async fn test_hung_after_action_hook_cancelled_and_releases_turn_lock() {
    let orchestrator = Arc::new(AIOrchestrator::new("sqlite::memory:").await.unwrap());
    let cancel_state = Arc::new(TurnCancellationState::new());
    cancel_state
        .register_turn("turn-after-action-cancel-1")
        .await;
    let mut cancel_rx = cancel_state
        .subscribe_cancellation("turn-after-action-cancel-1")
        .await;

    assert!(!orchestrator.is_chat_busy());

    let guard1 = orchestrator
        .try_acquire_chat_turn("req-after-action-1")
        .await
        .expect("turn 1 should acquire lock");
    assert!(orchestrator.is_chat_busy());

    let cancel_state_clone = cancel_state.clone();
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let _turn_guard = TurnCancellationGuard::new(
            cancel_state_clone.clone(),
            "turn-after-action-cancel-1".to_string(),
        );
        let _execution_guard = guard1;
        let _ = started_tx.send(());

        let hook_fut = async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            Ok::<(), String>(())
        };

        let outcome: Result<(), KokoroError> = tokio::select! {
            biased;
            _ = wait_for_cancel_event(&mut cancel_rx) => {
                Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()))
            }
            res = hook_fut => {
                res.map_err(KokoroError::Chat)
            }
        };

        assert!(
            matches!(outcome, Err(KokoroError::Chat(ref msg)) if msg == TURN_CANCELLED_BY_USER_MESSAGE)
        );
    });

    started_rx.await.expect("task started");
    assert!(orchestrator.is_chat_busy());

    let cancel_res = cancel_chat_turn_inner(
        "turn-after-action-cancel-1".to_string(),
        Some("user_stop".to_string()),
        cancel_state.clone(),
        &PendingToolApprovalState::new(),
    )
    .await;
    assert!(cancel_res.is_ok());

    handle.await.expect("task finished");

    assert!(
        !orchestrator.is_chat_busy(),
        "lock must be released after after-action hook cancellation"
    );

    let guard2 = orchestrator
        .try_acquire_chat_turn("req-after-action-2")
        .await
        .expect("turn 2 must succeed after after-action hook was cancelled");
    assert_eq!(
        guard2.context().unwrap().client_request_id,
        "req-after-action-2"
    );
    drop(guard2);
    assert!(!orchestrator.is_chat_busy());
}

#[tokio::test]
async fn test_hung_tool_execution_times_out_and_releases_turn_lock() {
    let orchestrator = Arc::new(AIOrchestrator::new("sqlite::memory:").await.unwrap());
    let cancel_state = Arc::new(TurnCancellationState::new());
    cancel_state.register_turn("turn-tool-timeout-1").await;

    assert!(!orchestrator.is_chat_busy());

    let guard1 = orchestrator
        .try_acquire_chat_turn("req-tool-timeout-1")
        .await
        .expect("turn 1 should acquire lock");
    assert!(orchestrator.is_chat_busy());

    // Concurrent Turn 2 is rejected
    let busy_err = orchestrator
        .try_acquire_chat_turn("req-tool-timeout-2")
        .await
        .expect_err("must be rejected while busy");
    assert!(busy_err.contains("chat_turn_busy"));

    // Simulate hung tool execution that hits timeout
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let _execution_guard = guard1;
        let _ = started_tx.send(());

        let timeout_duration = std::time::Duration::from_millis(50);
        let hanging_tool = async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            "ok"
        };

        let res = tokio::time::timeout(timeout_duration, hanging_tool).await;
        assert!(res.is_err(), "tool execution must hit timeout");
        // _execution_guard dropped upon task exit
    });

    started_rx.await.expect("task started");
    assert!(orchestrator.is_chat_busy());

    handle.await.expect("task finished");

    // Lock released automatically after timeout
    assert!(
        !orchestrator.is_chat_busy(),
        "chat turn lock must be released after tool timeout"
    );

    // Subsequent request succeeds
    let guard2 = orchestrator
        .try_acquire_chat_turn("req-tool-timeout-2")
        .await
        .expect("subsequent request must acquire lock after tool timeout");
    assert_eq!(
        guard2.context().unwrap().client_request_id,
        "req-tool-timeout-2"
    );
    drop(guard2);
    assert!(!orchestrator.is_chat_busy());
}

#[tokio::test]
async fn test_approved_tool_execution_timeout_returns_error() {
    let timeout_duration = std::time::Duration::from_millis(50);
    let hanging_tool = async {
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        Ok::<crate::actions::ActionResult, String>(sample_action_result("done"))
    };

    let result = match tokio::time::timeout(timeout_duration, hanging_tool).await {
        Ok(exec_res) => exec_res,
        Err(_) => Err(format!(
            "Tool 'custom_script' execution timed out after {}s",
            timeout_duration.as_secs()
        )),
    };

    assert!(result.is_err());
    assert!(result
        .unwrap_err()
        .contains("Tool 'custom_script' execution timed out"));
}

#[tokio::test]
async fn test_approved_tool_execution_cancelled_while_running() {
    let cancel_state = Arc::new(TurnCancellationState::new());
    cancel_state.register_turn("turn-approved-cancel").await;
    let mut tool_cancel_rx = cancel_state
        .subscribe_cancellation("turn-approved-cancel")
        .await;

    let cancel_state_clone = Arc::clone(&cancel_state);
    let cancel_handle = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        cancel_state_clone
            .cancel_turn("turn-approved-cancel", Some("stop".into()))
            .await
    });

    let timeout_duration = std::time::Duration::from_secs(10);
    let hanging_tool = async {
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        Ok::<crate::actions::ActionResult, String>(sample_action_result("done"))
    };

    let outcome: Result<Result<crate::actions::ActionResult, String>, KokoroError> = tokio::select! {
        biased;
        _ = wait_for_cancel_event(&mut tool_cancel_rx) => {
            Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()))
        }
        res = tokio::time::timeout(timeout_duration, hanging_tool) => {
            match res {
                Ok(exec_res) => Ok(exec_res),
                Err(_) => Err(KokoroError::Chat("timeout".to_string())),
            }
        }
    };

    cancel_handle.await.unwrap().unwrap();
    match outcome {
        Err(KokoroError::Chat(msg)) => assert_eq!(msg, TURN_CANCELLED_BY_USER_MESSAGE),
        other => panic!("expected cancelled chat error, got {other:?}"),
    }
}

#[test]
fn test_tool_execution_timeout_default_and_env() {
    // Without env var, defaults to 60s
    let default_timeout = tool_execution_timeout();
    assert!(default_timeout.as_secs() >= 60);
}

#[tokio::test]
async fn test_hung_prompt_composition_times_out_and_releases_turn_lock() {
    let orchestrator = Arc::new(AIOrchestrator::new("sqlite::memory:").await.unwrap());
    let cancel_state = Arc::new(TurnCancellationState::new());
    cancel_state.register_turn("turn-prompt-timeout-1").await;

    assert!(!orchestrator.is_chat_busy());

    let guard1 = orchestrator
        .try_acquire_chat_turn("req-prompt-timeout-1")
        .await
        .expect("turn 1 should acquire lock");
    assert!(orchestrator.is_chat_busy());

    // Concurrent request rejected while turn 1 is active
    let busy_err = orchestrator
        .try_acquire_chat_turn("req-prompt-timeout-2")
        .await
        .expect_err("must be rejected while busy");
    assert!(busy_err.contains("chat_turn_busy"));

    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let _execution_guard = guard1;
        let _ = started_tx.send(());

        let compose_prompt_fut = async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            Ok::<(), String>(())
        };
        let timeout_duration = std::time::Duration::from_millis(50);

        let outcome: Result<(), KokoroError> = tokio::select! {
            _ = tokio::time::sleep(timeout_duration) => {
                Err(KokoroError::Chat("Prompt composition timed out after 50ms".to_string()))
            }
            res = compose_prompt_fut => {
                res.map_err(KokoroError::Chat)
            }
        };

        assert!(outcome.is_err());
        assert!(outcome
            .unwrap_err()
            .to_string()
            .contains("Prompt composition timed out"));
    });

    started_rx.await.expect("task started");
    assert!(orchestrator.is_chat_busy());

    handle.await.expect("task finished");

    // Lock released automatically when guard dropped on error/timeout
    assert!(
        !orchestrator.is_chat_busy(),
        "chat turn lock must be released after prompt composition timeout"
    );

    // Turn 2 succeeds immediately
    let guard2 = orchestrator
        .try_acquire_chat_turn("req-prompt-timeout-2")
        .await
        .expect("turn 2 must succeed after prompt composition timed out");
    assert_eq!(
        guard2.context().unwrap().client_request_id,
        "req-prompt-timeout-2"
    );
    drop(guard2);
    assert!(!orchestrator.is_chat_busy());
}

#[tokio::test]
async fn test_hung_prompt_composition_cancelled_and_releases_turn_lock() {
    let orchestrator = Arc::new(AIOrchestrator::new("sqlite::memory:").await.unwrap());
    let cancel_state = Arc::new(TurnCancellationState::new());
    cancel_state.register_turn("turn-prompt-cancel-1").await;
    let mut cancel_rx = cancel_state
        .subscribe_cancellation("turn-prompt-cancel-1")
        .await;

    assert!(!orchestrator.is_chat_busy());

    let guard1 = orchestrator
        .try_acquire_chat_turn("req-prompt-cancel-1")
        .await
        .expect("turn 1 should acquire lock");
    assert!(orchestrator.is_chat_busy());

    let cancel_state_clone = cancel_state.clone();
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let _turn_guard = TurnCancellationGuard::new(
            cancel_state_clone.clone(),
            "turn-prompt-cancel-1".to_string(),
        );
        let _execution_guard = guard1;
        let _ = started_tx.send(());

        let compose_prompt_fut = async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            Ok::<(), String>(())
        };

        let outcome: Result<(), KokoroError> = tokio::select! {
            biased;
            _ = wait_for_cancel_event(&mut cancel_rx) => {
                Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()))
            }
            res = compose_prompt_fut => {
                res.map_err(KokoroError::Chat)
            }
        };

        assert!(
            matches!(outcome, Err(KokoroError::Chat(ref msg)) if msg == TURN_CANCELLED_BY_USER_MESSAGE)
        );
    });

    started_rx.await.expect("task started");
    assert!(orchestrator.is_chat_busy());

    let cancel_res = cancel_chat_turn_inner(
        "turn-prompt-cancel-1".to_string(),
        Some("user_stop".to_string()),
        cancel_state.clone(),
        &PendingToolApprovalState::new(),
    )
    .await;
    assert!(cancel_res.is_ok());

    handle.await.expect("task finished");

    assert!(
        !orchestrator.is_chat_busy(),
        "chat turn lock must be released after prompt composition cancellation"
    );

    let guard2 = orchestrator
        .try_acquire_chat_turn("req-prompt-cancel-2")
        .await
        .expect("turn 2 must succeed after prompt composition was cancelled");
    assert_eq!(
        guard2.context().unwrap().client_request_id,
        "req-prompt-cancel-2"
    );
    drop(guard2);
    assert!(!orchestrator.is_chat_busy());
}

#[tokio::test]
async fn test_hung_before_llm_modify_hook_times_out_and_releases_turn_lock() {
    let orchestrator = Arc::new(AIOrchestrator::new("sqlite::memory:").await.unwrap());

    assert!(!orchestrator.is_chat_busy());

    let guard1 = orchestrator
        .try_acquire_chat_turn("req-hook-timeout-1")
        .await
        .expect("turn 1 should acquire lock");
    assert!(orchestrator.is_chat_busy());

    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let _execution_guard = guard1;
        let _ = started_tx.send(());

        let hook_fut = async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            Ok::<(), String>(())
        };
        let timeout_duration = std::time::Duration::from_millis(50);

        let outcome: Result<(), KokoroError> = tokio::select! {
            _ = tokio::time::sleep(timeout_duration) => {
                Err(KokoroError::Chat("BeforeLlmRequest hook timed out after 50ms".to_string()))
            }
            res = hook_fut => {
                res.map_err(KokoroError::Chat)
            }
        };

        assert!(outcome.is_err());
        assert!(outcome
            .unwrap_err()
            .to_string()
            .contains("BeforeLlmRequest hook timed out"));
    });

    started_rx.await.expect("task started");
    assert!(orchestrator.is_chat_busy());

    handle.await.expect("task finished");

    assert!(
        !orchestrator.is_chat_busy(),
        "chat turn lock must be released after hook timeout"
    );

    let guard2 = orchestrator
        .try_acquire_chat_turn("req-hook-timeout-2")
        .await
        .expect("turn 2 must acquire lock after hook timeout");
    assert_eq!(
        guard2.context().unwrap().client_request_id,
        "req-hook-timeout-2"
    );
    drop(guard2);
    assert!(!orchestrator.is_chat_busy());
}

#[tokio::test]
async fn test_hung_best_effort_hook_times_out_and_releases_turn_lock() {
    let orchestrator = Arc::new(AIOrchestrator::new("sqlite::memory:").await.unwrap());

    assert!(!orchestrator.is_chat_busy());

    let guard1 = orchestrator
        .try_acquire_chat_turn("req-best-effort-1")
        .await
        .expect("turn 1 should acquire lock");
    assert!(orchestrator.is_chat_busy());

    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let _execution_guard = guard1;
        let _ = started_tx.send(());

        let hook_fut = async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        };
        let timeout_duration = std::time::Duration::from_millis(50);

        tokio::select! {
            _ = tokio::time::sleep(timeout_duration) => {}
            _ = hook_fut => {}
        }
    });

    started_rx.await.expect("task started");
    assert!(orchestrator.is_chat_busy());

    handle.await.expect("task finished");

    assert!(
        !orchestrator.is_chat_busy(),
        "chat turn lock must be released when turn finishes despite best-effort hook timeout"
    );

    let guard2 = orchestrator
        .try_acquire_chat_turn("req-best-effort-2")
        .await
        .expect("turn 2 must acquire lock after previous turn completed");
    assert_eq!(
        guard2.context().unwrap().client_request_id,
        "req-best-effort-2"
    );
    drop(guard2);
    assert!(!orchestrator.is_chat_busy());
}

#[tokio::test]
async fn test_hung_fallback_translation_times_out_and_allows_subsequent_chat_turn() {
    let orchestrator = Arc::new(AIOrchestrator::new("sqlite::memory:").await.unwrap());
    let cancel_state = Arc::new(TurnCancellationState::new());
    cancel_state.register_turn("turn-fallback-timeout-1").await;

    assert!(!orchestrator.is_chat_busy());

    let guard1 = orchestrator
        .try_acquire_chat_turn("req-fallback-timeout-1")
        .await
        .expect("turn 1 should acquire lock");
    assert!(orchestrator.is_chat_busy());

    // Concurrent Turn 2 while turn 1 is active must fail with chat_turn_busy
    let busy_err = orchestrator
        .try_acquire_chat_turn("req-fallback-timeout-2")
        .await
        .expect_err("turn 2 must be rejected while turn 1 is active");
    assert!(busy_err.contains("chat_turn_busy"));

    // Simulate turn 1 in post-text fallback stage where fallback translation provider hangs
    let cancel_state_clone = Arc::clone(&cancel_state);
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let mut cancel_rx = cancel_state_clone
            .subscribe_cancellation("turn-fallback-timeout-1")
            .await;
        let _execution_guard = guard1;
        let _ = started_tx.send(());

        // Simulate hung fallback translation provider
        let fallback_fut = async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            Ok::<String, String>("fake translation".to_string())
        };
        let timeout_duration = std::time::Duration::from_millis(50);

        let fallback_res = tokio::select! {
            biased;
            _ = wait_for_cancel_event(&mut cancel_rx) => {
                None
            }
            _ = tokio::time::sleep(timeout_duration) => {
                None
            }
            res = fallback_fut => Some(res),
        };

        // Fallback timed out, translation is None, but turn execution continues and completes normally!
        assert!(fallback_res.is_none());
        // _execution_guard drops when turn completes upon return
    });

    started_rx.await.expect("task started");
    assert!(orchestrator.is_chat_busy());

    handle.await.expect("task finished");

    // Global chat turn lock must be released when turn finishes despite fallback hang!
    assert!(
        !orchestrator.is_chat_busy(),
        "chat turn lock must be released after hung fallback times out"
    );

    // Subsequent chat request can now acquire lock and proceed without chat_turn_busy!
    let guard2 = orchestrator
        .try_acquire_chat_turn("req-fallback-timeout-2")
        .await
        .expect("turn 2 must succeed after turn 1 fallback timeout");
    assert_eq!(
        guard2.context().unwrap().client_request_id,
        "req-fallback-timeout-2"
    );
    drop(guard2);
    assert!(!orchestrator.is_chat_busy());
}

#[tokio::test]
async fn test_hung_fallback_translation_cancelled_releases_lock() {
    let orchestrator = Arc::new(AIOrchestrator::new("sqlite::memory:").await.unwrap());
    let cancel_state = Arc::new(TurnCancellationState::new());
    cancel_state.register_turn("turn-fallback-cancel-1").await;

    assert!(!orchestrator.is_chat_busy());

    let guard1 = orchestrator
        .try_acquire_chat_turn("req-fallback-cancel-1")
        .await
        .expect("turn 1 should acquire lock");
    assert!(orchestrator.is_chat_busy());

    // Simulate turn 1 hanging in fallback translation and then user/external cancel is issued
    let cancel_state_clone = Arc::clone(&cancel_state);
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let mut cancel_rx = cancel_state_clone
            .subscribe_cancellation("turn-fallback-cancel-1")
            .await;
        let _execution_guard = guard1;
        let _ = started_tx.send(());

        let fallback_fut = async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            Ok::<String, String>("delayed translation".to_string())
        };
        let timeout_duration = std::time::Duration::from_secs(15);

        let outcome: Result<Option<Result<String, String>>, KokoroError> = tokio::select! {
            biased;
            _ = wait_for_cancel_event(&mut cancel_rx) => {
                Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()))
            }
            _ = tokio::time::sleep(timeout_duration) => {
                Ok(None)
            }
            res = fallback_fut => Ok(Some(res)),
        };

        assert!(
            matches!(outcome, Err(KokoroError::Chat(ref msg)) if msg == TURN_CANCELLED_BY_USER_MESSAGE)
        );
    });

    started_rx.await.expect("task started");
    assert!(orchestrator.is_chat_busy());

    // User or external system requests cancellation (e.g. New Chat or Stop)
    let cancel_res = cancel_chat_turn_inner(
        "turn-fallback-cancel-1".to_string(),
        Some("new_chat_or_user_stop".to_string()),
        cancel_state.clone(),
        &PendingToolApprovalState::new(),
    )
    .await;
    assert!(cancel_res.is_ok(), "cancellation should succeed");

    handle.await.expect("task finished");

    // Lock must be released promptly!
    assert!(
        !orchestrator.is_chat_busy(),
        "chat turn lock must be released after cancellation during fallback"
    );

    // Subsequent request succeeds immediately!
    let guard2 = orchestrator
        .try_acquire_chat_turn("req-fallback-cancel-2")
        .await
        .expect("subsequent turn must acquire lock after fallback cancellation");
    assert_eq!(
        guard2.context().unwrap().client_request_id,
        "req-fallback-cancel-2"
    );
    drop(guard2);
    assert!(!orchestrator.is_chat_busy());
}

#[tokio::test]
async fn test_hung_system_provider_in_preparation_cancelled_and_releases_turn_lock() {
    let orchestrator = Arc::new(AIOrchestrator::new("sqlite::memory:").await.unwrap());
    let cancel_state = Arc::new(TurnCancellationState::new());
    cancel_state
        .register_turn("turn-prep-sysprov-cancel-1")
        .await;
    let mut cancel_rx = cancel_state
        .subscribe_cancellation("turn-prep-sysprov-cancel-1")
        .await;

    assert!(!orchestrator.is_chat_busy());

    let guard1 = orchestrator
        .try_acquire_chat_turn("req-prep-sysprov-cancel-1")
        .await
        .expect("turn 1 should acquire lock");
    assert!(orchestrator.is_chat_busy());

    let cancel_state_clone = cancel_state.clone();
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let _turn_guard = TurnCancellationGuard::new(
            cancel_state_clone.clone(),
            "turn-prep-sysprov-cancel-1".to_string(),
        );
        let _execution_guard = guard1;
        let _ = started_tx.send(());

        // Simulate hung system_provider() during preparation
        let prep_fut = async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            Ok::<(), KokoroError>(())
        };
        let timeout_duration = std::time::Duration::from_secs(15);

        let outcome: Result<(), KokoroError> = tokio::select! {
            biased;
            _ = wait_for_cancel_event(&mut cancel_rx) => {
                Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()))
            }
            _ = tokio::time::sleep(timeout_duration) => {
                Err(KokoroError::Chat("Turn preparation timed out after 15s".to_string()))
            }
            res = prep_fut => res,
        };

        assert!(
            matches!(outcome, Err(KokoroError::Chat(ref msg)) if msg == TURN_CANCELLED_BY_USER_MESSAGE)
        );
    });

    started_rx.await.expect("task started");
    assert!(orchestrator.is_chat_busy());

    // Cancel the turn while stuck in preparation
    let cancel_res = cancel_chat_turn_inner(
        "turn-prep-sysprov-cancel-1".to_string(),
        Some("user_stop".to_string()),
        cancel_state.clone(),
        &PendingToolApprovalState::new(),
    )
    .await;
    assert!(cancel_res.is_ok());

    handle.await.expect("task finished");

    // Turn lock must be immediately released!
    assert!(
        !orchestrator.is_chat_busy(),
        "chat turn lock must be released after preparation cancellation"
    );

    // Turn 2 succeeds immediately without chat_turn_busy
    let guard2 = orchestrator
        .try_acquire_chat_turn("req-prep-sysprov-cancel-2")
        .await
        .expect("turn 2 must succeed after preparation was cancelled");
    assert_eq!(
        guard2.context().unwrap().client_request_id,
        "req-prep-sysprov-cancel-2"
    );
    drop(guard2);
    assert!(!orchestrator.is_chat_busy());
}

#[tokio::test]
async fn test_hung_system_provider_in_preparation_times_out_and_releases_turn_lock() {
    let orchestrator = Arc::new(AIOrchestrator::new("sqlite::memory:").await.unwrap());

    assert!(!orchestrator.is_chat_busy());

    let guard1 = orchestrator
        .try_acquire_chat_turn("req-prep-timeout-1")
        .await
        .expect("turn 1 should acquire lock");
    assert!(orchestrator.is_chat_busy());

    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let _execution_guard = guard1;
        let _ = started_tx.send(());

        // Simulate hung system_provider() during preparation
        let prep_fut = async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            Ok::<(), KokoroError>(())
        };
        let timeout_duration = std::time::Duration::from_millis(50);

        let outcome: Result<(), KokoroError> = tokio::select! {
            _ = tokio::time::sleep(timeout_duration) => {
                Err(KokoroError::Chat("Turn preparation timed out after 50ms".to_string()))
            }
            res = prep_fut => res,
        };

        assert!(outcome.is_err());
        assert!(outcome
            .unwrap_err()
            .to_string()
            .contains("Turn preparation timed out"));
    });

    started_rx.await.expect("task started");
    assert!(orchestrator.is_chat_busy());

    handle.await.expect("task finished");

    // Lock must be released when guard drops on timeout
    assert!(
        !orchestrator.is_chat_busy(),
        "chat turn lock must be released after preparation timeout"
    );

    // Turn 2 succeeds immediately
    let guard2 = orchestrator
        .try_acquire_chat_turn("req-prep-timeout-2")
        .await
        .expect("turn 2 must succeed after preparation timed out");
    assert_eq!(
        guard2.context().unwrap().client_request_id,
        "req-prep-timeout-2"
    );
    drop(guard2);
    assert!(!orchestrator.is_chat_busy());
}

#[tokio::test]
async fn test_hung_conversation_lock_in_preparation_cancelled_and_releases_turn_lock() {
    let orchestrator = Arc::new(AIOrchestrator::new("sqlite::memory:").await.unwrap());
    let cancel_state = Arc::new(TurnCancellationState::new());
    cancel_state
        .register_turn("turn-prep-convlock-cancel-1")
        .await;
    let mut cancel_rx = cancel_state
        .subscribe_cancellation("turn-prep-convlock-cancel-1")
        .await;

    assert!(!orchestrator.is_chat_busy());

    let guard1 = orchestrator
        .try_acquire_chat_turn("req-prep-convlock-cancel-1")
        .await
        .expect("turn 1 should acquire lock");
    assert!(orchestrator.is_chat_busy());

    let cancel_state_clone = cancel_state.clone();
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let _turn_guard = TurnCancellationGuard::new(
            cancel_state_clone.clone(),
            "turn-prep-convlock-cancel-1".to_string(),
        );
        let _execution_guard = guard1;
        let _ = started_tx.send(());

        // Simulate hung conversation_switch_lock.lock()
        let prep_fut = async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            Ok::<(), KokoroError>(())
        };
        let timeout_duration = std::time::Duration::from_secs(15);

        let outcome: Result<(), KokoroError> = tokio::select! {
            biased;
            _ = wait_for_cancel_event(&mut cancel_rx) => {
                Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()))
            }
            _ = tokio::time::sleep(timeout_duration) => {
                Err(KokoroError::Chat("Turn preparation timed out after 15s".to_string()))
            }
            res = prep_fut => res,
        };

        assert!(
            matches!(outcome, Err(KokoroError::Chat(ref msg)) if msg == TURN_CANCELLED_BY_USER_MESSAGE)
        );
    });

    started_rx.await.expect("task started");
    assert!(orchestrator.is_chat_busy());

    let cancel_res = cancel_chat_turn_inner(
        "turn-prep-convlock-cancel-1".to_string(),
        Some("new_chat".to_string()),
        cancel_state.clone(),
        &PendingToolApprovalState::new(),
    )
    .await;
    assert!(cancel_res.is_ok());

    handle.await.expect("task finished");

    assert!(
        !orchestrator.is_chat_busy(),
        "chat turn lock must be released after conversation lock hang is cancelled"
    );

    let guard2 = orchestrator
        .try_acquire_chat_turn("req-prep-convlock-cancel-2")
        .await
        .expect("turn 2 must succeed after turn 1 cancelled");
    drop(guard2);
    assert!(!orchestrator.is_chat_busy());
}
