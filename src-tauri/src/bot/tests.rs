//! Local integration checks for bot configuration and shared chat behavior.

use super::config::{
    load_bot_config_from_paths, save_bot_config_file_to_path, DISCORD_BOT_TOKEN_ENV,
    LINE_CHANNEL_ACCESS_TOKEN_ENV, LINE_CHANNEL_SECRET_ENV, TELEGRAM_BOT_TOKEN_ENV,
    WEBHOOK_BEARER_TOKEN_ENV,
};
use super::conversation::{
    map_webhook_conversation_to_character, prepare_bot_media_input, truncate_for_platform,
    BotRequestBinding,
};
use super::discord::discord_message_allowed_by_scope;
use super::http::normalize_path;
use super::webhook::{
    normalize_image_reference, parse_generic_webhook_payload, validate_generic_webhook_body,
    verify_webhook_bearer, webhook_conversation_key,
};
use super::*;
use crate::chat::persistence::{self, ExternalTurn};
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use warp::http::StatusCode;

#[tokio::test]
async fn webhook_transport_keeps_authentication_when_chat_is_unavailable() {
    let services = BotChatServices::new(None, None, None, None, Arc::new(|_: BotEvent| Ok(())));
    let config = WebhookBotConfig {
        enabled: true,
        bind_host: "127.0.0.1".into(),
        port: 0,
        bearer_token: Some("fixture-token".into()),
        ..Default::default()
    };
    let lifecycle = crate::lifecycle::AppLifecycle::new();
    let runtime = BotRuntimeService::new(
        BotConfig {
            webhook: config.clone(),
            ..Default::default()
        },
        lifecycle.scope(crate::lifecycle::TaskStage::Work, "bot"),
        lifecycle.scope(crate::lifecycle::TaskStage::Service, "bot"),
    );
    runtime
        .start_platform("webhook", services.clone())
        .await
        .unwrap();
    assert!(runtime.is_http_running().await);

    let body = bytes::Bytes::from_static(br#"{"text":"hello","request_id":"example"}"#);
    let unauthorized = handle_generic_webhook(config.clone(), None, body.clone(), &services).await;
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
    let unavailable =
        handle_generic_webhook(config, Some("Bearer fixture-token".into()), body, &services).await;
    assert_eq!(unavailable.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body = warp::hyper::body::to_bytes(unavailable.into_body())
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({"error": "Kokoro Engine chat is unavailable."}),
    );
    runtime.stop_platform("webhook").await.unwrap();
    assert!(!runtime.is_http_running().await);
}

#[tokio::test]
async fn webhook_confirms_listener_start_stop_and_immediate_restart() {
    use crate::lifecycle::{AppLifecycle, TaskStage};
    let occupied = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = occupied.local_addr().unwrap();
    let app = AppLifecycle::new();
    let runtime = BotRuntimeService::new(
        BotConfig {
            webhook: WebhookBotConfig {
                enabled: true,
                bind_host: addr.ip().to_string(),
                port: addr.port(),
                bearer_token: Some("fixture-token".into()),
                ..Default::default()
            },
            ..Default::default()
        },
        app.scope(TaskStage::Work, "bot"),
        app.scope(TaskStage::Service, "bot"),
    );
    let services = BotChatServices::new(None, None, None, None, Arc::new(|_: BotEvent| Ok(())));
    assert!(runtime.start_http(services.clone()).await.is_err());
    assert!(!runtime.is_http_running().await);
    drop(occupied);

    let (first, second) = tokio::join!(
        runtime.start_http(services.clone()),
        runtime.start_http(services.clone())
    );
    assert_ne!(first.is_ok(), second.is_ok());
    let path = normalize_path(&runtime.current_config().await.webhook.endpoint_path);
    let response = reqwest::Client::new()
        .post(format!("http://{addr}{path}"))
        .body(r#"{"text":"test"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(
        response.status().as_u16(),
        StatusCode::UNAUTHORIZED.as_u16()
    );

    runtime.stop_platform("webhook").await.unwrap();
    assert!(!runtime.is_http_running().await);
    assert!(tokio::net::TcpStream::connect(addr).await.is_err());
    runtime.start_http(services).await.unwrap();
    runtime.shutdown().await.unwrap();
    assert!(!runtime.is_http_running().await);
}

#[derive(Default)]
struct HeadlessProvider(std::sync::atomic::AtomicUsize);

type TextStream = std::pin::Pin<Box<dyn futures::Stream<Item = Result<String, String>> + Send>>;

#[async_trait::async_trait]
impl crate::llm::provider::LlmProvider for HeadlessProvider {
    async fn chat(
        &self,
        _: Vec<async_openai::types::chat::ChatCompletionRequestMessage>,
        _: Option<crate::llm::provider::LlmParams>,
    ) -> Result<String, String> {
        Ok("{}".into())
    }

    async fn chat_stream(
        &self,
        _: Vec<async_openai::types::chat::ChatCompletionRequestMessage>,
        _: Option<crate::llm::provider::LlmParams>,
    ) -> Result<TextStream, String> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(Box::pin(futures::stream::iter([
            Ok("fixture reply".into()),
        ])))
    }

    fn id(&self) -> &str {
        "headless-bot-fixture"
    }
}

