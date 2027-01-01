use super::{
    llm_config::{load_config, save_config, LlmConfig, LlmPreset, LlmProviderConfig},
    messages::user_text_message,
    service::{test_config_connection, LlmService},
};
use crate::lifecycle::AppLifecycle;
use serde_json::json;
use std::{collections::HashMap, path::Path};
use wiremock::{
    matchers::{method, path},
    Mock, MockServer, ResponseTemplate,
};

fn cfg(id: &str, url: &str, model: &str) -> LlmProviderConfig {
    LlmProviderConfig {
        id: id.into(),
        provider_type: "openai".into(),
        enabled: true,
        supports_native_tools: false,
        api_key: Some("synthetic-key".into()),
        api_key_env: None,
        base_url: Some(format!("{url}/v1")),
        model: Some(model.into()),
        extra: HashMap::new(),
    }
}
fn profile(active: &str, system: Option<&str>, providers: Vec<LlmProviderConfig>) -> LlmConfig {
    LlmConfig {
        active_provider: active.into(),
        system_provider: system.map(str::to_owned),
        system_model: None,
        providers,
        presets: vec![],
    }
}
async fn endpoint(answer: &str) -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("POST")).and(path("/v1/chat/completions"))
      .respond_with(ResponseTemplate::new(200).set_body_json(json!({
        "id":"synthetic","object":"chat.completion","created":1,"model":"fixture",
        "choices":[{"index":0,"message":{"role":"assistant","content":answer},"finish_reason":"stop"}]
      }))).mount(&server).await;
    server
}
async fn hits(server: &MockServer) -> usize {
    server.received_requests().await.unwrap().len()
}
fn start(config: LlmConfig, path: &Path) -> LlmService {
    LlmService::from_config_with_lifecycle(config, path.to_path_buf(), AppLifecycle::new())
}
fn saved(profile: &LlmConfig) -> (tempfile::TempDir, std::path::PathBuf, Vec<u8>) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("llm_config.json");
    save_config(&path, profile).unwrap();
    let bytes = std::fs::read(&path).unwrap();
    (dir, path, bytes)
}
#[tokio::test]
async fn ambiguous_id_is_rejected_before_probe_or_actual_startup_chat() {
    let a = endpoint("probe-a").await;
    let b = endpoint("actual-b").await;
    let c = profile(
        "dup",
        None,
        vec![
            cfg("dup", &a.uri(), "model-a"),
            cfg("dup", &b.uri(), "model-b"),
        ],
    );
    let (_temp, p, before) = saved(&c);
    let from_disk = load_config(&p);
    let probe = test_config_connection(from_disk.clone(), &AppLifecycle::new()).await;
    let svc = start(from_disk, &p);
    let (resolved, chat, system) = svc.execution_snapshot().await;
    assert_eq!(chat.id(), "dup");
    assert_eq!(system.id(), "dup");
    let reply = chat
        .chat(vec![user_text_message("synthetic actual input")], None)
        .await;
    let sys = system
        .chat(vec![user_text_message("synthetic system input")], None)
        .await;
    let direct_provider = svc.provider().await;
    assert_eq!(direct_provider.id(), "dup");
    let direct = direct_provider
        .chat(vec![user_text_message("synthetic active input")], None)
        .await;
    let direct_system_provider = svc.system_provider().await;
    assert_eq!(direct_system_provider.id(), "dup");
    let direct_system = direct_system_provider
        .chat(vec![user_text_message("synthetic memory input")], None)
        .await;
    let (ah, bh) = (hits(&a).await, hits(&b).await);
    assert!(probe.is_err() && svc.try_provider().await.is_err() && reply.is_err() && sys.is_err() && direct.is_err() && direct_system.is_err(),
       "Probe: {probe:?}; chat: {reply:?}; system: {sys:?}; direct: {direct:?}/{direct_system:?}; synthetic endpoint hits A={ah} B={bh}");
    assert_eq!((ah, bh), (0, 0));
    assert_eq!(resolved, c);
    assert_eq!(std::fs::read(&p).unwrap(), before);
}
#[tokio::test]
async fn rejecting_duplicate_update_preserves_previous_config_file_and_service() {
    let a = endpoint("a").await;
    let b = endpoint("b").await;
    let c = profile("current", None, vec![cfg("current", &a.uri(), "model-a")]);
    let (_temp, p, before) = saved(&c);
    let svc = start(load_config(&p), &p);
    let invalid = profile(
        "dup",
        None,
        vec![
            cfg("dup", &a.uri(), "model-a"),
            cfg("dup", &b.uri(), "model-b"),
        ],
    );
    assert!(svc.update_config(invalid).await.is_err());
    assert_eq!(svc.config().await, c);
    assert_eq!(std::fs::read(&p).unwrap(), before);
    assert_eq!(svc.try_provider().await.unwrap().id(), "current");
}
#[tokio::test]
async fn ambiguous_system_model_override_cannot_contact_either_system_instance() {
    let a = endpoint("healthy-active").await;
    let b = endpoint("system-first").await;
    let c = endpoint("system-last").await;
    let mut config = profile(
        "active",
        Some("system"),
        vec![
            cfg("active", &a.uri(), "model-a"),
            cfg("system", &b.uri(), "model-b"),
            cfg("system", &c.uri(), "model-c"),
        ],
    );
    config.system_model = Some("override".into());
    let (_temp, p, before) = saved(&config);
    let svc = start(load_config(&p), &p);
    let (resolved, chat, system) = svc.execution_snapshot().await;
    assert_eq!(chat.id(), "active");
    assert_eq!(system.id(), "system");
    assert_eq!(
        chat.chat(vec![user_text_message("synthetic")], None)
            .await
            .unwrap(),
        "healthy-active"
    );
    let response = system
        .chat(vec![user_text_message("synthetic memory")], None)
        .await;
    let direct_provider = svc.system_provider().await;
    assert_eq!(direct_provider.id(), "system");
    let direct = direct_provider
        .chat(vec![user_text_message("synthetic memory")], None)
        .await;
    assert!(
        response.is_err() && direct.is_err(),
        "snapshot={response:?} direct={direct:?}; system hits {} {}",
        hits(&b).await,
        hits(&c).await
    );
    assert_eq!((hits(&a).await, hits(&b).await, hits(&c).await), (1, 0, 0));
    assert_eq!(resolved, config);
    assert_eq!(std::fs::read(&p).unwrap(), before);
}
#[tokio::test]
async fn startup_healthy_selected_instances_survive_unrelated_duplicate_ids() {
    let healthy = endpoint("healthy").await;
    let stray = endpoint("stray").await;
    let c = profile(
        "active",
        None,
        vec![
            cfg("active", &healthy.uri(), "valid"),
            cfg("dup", &stray.uri(), "x"),
            cfg("dup", &stray.uri(), "y"),
        ],
    );
    let (_temp, p, before) = saved(&c);
    let svc = start(load_config(&p), &p);
    let (_, chat, system) = svc.execution_snapshot().await;
    assert_eq!(
        chat.chat(vec![user_text_message("probe")], None)
            .await
            .unwrap(),
        "healthy"
    );
    assert_eq!(
        system
            .chat(vec![user_text_message("system")], None)
            .await
            .unwrap(),
        "healthy"
    );
    assert_eq!((hits(&healthy).await, hits(&stray).await), (2, 0));
    assert_eq!(std::fs::read(&p).unwrap(), before);
}
#[tokio::test]
async fn disabled_duplicate_cannot_be_reenabled_implicitly_or_rewrite_saved_config() {
    let a = endpoint("first").await;
    let b = endpoint("second").await;
    let mut first = cfg("dup", &a.uri(), "model-a");
    first.enabled = false;
    let c = profile("dup", None, vec![first, cfg("dup", &b.uri(), "model-b")]);
    let (_temp, p, before) = saved(&c);
    let svc = start(load_config(&p), &p);
    assert_eq!(
        std::fs::read(&p).unwrap(),
        before,
        "malformed config was rewritten"
    );
    assert_eq!(svc.config().await, c);
    assert!(svc.try_provider().await.is_err());
}
#[tokio::test]
async fn malformed_saved_preset_is_rejected_without_affecting_healthy_active_read_only_runtime() {
    let a = endpoint("a").await;
    let b = endpoint("b").await;
    let mut c = profile("current", None, vec![cfg("current", &a.uri(), "x")]);
    c.presets.push(LlmPreset {
        id: "bad".into(),
        name: "bad".into(),
        active_provider: "dup".into(),
        system_provider: None,
        system_model: None,
        providers: vec![cfg("dup", &a.uri(), "x"), cfg("dup", &b.uri(), "y")],
    });
    let (_temp, p, before) = saved(&c);
    let probe = test_config_connection(c.clone(), &AppLifecycle::new()).await;
    assert!(
        probe.is_err(),
        "Malformed preset probe made {} requests to local A",
        hits(&a).await
    );
    assert_eq!(hits(&a).await, 0);
    let svc = start(load_config(&p), &p);
    assert_eq!(
        svc.try_provider()
            .await
            .unwrap()
            .chat(vec![user_text_message("probe")], None)
            .await
            .unwrap(),
        "a"
    );
    assert!(svc.update_config(c.clone()).await.is_err());
    assert_eq!(std::fs::read(&p).unwrap(), before);
}
#[tokio::test]
async fn same_id_in_distinct_valid_presets_is_not_an_ambiguous_current_identity() {
    let a = endpoint("current").await;
    let mut c = profile("current", None, vec![cfg("current", &a.uri(), "x")]);
    c.presets.push(LlmPreset {
        id: "p1".into(),
        name: "one".into(),
        active_provider: "current".into(),
        system_provider: None,
        system_model: None,
        providers: vec![cfg("current", &a.uri(), "old-x")],
    });
    c.presets.push(LlmPreset {
        id: "p2".into(),
        name: "two".into(),
        active_provider: "current".into(),
        system_provider: None,
        system_model: None,
        providers: vec![cfg("current", &a.uri(), "old-y")],
    });
    let (_temp, p, _) = saved(&c);
    let svc = start(load_config(&p), &p);
    assert_eq!(svc.try_provider().await.unwrap().id(), "current");
    assert!(test_config_connection(c.clone(), &AppLifecycle::new())
        .await
        .is_ok());
    assert!(svc.update_config(c).await.is_ok());
    assert_eq!(hits(&a).await, 1);
}
#[test]
fn fresh_default_preset_remains_explicit_openai_without_consulting_any_real_secret() {
    let config = LlmConfig::default();
    assert_eq!(config.active_provider, "openai");
    let entry = config.providers.iter().find(|p| p.id == "openai").unwrap();
    assert_eq!(entry.provider_type, "openai");
    assert!(entry.enabled);
}

