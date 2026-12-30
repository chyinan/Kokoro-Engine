use super::*;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use wiremock::{
    matchers::{method, path},
    Mock, MockServer, ResponseTemplate,
};

fn config(origin: &str) -> ProviderConfig {
    serde_json::from_value(json!({
        "id": "template:piper", "provider_type":"template_wav", "base_url":origin,
        "extra":{"template":{
            "schema_version":1,"id":"piper","revision":"1","driver":"http-json-wav@1","path":"/",
            "bindings":{"text":"utterance.text"}
        }}
    }))
    .unwrap()
}
fn wav() -> Vec<u8> {
    let mut bytes = Cursor::new(Vec::new());
    let mut w = hound::WavWriter::new(
        &mut bytes,
        hound::WavSpec {
            channels: 1,
            sample_rate: 24000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        },
    )
    .unwrap();
    w.write_sample(2i16).unwrap();
    w.finalize().unwrap();
    bytes.into_inner()
}
#[test]
fn no_template_control_of_destination_or_credentials() {
    let mut good = config("http://[::1]:5090");
    assert!(Connection::parse(&good).is_ok());
    for origin in [
        "https://localhost",
        "http://192.0.2.1",
        "http://example.test",
        "http://user@127.0.0.1",
        "http://2130706433:80",
        "http://127.1:1234",
        "http://127.0.0.1:0",
        "http://127.0.0.1/other/..",
        "http://127.0.0.1?key=value",
        "http://127.0.0.1/#fragment",
        "http://127.0.0.1/path",
    ] {
        assert!(Connection::parse(&config(origin)).is_err(), "{origin}");
    }
    for route in [
        "//example.test/path",
        "/../not-a-route",
        "/route?q=x",
        "/%2f",
        "/missing//segment",
    ] {
        let mut t = good.extra["template"].clone();
        t["path"] = json!(route);
        assert!(Template::parse(&t).is_err(), "{route}");
    }
    let mut t = good.extra["template"].clone();
    t["headers"] = json!({"example":"value"});
    assert!(Template::parse(&t).is_err());
    good.api_key = Some("unused".into());
    assert!(Connection::parse(&good).is_err());
}
#[test]
fn scoped_ids_and_typed_mappings() {
    let origin = "http://127.0.0.1:2400";
    assert!(validate_connections(&[config(origin), config(origin)]).is_err());
    let mut c = config(origin);
    c.provider_type = "other".into();
    assert!(validate_connections(std::slice::from_ref(&c)).is_ok());
    assert!(validate_connections(&[c, config(origin)]).is_err());
    let mut c = config(origin);
    c.model = Some("kokoro".into());
    c.default_voice = Some("af_bella".into());
    let t = c.extra.get_mut("template").unwrap();
    t["bindings"] = json!({"input":"utterance.text","voice":"voice.id","model":"connection.model"});
    t["fixed"] = json!({"stream":false,"response_format":"wav"});
    let c = Connection::parse(&c).unwrap();
    let body = |voice: Option<&str>| {
        c.body(
            "test",
            &TtsParams {
                voice: voice.map(str::to_string),
                ..Default::default()
            },
        )
    };
    assert_eq!(
        serde_json::from_slice::<Value>(&body(None).unwrap()).unwrap(),
        json!({"input":"test","voice":"af_bella","model":"kokoro","stream":false,"response_format":"wav"})
    );
    assert_eq!(
        body(Some("template:piper/af_bella")).unwrap(),
        body(None).unwrap()
    );
    assert!(body(Some("template:wrong/af_bella")).is_err());
}
#[test]
fn empty_required_local_binding_or_ambiguous_maps_are_rejected() {
    let mut c = config("http://127.0.0.1:1234");
    let t = c.extra.get_mut("template").unwrap();
    t["bindings"]["text_lang"] = json!("voice.language");
    let mut conflict = t.clone();
    conflict["fixed"] = json!({"text":"overwritten"});
    assert!(Template::parse(&conflict).is_err());
    let mut duplicate_text = t.clone();
    duplicate_text["bindings"]["other"] = json!("utterance.text");
    assert!(Template::parse(&duplicate_text).is_err());
    let mut script = t.clone();
    script["fixed"] = json!({"bad":{"not":"scalar"}});
    assert!(Template::parse(&script).is_err());
    assert!(Connection::parse(&c)
        .unwrap()
        .body("hello", &Default::default())
        .is_err());
}
#[test]
fn requires_a_complete_bounded_pcm_document() {
    let sample = wav();
    validate_wav(&sample).unwrap();
    assert!(validate_wav(&sample[..sample.len() - 1]).is_err());
    let mut wrong = sample.clone();
    wrong[34] = 8;
    assert!(validate_wav(&wrong).is_err());
    let mut longer = sample;
    longer[40..44].copy_from_slice(&400u32.to_le_bytes());
    assert!(validate_wav(&longer).is_err());
}
async fn chunked(body: Vec<u8>) -> String {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let (mut s, _) = listener.accept().await.unwrap();
        let mut input = [0u8; 2048];
        assert!(s.read(&mut input).await.unwrap() > 0);
        s.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\nContent-Type: audio/wav\r\n\r\n").await.unwrap();
        for data in body.chunks(16_384.min((body.len() / 2).max(1))) {
            s.write_all(format!("{:x}\r\n", data.len()).as_bytes())
                .await
                .unwrap();
            s.write_all(data).await.unwrap();
            s.write_all(b"\r\n").await.unwrap();
        }
        let _ = s.write_all(b"0\r\n\r\n").await;
    });
    origin
}
#[tokio::test]
async fn joins_network_chunks_into_one_validated_wav_and_checks_unknown_length() {
    use futures::StreamExt;
    let sample = wav();
    let origin = chunked(sample.clone()).await;
    let p = TemplateWav::new(&config(&origin)).unwrap();
    let (_tx, rx) = watch::channel(false);
    let mut chunks = p
        .synthesize_stream_for_request("hello", Default::default(), "one", rx)
        .await
        .unwrap();
    let part = chunks.next().await.unwrap().unwrap();
    assert_eq!(part.format, Some(AudioFormat::Wav));
    assert_eq!(part.data, sample);
    assert!(chunks.next().await.is_none());
    let origin = chunked(vec![0; MAX_CACHED_AUDIO_BYTES + 1]).await;
    let err = TemplateWav::new(&config(&origin))
        .unwrap()
        .synthesize("hello", Default::default())
        .await
        .unwrap_err();
    assert!(err.to_string().contains("playback limit"));
}
#[tokio::test]
async fn does_not_follow_redirect_or_echo_server_details_or_retry() {
    let first = MockServer::start().await;
    let second = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/"))
        .respond_with(
            ResponseTemplate::new(307)
                .insert_header("location", second.uri().as_str())
                .set_body_string("private response text"),
        )
        .expect(1)
        .mount(&first)
        .await;
    let p = TemplateWav::new(&config(&first.uri())).unwrap();
    let error = p
        .synthesize("hello", Default::default())
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("307") && !error.contains("private"));
    assert!(second.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn cancels_a_partial_wav_without_publishing_a_chunk() {
    let socket = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let endpoint = format!("http://{}", socket.local_addr().unwrap());
    let (partial_sent, partial_received) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        let (mut s, _) = socket.accept().await.unwrap();
        let mut request = [0u8; 2048];
        let read = s.read(&mut request).await.unwrap();
        let headers = String::from_utf8_lossy(&request[..read]).to_ascii_lowercase();
        assert!(!headers.contains("authorization:") && !headers.contains("cookie:"));
        s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 46\r\nContent-Type: audio/wav\r\nConnection: close\r\n\r\nRIFF").await.unwrap();
        s.flush().await.unwrap();
        partial_sent.send(()).unwrap();
        // Response has started, but cannot finish. Hold it until cancellation.
        let mut next = [0u8; 32];
        loop {
            match s.read(&mut next).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
        }
    });
    let provider = TemplateWav::new(&config(&endpoint)).unwrap();
    let (tx, rx) = watch::channel(false);
    tokio::time::timeout(Duration::from_secs(3), async {
        let (result, ()) = tokio::join!(
            provider.synthesize_stream_for_request("hello", TtsParams::default(), "partial", rx),
            async {
                partial_received.await.unwrap();
                tx.send_replace(true);
            }
        );
        assert!(matches!(result, Err(TtsError::Cancelled)));
        task.await.unwrap();
    })
    .await
    .expect("cancelling a partial response must drop the request promptly");
}