#[tokio::test]
async fn webhook_implicit_default_keeps_legacy_history_and_character_boundaries() {
    use crate::llm::service::LlmService;

    let temp = tempfile::tempdir().unwrap();
    let state = Arc::new(AIOrchestrator::new("sqlite::memory:").await.unwrap());
    let provider = Arc::new(HeadlessProvider::default());
    let chat = ChatService::for_test(
        state.clone(),
        LlmService::for_test(provider.clone()),
        temp.path(),
    )
    .await;
    let services = BotChatServices::new(
        Some((chat, state.clone())),
        None,
        None,
        None,
        Arc::new(|_: BotEvent| Ok(())),
    );
    let send = |configured: Option<&str>, payload: Value| {
        let config = WebhookBotConfig {
            bearer_token: Some("fixture-token".into()),
            character_id: configured.map(str::to_owned),
            ..Default::default()
        };
        let services = &services;
        async move {
            let response = handle_generic_webhook(
                config,
                Some("Bearer fixture-token".into()),
                payload.to_string().into(),
                services,
            )
            .await;
            let status = response.status();
            let body = warp::hyper::body::to_bytes(response.into_body())
                .await
                .unwrap();
            (status, serde_json::from_slice::<Value>(&body).unwrap())
        }
    };
    let legacy = json!({
        "request_id": "legacy",
        "conversation_id": "shared-peer",
        "text": "Remember that I collect model trains.",
    });
    let first = send(None, legacy.clone()).await;
    assert_eq!(first.0, StatusCode::OK, "{first:?}");
    assert_eq!(first.1["character_id"], "default");
    assert_eq!(first.1["reply"], "fixture reply");

    let mut blank = legacy.clone();
    blank["character_id"] = "  ".into();
    state.set_character_id(" ".into()).await;
    assert_eq!(send(Some(" "), blank.clone()).await, first);
    blank["request_id"] = "legacy-followup".into();
    blank["text"] = "Thanks".into();
    let followup = send(Some(" "), blank).await;
    assert_eq!(followup.0, StatusCode::OK, "{followup:?}");
    assert_eq!(followup.1["conversation_id"], first.1["conversation_id"]);

    let transcript: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT c.character_id, m.role, m.content FROM conversation_messages m
         JOIN conversations c ON c.id=m.conversation_id WHERE c.id=? ORDER BY m.id",
    )
    .bind(first.1["conversation_id"].as_str().unwrap())
    .fetch_all(&state.db)
    .await
    .unwrap();
    assert_eq!(
        transcript
            .iter()
            .map(|(owner, role, text)| (owner.as_str(), role.as_str(), text.as_str()))
            .collect::<Vec<_>>(),
        [
            ("default", "user", "Remember that I collect model trains."),
            ("default", "assistant", "fixture reply"),
            ("default", "user", "Thanks"),
            ("default", "assistant", "fixture reply"),
        ]
    );
    for table in crate::commands::characters::CHARACTER_OWNED_TABLES {
        let count: i64 = sqlx::query_scalar(&format!(
            "SELECT COUNT(*) FROM {table} WHERE character_id='default'"
        ))
        .fetch_one(&state.db)
        .await
        .unwrap();
        assert_eq!(count, 0, "{table}");
    }

    let missing = json!({
        "request_id": "missing",
        "conversation_id": "shared-peer",
        "text": "This request must fail.",
    });
    for id in ["default", "unknown"] {
        let mut explicit = missing.clone();
        explicit["character_id"] = id.into();
        explicit["allow_implicit_webhook_default"] = true.into();
        assert_eq!(
            send(None, explicit).await,
            (
                StatusCode::BAD_REQUEST,
                json!({"error":"Chat character no longer exists"})
            )
        );
    }
    assert_eq!(
        send(Some("default"), missing.clone()).await.0,
        StatusCode::BAD_REQUEST
    );
    state.set_character_id("missing-active".into()).await;
    assert_eq!(send(None, missing).await.0, StatusCode::BAD_REQUEST);
    let character_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM characters")
        .fetch_one(&state.db)
        .await
        .unwrap();
    assert_eq!(character_count, 0);
    assert_eq!(provider.0.load(Ordering::SeqCst), 2);

    sqlx::query(
        "INSERT INTO characters(id,name) VALUES ('active','Active'), ('configured','Configured'),
         ('requested','Requested'), ('default','Saved default')",
    )
    .execute(&state.db)
    .await
    .unwrap();
    state.set_character_id("active".into()).await;
    assert_eq!(send(None, legacy.clone()).await.0, StatusCode::CONFLICT);

    let mut conversations = std::collections::HashSet::new();
    for (input, configured, expected) in [
        (None, None, "active"),
        (None, Some("configured"), "configured"),
        (Some(" requested "), Some("configured"), "requested"),
        (Some("default"), Some("configured"), "default"),
    ] {
        let mut payload = legacy.clone();
        payload["request_id"] = expected.into();
        if let Some(id) = input {
            payload["character_id"] = id.into();
        }
        let (status, reply) = send(configured, payload).await;
        assert_eq!(status, StatusCode::OK, "{reply}");
        assert_eq!(reply["character_id"], expected);
        let conversation = reply["conversation_id"].as_str().unwrap().to_owned();
        assert_eq!(
            first.1["conversation_id"].as_str() == Some(conversation.as_str()),
            expected == "default"
        );
        assert!(conversations.insert(conversation));
    }
    assert_eq!(provider.0.load(Ordering::SeqCst), 6);
}