#[tokio::test]
async fn malformed_profile_does_not_switch_missing_selection_but_keeps_explicit_healthy_system() {
    let healthy = endpoint("healthy-system").await;
    let stray = endpoint("stray").await;
    let c = profile(
        "missing-active",
        Some("healthy"),
        vec![
            cfg("healthy", &healthy.uri(), "system"),
            cfg("dup", &stray.uri(), "one"),
            cfg("dup", &stray.uri(), "two"),
        ],
    );
    let (_temp, p, before) = saved(&c);
    let svc = start(load_config(&p), &p);
    let (_, chat, system) = svc.execution_snapshot().await;
    assert_eq!(chat.id(), "missing-active");
    assert_eq!(system.id(), "healthy");
    assert!(svc.try_provider().await.is_err());
    let messages = vec![user_text_message("synthetic")];
    assert!(chat.chat_stream(messages.clone(), None).await.is_err());
    assert!(chat
        .chat_rich(messages.clone().into_iter().map(Into::into).collect(), None)
        .await
        .is_err());
    assert!(chat
        .chat_stream_with_tools_rich(messages.into_iter().map(Into::into).collect(), None, vec![])
        .await
        .is_err());
    assert_eq!(
        system
            .chat(vec![user_text_message("synthetic")], None)
            .await
            .unwrap(),
        "healthy-system"
    );
    assert_eq!((hits(&healthy).await, hits(&stray).await), (1, 0));
    assert_eq!(std::fs::read(&p).unwrap(), before);
}