#[test]
fn mutable_server_asset_requires_a_local_revision_to_cache_but_never_transmits_it() {
    let mut c = config("http://127.0.0.1:5050");
    c.extra.get_mut("template").unwrap()["bindings"]["ref_audio_path"] =
        json!("voice.server_asset");
    c.extra.insert(
        "voice".into(),
        json!({"server_asset":"server-side/ref.wav"}),
    );
    assert!(!TemplateWav::new(&c).unwrap().cacheable());
    c.extra.get_mut("voice").unwrap()["server_asset_revision"] = json!("r1");
    let p = TemplateWav::new(&c).unwrap();
    assert!(p.cacheable());
    assert_eq!(
        serde_json::from_slice::<Value>(&p.connection.body("hi", &TtsParams::default()).unwrap())
            .unwrap(),
        json!({"text":"hi","ref_audio_path":"server-side/ref.wav"})
    );
    c.extra.get_mut("voice").unwrap()["server_asset_revision"] = json!("r2");
    assert_ne!(
        p.cache_key_salt(),
        TemplateWav::new(&c).unwrap().cache_key_salt()
    );
}

#[test]
fn json_fixed_whole_numbers_must_round_trip_through_the_settings_ui() {
    let c = config("http://127.0.0.1:12");
    let mut t = c.extra["template"].clone();
    t["fixed"] = json!({"steps":9_007_199_254_740_992u64});
    assert!(Template::parse(&t).is_err());
    t["fixed"]["steps"] = json!(9_007_199_254_740_991u64);
    assert!(Template::parse(&t).is_ok());
}

#[path = "community_contract_tests.rs"]
mod community_contract_tests;

#[path = "pcm_tests.rs"]
mod pcm_tests;