#[tokio::test]
async fn headless_webhook_and_telegram_share_persisted_turns() {
    use crate::chat::persistence::{ExternalReplyImage, ExternalReplyMedia};
    use crate::llm::service::LlmService;
    use crate::telegram::bot::{submit_message, SessionMode};
    use teloxide::types::ChatId;

    let temp = tempfile::tempdir().unwrap();
    let state = Arc::new(AIOrchestrator::new("sqlite::memory:").await.unwrap());
    state.set_memory_enabled(false).await;
    sqlx::query("INSERT INTO characters(id, name) VALUES ('bot-fixture', 'Bot Fixture')")
        .execute(&state.db)
        .await
        .unwrap();
    let provider = Arc::new(HeadlessProvider::default());
    let llm = LlmService::for_test(provider.clone());
    let chat = ChatService::for_test(state.clone(), llm.clone(), temp.path()).await;
    let services = BotChatServices::new(
        Some((chat, state.clone())),
        None,
        None,
        None,
        Arc::new(|_: BotEvent| Ok(())),
    );
    let request = json!({
        "request_id": "1",
        "character_id": "bot-fixture",
        "conversation_id": "shared",
        "text": "first from webhook",
    });
    let call = |services: BotChatServices, request: Value| async move {
        let response = handle_generic_webhook(
            WebhookBotConfig {
                bearer_token: Some("fixture-token".into()),
                ..Default::default()
            },
            Some("Bearer fixture-token".into()),
            request.to_string().into(),
            &services,
        )
        .await;
        let status = response.status();
        let body = warp::hyper::body::to_bytes(response.into_body())
            .await
            .unwrap();
        (status, serde_json::from_slice::<Value>(&body).unwrap())
    };
    let (status, first) = call(services.clone(), request.clone()).await;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert_eq!(first["reply"], "fixture reply");
    assert_eq!(first["character_id"], "bot-fixture");
    let conversation = first["conversation_id"].as_str().unwrap();
    let mode = SessionMode::Desktop {
        character_id: "bot-fixture".into(),
        conversation_id: conversation.into(),
    };
    let telegram = submit_message(
        &services.chat().unwrap().service,
        ChatId(42),
        1,
        "second from telegram",
        vec![],
        &mode,
        "bot-fixture",
    )
    .await
    .unwrap();
    assert_eq!(telegram.status.as_deref(), Some("completed"));
    assert_eq!(telegram.conversation_id, conversation);
    assert_eq!(telegram.text, "fixture reply");
    assert_ne!(
        telegram.client_request_id.as_deref(),
        first["request_id"].as_str()
    );
    assert!(telegram.assistant_message_id.is_some());

    // Simulate output media already saved for this request. A fresh
    // journal must replay the persisted bytes without requesting the LLM.
    let media = ExternalReplyMedia {
        images: vec![ExternalReplyImage {
            prompt: "stored image".into(),
            mime_type: "image/png".into(),
            file_name: "stored.png".into(),
            data_base64: crate::moderation::fixture_image()
                .split_once(',')
                .unwrap()
                .1
                .into(),
        }],
        ..Default::default()
    };
    sqlx::query("UPDATE conversation_messages SET metadata=json_set(metadata,'$.external_reply_media',json(?)) WHERE conversation_id=? AND role='assistant' AND json_extract(metadata,'$.chat_save_id')=?")
        .bind(serde_json::to_string(&media).unwrap())
        .bind(conversation)
        .bind(format!("{}:assistant", first["request_id"].as_str().unwrap()))
        .execute(&state.db)
        .await
        .unwrap();
    let restarted = BotChatServices {
        chat: Some(BotChatAccess {
            service: ChatService::for_test(state.clone(), llm, temp.path()).await,
            orchestrator: state.clone(),
        }),
        ..services
    };
    let (status, replay) = call(restarted, request).await;
    assert_eq!(status, StatusCode::OK, "{replay}");
    let mut expected = first.clone();
    expected["images"] = serde_json::to_value(media.images).unwrap();
    assert_eq!(replay, expected);
    assert_eq!(provider.0.load(Ordering::SeqCst), 2);
    let transcript: Vec<(String, String)> = sqlx::query_as(
        "SELECT role, content FROM conversation_messages WHERE conversation_id=? ORDER BY id",
    )
    .bind(conversation)
    .fetch_all(&state.db)
    .await
    .unwrap();
    assert_eq!(
        transcript
            .iter()
            .map(|(role, content)| (role.as_str(), content.as_str()))
            .collect::<Vec<_>>(),
        [
            ("user", "first from webhook"),
            ("assistant", "fixture reply"),
            ("user", "second from telegram"),
            ("assistant", "fixture reply"),
        ]
    );
}