#[tokio::test]
async fn explicit_repair_restores_the_selected_service_without_guessing() {
    let a = endpoint("previous-first").await;
    let b = endpoint("chosen").await;
    let c = profile(
        "dup",
        None,
        vec![cfg("dup", &a.uri(), "a"), cfg("dup", &b.uri(), "b")],
    );
    let (_temp, p, _) = saved(&c);
    let svc = start(load_config(&p), &p);
    assert!(svc.try_provider().await.is_err());
    let fixed = profile("chosen", None, vec![cfg("chosen", &b.uri(), "b")]);
    svc.update_config(fixed.clone()).await.unwrap();
    assert_eq!(load_config(&p), fixed);
    let provider = svc.try_provider().await.unwrap();
    assert_eq!(provider.id(), "chosen");
    assert_eq!(
        provider
            .chat(vec![user_text_message("synthetic")], None)
            .await
            .unwrap(),
        "chosen"
    );
    assert_eq!((hits(&a).await, hits(&b).await), (0, 1));
}

#[tokio::test]
async fn default_profile_initializes_without_any_actual_api_request_or_environment_secret() {
    let mut config = LlmConfig::default();
    for provider in &mut config.providers {
        // Preserve provider selection and endpoint, but never resolve the owner's env key.
        provider.api_key_env = None;
    }
    let (_temp, p, before) = saved(&config);
    let svc = start(load_config(&p), &p);
    let (resolved, chat, system) = svc.execution_snapshot().await;
    assert_eq!(chat.id(), "openai");
    assert_eq!(system.id(), "openai");
    assert_eq!(resolved, config);
    assert_eq!(std::fs::read(&p).unwrap(), before);
    // No request is performed: this control only checks default admission/selection.
}

