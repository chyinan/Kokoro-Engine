use crate::stt::{
    config::{load_config, SttConfig},
    interface::{AudioChunk, AudioSource},
    service::SttService,
};
use serde_json::json;
use std::{fs, sync::Arc};
use wiremock::{matchers::path, Mock, MockServer, ResponseTemplate};

#[tokio::test]
async fn damaged_stt_storage_never_authorizes_a_cloud_default_or_a_stale_write() {
    let srv = MockServer::start().await;
    Mock::given(path("/inference"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"text":"restored"})))
        .expect(1)
        .mount(&srv)
        .await;
    let audio = AudioSource::Chunk(AudioChunk {
        samples: Arc::new(vec![0.; 512]),
        sample_rate: 16000,
    });
    let local:SttConfig=serde_json::from_value(json!({"active_provider":"my-local","providers":[{"id":"my-local","provider_type":"whisper_cpp","base_url":srv.uri()}]})).unwrap();
    let good = serde_json::to_vec(&local).unwrap();
    // Presence, not just a successfully parsed document, distinguishes a new profile.
    for (primary, backup_name, backup) in [
        (Some(b"{broken".as_slice()), None, None),
        (
            Some(b"{bad".as_slice()),
            Some(".stt.json.backup"),
            Some(b"[bad".as_slice()),
        ),
        (None, Some("stt.json.backup"), Some(b"bad")),
        (None, Some(".stt.json.123.backup"), Some(b"bad")),
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("stt.json");
        if let Some(v) = primary {
            fs::write(&f, v).unwrap();
        }
        if let Some(n) = backup_name {
            fs::write(tmp.path().join(n), backup.unwrap()).unwrap();
        }
        let safe = load_config(&f);
        assert!(
            safe.providers.iter().all(|p| !p.enabled) && safe.active_provider.is_empty(),
            "preexisting damaged storage was given a default destination"
        );
        let startup = SttService::init_from_config(&safe).await;
        assert!(startup.transcribe(&audio, None).await.is_err());
        let old = SttService::init_from_config(&local).await;
        assert!(old.try_load_config_with_defaults(&f).await.is_err());
        let view = old.load_config_with_defaults(&f).await;
        assert!(view.providers.iter().all(|p| !p.enabled));
        assert!(
            old.transcribe(&audio, None).await.is_err(),
            "settings must disarm a stale live route"
        );
        assert!(
            old.save_and_reload(&f, local.clone()).await.is_err(),
            "stale panel must not overwrite damage"
        );
        let stale_save = SttService::init_from_config(&local).await;
        assert!(stale_save.save_and_reload(&f, local.clone()).await.is_err());
        assert!(stale_save.transcribe(&audio, None).await.is_err());
        assert_eq!(fs::read(&f).ok().as_deref(), primary);
        if let Some(n) = backup_name {
            assert_eq!(fs::read(tmp.path().join(n)).unwrap(), backup.unwrap());
        }
    }
    assert!(srv.received_requests().await.unwrap().is_empty());
    let tmp = tempfile::tempdir().unwrap();
    let f = tmp.path().join("stt.json");
    let fresh = load_config(&f);
    assert_eq!(fresh.active_provider, "openai_whisper");
    assert!(fresh
        .providers
        .iter()
        .any(|p| p.id == "openai_whisper" && p.enabled));
    assert!(!f.exists());
    fs::write(&f, b"{broken").unwrap();
    fs::write(tmp.path().join(".stt.json.backup"), &good).unwrap();
    let restored = load_config(&f);
    assert_eq!(restored.active_provider, "my-local");
    assert_eq!(fs::read(&f).unwrap(), good);
    let svc = SttService::init_from_config(&restored).await;
    assert_eq!(svc.transcribe(&audio, None).await.unwrap().text, "restored");
}

#[tokio::test]
async fn saved_input_destinations_are_never_synthesized_from_a_missing_providers_field() {
    let temp = tempfile::tempdir().unwrap();
    let f = temp.path().join("stt_config.json");
    let b = temp.path().join(".stt_config.json.backup");
    let s = MockServer::start().await;
    let audio = AudioSource::Chunk(AudioChunk {
        samples: Arc::new(vec![0.; 512]),
        sample_rate: 16000,
    });
    for broken in [
        r#"{}"#,
        r#"{"active_provider":"openai_whisper"}"#,
        r#"{"providers":{}}"#,
        r#"{"providers":[],"providers":[]}"#,
    ] {
        fs::write(&f, broken).unwrap();
        fs::write(&b, r#"{"active_provider":"openai_whisper"}"#).unwrap();
        assert!(
            super::load(&f).is_err(),
            "persisted shape {broken} must not invent a provider list"
        );
        assert!(super::save(&f, &SttConfig::default()).is_err());
        let c = load_config(&f);
        assert!(c.providers.is_empty());
        let srv = SttService::init_from_config(&c).await;
        assert!(srv.transcribe(&audio, None).await.is_err());
        assert_eq!(fs::read_to_string(&f).unwrap(), broken);
    }
    fs::remove_file(&f).unwrap();
    assert!(
        super::load(&f).is_err(),
        "bad backup is not a fresh profile"
    );
    fs::write(&f, r#"{"providers":[]}"#).unwrap();
    let empty = super::load(&f).unwrap();
    assert!(empty.providers.is_empty());
    assert!(SttService::init_from_config(&empty)
        .await
        .transcribe(&audio, None)
        .await
        .is_err());
    // Missing active_provider is a valid historical file if it supplies the actual list.
    let legacy = json!({"providers":[{"id":"openai_whisper","provider_type":"whisper_cpp","base_url":s.uri()}]});
    let good = serde_json::to_vec(&legacy).unwrap();
    fs::write(&f, b"{}").unwrap();
    fs::write(&b, &good).unwrap();
    let restored = super::load(&f).unwrap();
    assert_eq!(restored.active_provider, "openai_whisper");
    assert_eq!(fs::read(&f).unwrap(), good);
    assert!(s.received_requests().await.unwrap().is_empty());
    Mock::given(path("/inference"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"text":"old local"})))
        .expect(1)
        .mount(&s)
        .await;
    let srv = SttService::init_from_config(&restored).await;
    assert_eq!(
        srv.transcribe(&audio, None).await.unwrap().text,
        "old local"
    );
}