#[tokio::test]
async fn media_replay_skips_preparation_and_keeps_text_identity_for_all_generic_platforms() {
    for platform in ["webhook", "line", "discord"] {
        for fail_save in [false, true] {
            let state = AIOrchestrator::new("sqlite::memory:")
                .await
                .unwrap()
                .clone();
            let binding = BotRequestBinding::new(
                &state,
                platform,
                Some("default"),
                Some("chat"),
                Some("message"),
            )
            .await
            .unwrap();
            let prepared = prepare_bot_media_input(&state, &binding, "caption", || async {
                Ok((
                    "caption\n\nVoice message transcript: Original, transcript!".into(),
                    vec!["image".into()],
                ))
            })
            .await
            .unwrap();
            let turn = ExternalTurn::begin_with_input_text(
                &state,
                "default",
                binding.conversation_id.clone(),
                binding.request_id.clone(),
                &prepared.text,
                false,
                prepared.input_text.as_deref(),
            )
            .await
            .unwrap();
            if fail_save {
                sqlx::query("CREATE TRIGGER fail_media_reply BEFORE INSERT ON conversation_messages WHEN NEW.role='assistant' BEGIN SELECT RAISE(ABORT,'final failure'); END").execute(&state.db).await.unwrap();
            }
            assert_eq!(
                turn.save_reply(&state, "reply", None).await.is_err(),
                fail_save
            );
            if fail_save {
                sqlx::query("DROP TRIGGER fail_media_reply")
                    .execute(&state.db)
                    .await
                    .unwrap();
            }
            for _ in 0..2 {
                let replay = prepare_bot_media_input(&state, &binding, "caption", || async {
                    panic!("saved input must bypass STT and attachment download")
                })
                .await
                .unwrap();
                assert_eq!(replay.text, prepared.text);
                assert!(replay.images.is_empty());
                let turn = ExternalTurn::begin_with_input_text(
                    &state,
                    "default",
                    binding.conversation_id.clone(),
                    binding.request_id.clone(),
                    &replay.text,
                    false,
                    replay.input_text.as_deref(),
                )
                .await
                .unwrap();
                assert_eq!(turn.previous_reply.unwrap().text, "reply");
            }
            assert!(matches!(
                prepare_bot_media_input(&state, &binding, "edited caption", || async {
                    panic!("conflict before preparation")
                })
                .await,
                Err(KokoroError::Validation(_))
            ));
            let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM conversation_messages")
                .fetch_one(&state.db)
                .await
                .unwrap();
            assert_eq!(rows, 2);
            // Text-only requests retain their original full-content check.
            assert!(ExternalTurn::begin(
                &state,
                "default",
                binding.conversation_id.clone(),
                binding.request_id.clone(),
                "different text",
                false
            )
            .await
            .is_err());
        }
    }
}