#[tokio::test]
async fn blank_provider_identity_is_not_a_valid_selection_or_probe() {
    for blank in ["", "  \t"] {
        let a = endpoint("should-not-run").await;
        let c = profile(blank, None, vec![cfg(blank, &a.uri(), "x")]);
        let (_temp, p, before) = saved(&c);
        let svc = start(load_config(&p), &p);
        assert!(
            svc.try_provider().await.is_err(),
            "blank identity was admitted"
        );
        assert!(test_config_connection(c.clone(), &AppLifecycle::new())
            .await
            .is_err());
        let (_, chat, system) = svc.execution_snapshot().await;
        assert_eq!(chat.id(), blank);
        assert_eq!(system.id(), blank);
        assert!(chat
            .chat(vec![user_text_message("synthetic")], None)
            .await
            .is_err());
        assert_eq!(hits(&a).await, 0);
        assert_eq!(std::fs::read(&p).unwrap(), before);
    }
}

#[tokio::test]
async fn legacy_empty_active_still_resolves_enabled_valid_identity() {
    let a = endpoint("legacy-valid").await;
    let c = profile("", None, vec![cfg("valid", &a.uri(), "x")]);
    let (_temp, p, _) = saved(&c);
    let svc = start(load_config(&p), &p);
    assert_eq!(svc.try_provider().await.unwrap().id(), "valid");
    assert!(test_config_connection(c, &AppLifecycle::new())
        .await
        .is_ok());
    assert_eq!(hits(&a).await, 1);
}