#[tokio::test]
async fn failed_media_preparation_does_not_admit_identity_and_lookup_is_scoped() {
    let state = AIOrchestrator::new("sqlite::memory:")
        .await
        .unwrap()
        .clone();
    let binding = BotRequestBinding::new(
        &state,
        "webhook",
        Some("default"),
        Some("chat"),
        Some("message"),
    )
    .await
    .unwrap();
    assert!(prepare_bot_media_input(&state, &binding, "", || async {
        Err(KokoroError::Stt("unavailable".into()))
    })
    .await
    .is_err());
    assert!(
        ExternalTurn::saved_user_message(&state, "default", &binding.request_id)
            .await
            .unwrap()
            .is_none()
    );
    let prepared = prepare_bot_media_input(&state, &binding, "", || async {
        Ok(("transcript".into(), vec![]))
    })
    .await
    .unwrap();
    ExternalTurn::begin_with_input_text(
        &state,
        "default",
        binding.conversation_id.clone(),
        binding.request_id.clone(),
        &prepared.text,
        false,
        prepared.input_text.as_deref(),
    )
    .await
    .unwrap();
    assert!(matches!(
        BotRequestBinding::new(&state, "webhook", Some("other"), Some("chat"), Some("message")).await,
        Err(KokoroError::Chat(error)) if error.starts_with("chat_request_conflict:")
    ));
    for (character, chat, request) in [
        ("default", "other", "message"),
        ("default", "chat", "other"),
    ] {
        let other = BotRequestBinding::new(
            &state,
            "webhook",
            Some(character),
            Some(chat),
            Some(request),
        )
        .await
        .unwrap();
        let input = prepare_bot_media_input(&state, &other, "", || async {
            Ok(("new input".into(), vec![]))
        })
        .await
        .unwrap();
        assert_eq!(input.text, "new input");
    }
    sqlx::query("INSERT INTO conversation_messages (conversation_id,role,content,metadata,created_at) VALUES (?,'user','legacy transcript',?,'now')")
        .bind(&binding.conversation_id)
        .bind(serde_json::json!({"source":"webhook","client_request_id":persistence::legacy_external_identity("webhook", "chat", "legacy")}).to_string())
        .execute(&state.db).await.unwrap();
    // Binding precedes the download/transcription callback for every adapter.
    for character in ["default", "other"] {
        assert!(matches!(
            BotRequestBinding::new(&state, "webhook", Some(character), Some("chat"), Some("legacy")).await,
            Err(KokoroError::Chat(error)) if error.starts_with("chat_request_conflict:")
        ));
    }
    sqlx::query("DROP TABLE conversation_messages")
        .execute(&state.db)
        .await
        .unwrap();
    assert!(matches!(
        prepare_bot_media_input(&state, &binding, "", || async {
            panic!("lookup failure must not start media")
        })
        .await,
        Err(KokoroError::ChatPersistence(_))
    ));
}

#[test]
fn bot_config_defaults_cover_all_non_telegram_platforms() {
    let config = BotConfig::default();
    assert_eq!(config.selected_platform, "telegram");
    assert_eq!(
        config.telegram.bot_token_env.as_deref(),
        Some("TELEGRAM_BOT_TOKEN")
    );
    assert_eq!(
        config.discord.bot_token_env.as_deref(),
        Some("DISCORD_BOT_TOKEN")
    );
    assert!(!config.discord.send_voice_reply);
    assert_eq!(
        config.line.channel_access_token_env.as_deref(),
        Some("LINE_CHANNEL_ACCESS_TOKEN")
    );
    assert_eq!(config.line.webhook_path, "/line/webhook");
    assert_eq!(config.webhook.bind_host, "127.0.0.1");
    assert_eq!(config.webhook.port, 8787);
    assert!(!config.webhook.send_voice_reply);
}

#[test]
fn bot_config_deserializes_partial_files_with_defaults() {
    let config: BotConfig = serde_json::from_str(r#"{"selected_platform":"discord"}"#).unwrap();
    assert_eq!(config.selected_platform, "discord");
    assert!(config.discord.allow_direct_messages);
    assert!(!config.discord.send_voice_reply);
    assert_eq!(config.webhook.endpoint_path, "/webhook/message");
    assert!(!config.webhook.send_voice_reply);
}

#[test]
fn bot_config_normalization_enforces_fixed_env_names() {
    let mut config = BotConfig::default();
    config.telegram.bot_token_env = Some("CUSTOM_TELEGRAM".to_string());
    config.discord.bot_token_env = Some("CUSTOM_DISCORD".to_string());
    config.line.channel_access_token_env = Some("CUSTOM_LINE_TOKEN".to_string());
    config.line.channel_secret_env = Some("CUSTOM_LINE_SECRET".to_string());
    config.webhook.bearer_token_env = Some("CUSTOM_WEBHOOK".to_string());

    let normalized = normalize_bot_config_envs(config);

    assert_eq!(
        normalized.telegram.bot_token_env.as_deref(),
        Some(TELEGRAM_BOT_TOKEN_ENV)
    );
    assert_eq!(
        normalized.discord.bot_token_env.as_deref(),
        Some(DISCORD_BOT_TOKEN_ENV)
    );
    assert_eq!(
        normalized.line.channel_access_token_env.as_deref(),
        Some(LINE_CHANNEL_ACCESS_TOKEN_ENV)
    );
    assert_eq!(
        normalized.line.channel_secret_env.as_deref(),
        Some(LINE_CHANNEL_SECRET_ENV)
    );
    assert_eq!(
        normalized.webhook.bearer_token_env.as_deref(),
        Some(WEBHOOK_BEARER_TOKEN_ENV)
    );
}

#[test]
fn load_bot_config_migrates_legacy_telegram_and_removes_old_file() {
    let temp_dir = tempfile::tempdir().expect("temp dir");
    let bot_path = temp_dir.path().join("bot_config.json");
    let legacy_path = temp_dir.path().join("telegram_config.json");
    let legacy = crate::telegram::TelegramConfig {
        enabled: true,
        bot_token: Some("legacy-token".to_string()),
        bot_token_env: Some("CUSTOM_TELEGRAM_ENV".to_string()),
        allowed_chat_ids: vec![12345],
        send_voice_reply: true,
        character_id: Some("hiyori".to_string()),
    };

    std::fs::write(
        &legacy_path,
        serde_json::to_string(&legacy).expect("legacy should serialize"),
    )
    .expect("write legacy config");

    let config = load_bot_config_from_paths(&bot_path, &legacy_path);

    assert!(bot_path.exists());
    assert!(!legacy_path.exists());
    assert!(config.telegram.enabled);
    assert_eq!(config.telegram.bot_token.as_deref(), Some("legacy-token"));
    assert_eq!(
        config.telegram.bot_token_env.as_deref(),
        Some(TELEGRAM_BOT_TOKEN_ENV)
    );
    assert_eq!(config.telegram.allowed_chat_ids, vec![12345]);
    assert!(config.telegram.send_voice_reply);
    assert_eq!(config.telegram.character_id.as_deref(), Some("hiyori"));

    let saved: BotConfig =
        serde_json::from_str(&std::fs::read_to_string(&bot_path).expect("read saved bot config"))
            .expect("saved bot config should deserialize");
    assert_eq!(saved.telegram, config.telegram);
}

#[test]
fn load_bot_config_keeps_existing_telegram_when_already_configured() {
    let temp_dir = tempfile::tempdir().expect("temp dir");
    let bot_path = temp_dir.path().join("bot_config.json");
    let legacy_path = temp_dir.path().join("telegram_config.json");
    let mut current = BotConfig::default();
    current.telegram.bot_token = Some("current-token".to_string());
    save_bot_config_file_to_path(&bot_path, &current).expect("save current bot config");
    std::fs::write(&legacy_path, "{not json").expect("write invalid legacy config");

    let config = load_bot_config_from_paths(&bot_path, &legacy_path);

    assert_eq!(config.telegram.bot_token.as_deref(), Some("current-token"));
    assert!(legacy_path.exists());
}

#[test]
fn bot_telegram_missing_or_invalid_config_never_grants_a_default_chat() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("bot_config.json");
    let legacy = temp.path().join("telegram_config.json");
    for contents in [
        None,
        Some("{}"),
        Some(r#"{"telegram":{"enabled":true}}"#),
        Some("not json"),
        Some(r#"{"telegram":{"allowed_chat_ids":["*"]}}"#),
    ] {
        if let Some(contents) = contents {
            std::fs::write(&path, contents).unwrap();
        }
        assert!(load_bot_config_from_paths(&path, &legacy)
            .telegram
            .allowed_chat_ids
            .is_empty());
    }
}

#[test]
fn bot_telegram_running_with_empty_whitelist_does_not_restore_legacy_grants() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("bot_config.json");
    let legacy = temp.path().join("telegram_config.json");
    let mut current = BotConfig::default();
    current.telegram.enabled = true;
    save_bot_config_file_to_path(&path, &current).unwrap();
    std::fs::write(&legacy, r#"{"allowed_chat_ids":[123,-1001234567890]}"#).unwrap();

    assert!(load_bot_config_from_paths(&path, &legacy)
        .telegram
        .allowed_chat_ids
        .is_empty());
    assert!(legacy.exists());
}

#[test]
fn bot_telegram_committed_defaults_do_not_restore_legacy_grants() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("bot_config.json");
    let legacy = temp.path().join("telegram_config.json");
    let current = BotConfig {
        revision: 1,
        ..Default::default()
    };
    save_bot_config_file_to_path(&path, &current).unwrap();
    std::fs::write(&legacy, r#"{"allowed_chat_ids":[123,-1001234567890]}"#).unwrap();

    assert_eq!(
        load_bot_config_from_paths(&path, &legacy),
        normalize_bot_config_envs(current)
    );
    assert!(legacy.exists());
}

#[tokio::test]
async fn bot_telegram_recovered_revision_does_not_restore_legacy_grants() {
    use crate::lifecycle::{AppLifecycle, TaskStage};

    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("bot_config.json");
    let backup = temp.path().join(".bot_config.json.backup");
    let legacy = temp.path().join("telegram_config.json");
    let mut expected = normalize_bot_config_envs(BotConfig {
        revision: 5,
        ..Default::default()
    });
    expected
        .qq
        .allowed_user_openids
        .push("approved-qq-user".into());
    save_bot_config_file_to_path(&backup, &expected).unwrap();
    std::fs::write(&legacy, r#"{"allowed_chat_ids":[123,-1001234567890]}"#).unwrap();
    assert!(!path.exists());

    let app = AppLifecycle::new();
    let work = app.scope(TaskStage::Work, "bot");
    let service = app.scope(TaskStage::Service, "bot");
    let runtime = BotRuntimeService::with_config_path(
        load_bot_config_from_paths(&path, &legacy),
        work.clone(),
        service.clone(),
        path.clone(),
    );
    let telegram = TelegramService::new(&runtime, work, service);
    let persisted: BotConfig = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(persisted, expected);
    assert_eq!(runtime.current_config().await, expected);
    assert_eq!(telegram.get_config().await, expected.telegram);
    assert!(legacy.exists());
}

#[test]
fn bot_normalize_image_reference_accepts_urls_and_wraps_base64() {
    assert_eq!(
        normalize_image_reference("https://example.com/a.png", "image/png").as_deref(),
        Some("https://example.com/a.png")
    );
    assert_eq!(
        normalize_image_reference("abcd", "image/png").as_deref(),
        Some("data:image/png;base64,abcd")
    );
}

#[test]
fn bot_discord_empty_channel_allowlist_allows_dm_only() {
    let mut config = DiscordBotConfig::default();
    assert!(discord_message_allowed_by_scope(&config, "123", true));
    assert!(!discord_message_allowed_by_scope(&config, "123", false));

    config.allow_direct_messages = false;
    assert!(!discord_message_allowed_by_scope(&config, "123", true));

    config.allowed_channel_ids = vec!["123".to_string()];
    assert!(discord_message_allowed_by_scope(&config, "123", false));
    assert!(!discord_message_allowed_by_scope(&config, "999", false));
}

#[test]
fn webhook_bearer_auth_requires_exact_bearer_token() {
    assert!(verify_webhook_bearer(Some("Bearer secret"), Some("secret")).is_ok());
    assert_eq!(
        verify_webhook_bearer(None, Some("secret")).unwrap_err(),
        "Missing Authorization header"
    );
    assert_eq!(
        verify_webhook_bearer(Some("Basic secret"), Some("secret")).unwrap_err(),
        "Invalid bearer token"
    );
    assert!(verify_webhook_bearer(None, None).is_err());
}

#[test]
fn review_r18_webhook_without_configured_token_must_reject_requests() {
    assert!(verify_webhook_bearer(None, None).is_err());
    assert!(verify_webhook_bearer(Some("Bearer test-value"), Some("  ")).is_err());
}

#[test]
fn review_r18_webhook_sessions_must_separate_platforms() {
    let first = webhook_conversation_key(
        Some("private"),
        Some("same-user"),
        Some("same-user"),
        Some("platform-a"),
    );
    let second = webhook_conversation_key(
        Some("private"),
        Some("same-user"),
        Some("same-user"),
        Some("platform-b"),
    );
    assert_ne!(
        first, second,
        "platform identity must participate in session identity"
    );
}

#[test]
fn review_r18_explicit_private_session_must_not_be_shadowed_by_sender() {
    let first = webhook_conversation_key(
        Some("private"),
        Some("session-a"),
        Some("same-user"),
        Some("astrbot"),
    );
    let second = webhook_conversation_key(
        Some("private"),
        Some("session-b"),
        Some("same-user"),
        Some("astrbot"),
    );
    assert_ne!(
        first, second,
        "AstrBot platform_session must reach persistence identity"
    );
}

#[test]
fn webhook_payload_parser_normalizes_text_images_and_audio() {
    let parsed = parse_generic_webhook_payload(
        br#"{
            "message": "  hello  ",
            "images": ["https://example.com/photo.png", "abcd"],
            "image_mime_type": "image/png",
            "audio_base64": "aGVsbG8=",
            "audio_format": "wav",
            "conversation_type": "private",
            "user_id": "user-7"
        }"#,
    )
    .expect("valid webhook payload");

    assert_eq!(parsed.text, "hello");
    assert_eq!(
        parsed.images,
        vec![
            "https://example.com/photo.png".to_string(),
            "data:image/png;base64,abcd".to_string()
        ]
    );
    assert_eq!(parsed.audio.as_deref(), Some(&b"hello"[..]));
    assert_eq!(parsed.audio_format.as_deref(), Some("wav"));
    assert_eq!(
        parsed.conversation_key.as_deref(),
        Some("private:unknown:user-7")
    );
}

#[test]
fn webhook_payload_parser_maps_group_identity_before_persistence() {
    let parsed = parse_generic_webhook_payload(
        br#"{
            "text": "hello",
            "conversation_type": "group",
            "conversation_id": "group-42",
            "user_id": "user-7"
        }"#,
    )
    .expect("valid group webhook payload");

    assert_eq!(
        parsed.conversation_key.as_deref(),
        Some("group:unknown:group-42")
    );
    assert_eq!(
        map_webhook_conversation_to_character("char-2", parsed.conversation_key.as_deref()),
        "char-2:group:unknown:group-42"
    );
}

#[test]
fn webhook_payload_parser_falls_back_to_conversation_when_user_is_blank() {
    let parsed = parse_generic_webhook_payload(
        br#"{
            "text": "hello",
            "conversation_type": "private",
            "conversation_id": "private-session-9",
            "user_id": "   "
        }"#,
    )
    .expect("valid private webhook payload");

    assert_eq!(
        parsed.conversation_key.as_deref(),
        Some("private:unknown:private-session-9")
    );
}

#[test]
fn webhook_payload_parser_returns_json_error_for_malformed_input() {
    let error = parse_generic_webhook_payload(br#"{"text":"unterminated}"#)
        .expect_err("malformed JSON must be rejected");

    assert!(error.starts_with("Invalid JSON:"));
}

#[test]
fn webhook_payload_parser_rejects_empty_text_without_media() {
    let error = parse_generic_webhook_payload(br#"{"text":"   "}"#)
        .expect_err("empty webhook messages must be rejected");

    assert_eq!(error, "Missing text or media");
}

#[test]
fn webhook_payload_parser_rejects_invalid_image_base64() {
    let error = parse_generic_webhook_payload(
        br#"{"image_base64":"not*base64","image_mime_type":"image/png"}"#,
    )
    .expect_err("invalid image base64 must be rejected");

    assert!(error.starts_with("Invalid image base64:"));
}

#[test]
fn webhook_body_limit_rejects_payloads_over_four_megabytes() {
    let body = vec![b'x'; MAX_GENERIC_WEBHOOK_BODY_BYTES + 1];

    assert_eq!(
        validate_generic_webhook_body(&body).unwrap_err(),
        "Webhook body exceeds the 4194304 byte limit"
    );
}

#[test]
fn webhook_keeps_image_field_order_and_audio_default() {
    let parsed = parse_generic_webhook_payload(
        br#"{
        "image": "https://example.test/a.png", "image_mime_type": "image/png",
        "images": ["AQID", "data:image/jpeg;base64,BAUG"], "image_base64": "BwgJ",
        "audio_base64": "aGVsbG8="
    }"#,
    )
    .unwrap();
    assert_eq!(
        parsed.images,
        [
            "https://example.test/a.png",
            "data:image/png;base64,AQID",
            "data:image/jpeg;base64,BAUG",
            "data:image/png;base64,BwgJ",
        ]
    );
    assert_eq!(parsed.audio_format.as_deref(), Some("ogg"));
}

#[test]
fn reply_limits_preserve_complete_multibyte_characters() {
    assert_eq!(truncate_for_platform("你好🙂", 3), "你好🙂");
    assert_eq!(truncate_for_platform("你好🙂。", 3), "你好🙂...");
}
