use super::*;
use serde_json::json;
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, accept_hdr_async};

const VLLM: &[u8] = include_bytes!("../../examples/live-templates/vllm-openai-live.json");
const GEMINI: &[u8] = include_bytes!("../../examples/live-templates/gemini-live-interactions.json");
const MINI: &[u8] = include_bytes!("../../examples/live-templates/minicpm-native-f32.json");

fn config(endpoint: SocketAddr) -> LocalConnection<'static> {
    LocalConnection {
        endpoint,
        bearer: Some("only-synthetic-test-token"),
        timeout: Duration::from_secs(3),
        init: InitValues {
            model: Some("fixture-model"),
            voice: Some("fixture-voice"),
            role_speech_instruction: "fictional role fixture",
        },
    }
}

fn verify_vllm(evidence: Evidence<'_>) -> bool {
    match evidence {
        Evidence::Ready { session_id, raw } => {
            session_id == "fixture"
                && raw["session"]["audio"]["format"]["type"] == "audio/pcm"
                && raw["session"]["audio"]["format"]["rate"] == 24000
        }
        Evidence::Confirmation { session_id, raw } => {
            session_id == "fixture" && raw["pcm_s16_24k"] == true && raw["tools"] == false
        }
        Evidence::Payload {
            session_id,
            stream_id,
            raw,
        } => {
            session_id == "fixture"
                && stream_id.is_none()
                && raw["type"] == "session.output_audio.delta"
        }
        _ => false,
    }
}
async fn read_json(socket: &mut WebSocketStream<TcpStream>) -> Value {
    serde_json::from_slice(
        LocalSession::read(socket)
            .await
            .unwrap()
            .unwrap()
            .as_bytes(),
    )
    .unwrap()
}
async fn ready(socket: &mut WebSocketStream<TcpStream>) {
    LocalSession::send(
        socket,
        json!({"type":"session.started","session":{"id":"fixture",
        "audio":{"format":{"type":"audio/pcm","rate":24000}}}}),
    )
    .await
    .unwrap();
    LocalSession::send(
        socket,
        json!({"type":"info","code":"capabilities",
        "pcm_s16_24k":true,"tools":false}),
    )
    .await
    .unwrap();
}

#[tokio::test]
#[allow(
    clippy::result_large_err,
    reason = "The tungstenite accept_hdr_async Callback API fixes the HTTP ErrorResponse type"
)]
async fn actual_websocket_roundtrip_binds_auth_role_and_backpressure_to_one_owner() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = listener.local_addr().unwrap();
    let bytes: Vec<u8> = (0..19200).map(|n| (n % 251) as u8).collect();
    let sent = bytes.clone();
    let peer = tokio::spawn(async move {
        let tcp = listener.accept().await.unwrap().0;
        let mut socket = accept_hdr_async(
            tcp,
            |request: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
                assert_eq!(request.uri().path(), "/v1/live/sessions");
                assert_eq!(
                    request.headers()[AUTHORIZATION],
                    "Bearer only-synthetic-test-token"
                );
                Ok(response)
            },
        )
        .await
        .unwrap();
        let init = read_json(&mut socket).await;
        assert_eq!(init["session"]["instructions"], "fictional role fixture");
        assert_eq!(init["session"]["audio"]["output"]["voice"], "fixture-voice");
        assert_eq!(init["session"]["model"], "fixture-model");
        ready(&mut socket).await;
        let input = read_json(&mut socket).await;
        assert_eq!(input["type"], "session.input_audio.append");
        assert_eq!(input["audio"], "AQD+/w==");
        for body in [&sent[..], &[2u8, 0][..]] {
            LocalSession::send(
                &mut socket,
                json!({"type":"session.output_audio.delta",
                "delta": STANDARD.encode(body)}),
            )
            .await
            .unwrap();
        }
        assert_eq!(read_json(&mut socket).await["type"], "session.close");
    });
    let template = CompiledTemplate::parse_json(VLLM).unwrap();
    let registry = VoiceMediaRegistry::default();
    let lease = registry.reserve_live("mock-host").unwrap();
    let mut checker = verify_vllm;
    let mut session = LocalSession::open(
        &template,
        &registry,
        lease.clone(),
        config(endpoint),
        CancellationToken::new(),
        &mut checker,
    )
    .await
    .unwrap();
    assert!(registry.reserve_live("other").is_err());
    let mut duplicate_check = verify_vllm;
    let mut duplicate = config(endpoint);
    duplicate.timeout = Duration::from_millis(50);
    let err = LocalSession::open(
        &template,
        &registry,
        lease.clone(),
        duplicate,
        CancellationToken::new(),
        &mut duplicate_check,
    )
    .await
    .err()
    .unwrap();
    assert_eq!(err.to_string(), "Live transport already bound or stale");
    assert!(registry.live_is_current(&lease));
    session.append(&[1, 0, 254, 255]).await.unwrap();
    assert_eq!(session.receive().await.unwrap(), LocalEvent::Buffered(9600));
    assert_eq!(session.receive().await.unwrap(), LocalEvent::Backpressure);
    assert!(session.drain(|_| 0).unwrap().is_none());
    let first = session
        .drain(|n| {
            assert_eq!(n, 8192);
            5520
        })
        .unwrap()
        .unwrap();
    assert_eq!((first.output, first.seq, first.sample_offset), (0, 0, 0));
    assert_eq!(session.receive().await.unwrap(), LocalEvent::Backpressure);
    let second = session.drain(|n| n).unwrap().unwrap();
    assert_eq!(
        (second.output, second.seq, second.sample_offset),
        (0, 1, 5520)
    );
    let mut recovered = first.bytes;
    recovered.extend(second.bytes);
    assert_eq!(recovered, bytes);
    assert_eq!(session.receive().await.unwrap(), LocalEvent::Buffered(1));
    assert_eq!(session.drain(|n| n).unwrap().unwrap().bytes, [2, 0]);
    let _ = session.close().await; // remote receipt is not local cleanup
    assert!(!registry.live_is_current(&lease));
    assert!(registry.reserve_live("other").is_err());
    peer.await.unwrap();
    assert!(registry.finish_live_close(&lease, true)); // no acquired devices in this fixture
    assert!(registry.reserve_live("other").is_ok());
}

#[tokio::test]
#[allow(
    clippy::result_large_err,
    reason = "The tungstenite accept_hdr_async Callback API fixes the HTTP ErrorResponse type"
)]
async fn same_transport_compiles_another_dialect_without_admitting_tools() {
    // This copy explicitly requests no tools, unlike the unmodified example.
    // These negotiation records are mock evidence, not vendor certification.
    let mut raw: Value = serde_json::from_slice(GEMINI).unwrap();
    raw["requested_tools"] = json!("none");
    let template = CompiledTemplate::parse_json(raw.to_string().as_bytes()).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = listener.local_addr().unwrap();
    let peer = tokio::spawn(async move {
        let tcp = listener.accept().await.unwrap().0;
        let mut socket = accept_hdr_async(
            tcp,
            |request: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
                assert_eq!(request.uri().path(), "/v1beta/interactions/live");
                assert!(!request.headers().contains_key(AUTHORIZATION));
                Ok(response)
            },
        )
        .await
        .unwrap();
        let init = read_json(&mut socket).await;
        assert_eq!(init["event_type"], "interaction.create");
        assert_eq!(init["system_instruction"], "fictional role fixture");
        assert_eq!(
            init["generation_config"]["audio_config"]["input_stream"],
            "audio/pcm;rate=16000"
        );
        LocalSession::send(
            &mut socket,
            json!({"event_type":"interaction.created","interaction_id":"a",
            "input_rate":16000,"output_rate":24000}),
        )
        .await
        .unwrap();
        assert_eq!(
            read_json(&mut socket).await["event_type"],
            "input.audio.append"
        );
        LocalSession::send(
            &mut socket,
            json!({"event_type":"output.audio.append","stream_id":"approved","data":"AQACAA=="}),
        )
        .await
        .unwrap();
        assert_eq!(
            read_json(&mut socket).await["event_type"],
            "interaction.complete"
        );
    });
    let registry = VoiceMediaRegistry::default();
    let lease = registry.reserve_live("mock").unwrap();
    let mut verify = |e: Evidence<'_>| match e {
        Evidence::Ready { session_id, raw } => {
            session_id == "a" && raw["input_rate"] == 16000 && raw["output_rate"] == 24000
        }
        Evidence::Payload {
            session_id,
            stream_id,
            ..
        } => session_id == "a" && stream_id == Some("approved"),
        _ => false,
    };
    let mut cfg = config(endpoint);
    cfg.bearer = None;
    let mut s = LocalSession::open(
        &template,
        &registry,
        lease.clone(),
        cfg,
        CancellationToken::new(),
        &mut verify,
    )
    .await
    .unwrap();
    s.append(&[1, 0]).await.unwrap();
    assert_eq!(s.receive().await.unwrap(), LocalEvent::Buffered(2));
    assert_eq!(s.drain(|n| n).unwrap().unwrap().bytes, [1, 0, 2, 0]);
    let _ = s.close().await;
    peer.await.unwrap();
}

#[tokio::test]
async fn rejects_unapproved_capabilities_and_non_loopback_before_connecting() {
    let registry = VoiceMediaRegistry::default();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = listener.local_addr().unwrap();
    let mut verify = verify_vllm;
    for (raw, endpoint, error) in [
        (
            VLLM,
            "203.0.113.1:9999".parse().unwrap(),
            "Only explicit numeric loopback endpoints are supported",
        ),
        (GEMINI, endpoint, "Live tools are not enabled here"),
        (MINI, endpoint, "Unsupported Live capture format"),
    ] {
        let template = CompiledTemplate::parse_json(raw).unwrap();
        let lease = registry.reserve_live("mock").unwrap();
        let error_actual = LocalSession::open(
            &template,
            &registry,
            lease.clone(),
            config(endpoint),
            CancellationToken::new(),
            &mut verify,
        )
        .await
        .err()
        .unwrap();
        assert_eq!(error_actual.to_string(), error);
        assert!(!registry.live_is_current(&lease));
        assert!(registry.finish_live_close(&lease, true));
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(25), listener.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn missing_confirmation_timeout_and_error_text_redacted() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = listener.local_addr().unwrap();
    // Hold the connection after the first handshake receipt.
    let peer = tokio::spawn(async move {
        let mut socket = accept_async(listener.accept().await.unwrap().0)
            .await
            .unwrap();
        let _ = read_json(&mut socket).await;
        LocalSession::send(
            &mut socket,
            json!({"type":"session.started","session":{"id":"fixture",
            "audio":{"format":{"type":"audio/pcm","rate":24000}}}}),
        )
        .await
        .unwrap();
        let _ = socket.next().await;
    });
    let template = CompiledTemplate::parse_json(VLLM).unwrap();
    let registry = VoiceMediaRegistry::default();
    let lease = registry.reserve_live("mock").unwrap();
    let mut cfg = config(endpoint);
    cfg.timeout = Duration::from_millis(250);
    let mut verify = verify_vllm;
    let error = LocalSession::open(
        &template,
        &registry,
        lease.clone(),
        cfg,
        CancellationToken::new(),
        &mut verify,
    )
    .await
    .err()
    .unwrap();
    assert_eq!(error.to_string(), "Live transport timed out");
    assert!(!registry.live_is_current(&lease));
    peer.await.unwrap();
    assert!(registry.reserve_live("other").is_err());
}

#[tokio::test]
async fn cancel_and_late_packet_do_not_escape_native_generation() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = listener.local_addr().unwrap();
    let peer = tokio::spawn(async move {
        let mut socket = accept_async(listener.accept().await.unwrap().0)
            .await
            .unwrap();
        let _ = read_json(&mut socket).await;
        ready(&mut socket).await;
        while socket.next().await.is_some() {}
    });
    let template = CompiledTemplate::parse_json(VLLM).unwrap();
    let registry = VoiceMediaRegistry::default();
    let lease = registry.reserve_live("mock").unwrap();
    let token = CancellationToken::new();
    let copy = token.clone();
    let mut verify = verify_vllm;
    let mut s = LocalSession::open(
        &template,
        &registry,
        lease.clone(),
        config(endpoint),
        token,
        &mut verify,
    )
    .await
    .unwrap();
    let (result, ()) = tokio::join!(s.receive(), async {
        tokio::time::sleep(Duration::from_millis(15)).await;
        copy.cancel();
    });
    assert_eq!(result.unwrap_err().to_string(), "Live transport cancelled");
    assert!(s.drain(|_| panic!("late drain")).unwrap().is_none());
    assert!(s.append(&[1, 0]).await.is_err());
    drop(s);
    assert!(registry.finish_live_close(&lease, true));
    let next = registry.reserve_live("next").unwrap();
    assert!(!registry.begin_live_close(&lease));
    assert!(registry.live_is_current(&next));
    peer.await.unwrap();
}

#[tokio::test]
async fn malformed_or_oversized_peer_messages_and_server_errors_fail_closed() {
    for message in [
        Message::Binary(vec![1, 2].into()),
        Message::Text("x".repeat(MAX_MESSAGE + 1).into()),
        Message::Text(r#"{"type":"error","message":"only-synthetic-test-token"}"#.into()),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = listener.local_addr().unwrap();
        let peer = tokio::spawn(async move {
            let mut socket = accept_async(listener.accept().await.unwrap().0)
                .await
                .unwrap();
            let _ = read_json(&mut socket).await;
            ready(&mut socket).await;
            let _ = socket.send(message).await;
        });
        let registry = VoiceMediaRegistry::default();
        let lease = registry.reserve_live("mock").unwrap();
        let template = CompiledTemplate::parse_json(VLLM).unwrap();
        let mut verify = verify_vllm;
        let mut s = LocalSession::open(
            &template,
            &registry,
            lease.clone(),
            config(endpoint),
            CancellationToken::new(),
            &mut verify,
        )
        .await
        .unwrap();
        let error = s.receive().await.unwrap_err().to_string();
        assert!(!error.contains("only-synthetic-test-token"));
        assert!(!registry.live_is_current(&lease));
        assert!(s.drain(|_| panic!("terminal drain")).unwrap().is_none());
        peer.await.unwrap();
    }
}

#[tokio::test]
#[allow(
    clippy::result_large_err,
    reason = "The tungstenite accept_hdr_async Callback API fixes the HTTP ErrorResponse type"
)]
async fn closing_lease_during_upgrade_never_sends_role_init() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = listener.local_addr().unwrap();
    let registry = VoiceMediaRegistry::default();
    let lease = registry.reserve_live("mock").unwrap();
    let peer_registry = registry.clone();
    let peer_lease = lease.clone();
    let peer = tokio::spawn(async move {
        let mut socket = accept_hdr_async(
            listener.accept().await.unwrap().0,
            move |_: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
                assert!(peer_registry.begin_live_close(&peer_lease));
                Ok(response)
            },
        )
        .await
        .unwrap();
        assert!(
            !matches!(
                tokio::time::timeout(Duration::from_millis(300), socket.next()).await,
                Ok(Some(Ok(Message::Text(_))))
            ),
            "role sent after lease close"
        );
    });
    let template = CompiledTemplate::parse_json(VLLM).unwrap();
    let mut verify = verify_vllm;
    let error = LocalSession::open(
        &template,
        &registry,
        lease.clone(),
        config(endpoint),
        CancellationToken::new(),
        &mut verify,
    )
    .await
    .err()
    .unwrap();
    assert_eq!(error.to_string(), "Stale Live media lease");
    peer.await.unwrap();
    assert!(registry.finish_live_close(&lease, true));
}

#[tokio::test]
async fn cancellation_on_confirmation_never_returns_an_open_transport() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = listener.local_addr().unwrap();
    let peer = tokio::spawn(async move {
        let mut socket = accept_async(listener.accept().await.unwrap().0)
            .await
            .unwrap();
        let _ = read_json(&mut socket).await;
        ready(&mut socket).await;
        while socket.next().await.is_some() {}
    });
    let template = CompiledTemplate::parse_json(VLLM).unwrap();
    let registry = VoiceMediaRegistry::default();
    let lease = registry.reserve_live("mock").unwrap();
    let token = CancellationToken::new();
    let cancel = token.clone();
    let mut verify = |evidence: Evidence<'_>| {
        if matches!(evidence, Evidence::Confirmation { .. }) {
            cancel.cancel();
        }
        verify_vllm(evidence)
    };
    let error = LocalSession::open(
        &template,
        &registry,
        lease.clone(),
        config(endpoint),
        token,
        &mut verify,
    )
    .await
    .err()
    .unwrap();
    assert_eq!(error.to_string(), "Live transport cancelled");
    peer.await.unwrap();
    assert!(registry.finish_live_close(&lease, true));
}

#[tokio::test]
async fn cancellation_inside_host_reservation_never_returns_pcm() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = listener.local_addr().unwrap();
    let peer = tokio::spawn(async move {
        let mut socket = accept_async(listener.accept().await.unwrap().0)
            .await
            .unwrap();
        let _ = read_json(&mut socket).await;
        ready(&mut socket).await;
        LocalSession::send(
            &mut socket,
            json!({"type":"session.output_audio.delta","delta":"AQACAA=="}),
        )
        .await
        .unwrap();
        while socket.next().await.is_some() {}
    });
    let template = CompiledTemplate::parse_json(VLLM).unwrap();
    let registry = VoiceMediaRegistry::default();
    let lease = registry.reserve_live("mock").unwrap();
    let token = CancellationToken::new();
    let cancel = token.clone();
    let mut verify = verify_vllm;
    let mut session = LocalSession::open(
        &template,
        &registry,
        lease.clone(),
        config(endpoint),
        token,
        &mut verify,
    )
    .await
    .unwrap();
    assert_eq!(session.receive().await.unwrap(), LocalEvent::Buffered(2));
    assert!(session
        .drain(|n| {
            cancel.cancel();
            n
        })
        .unwrap()
        .is_none());
    assert!(!registry.live_is_current(&lease));
    drop(session);
    peer.await.unwrap();
    assert!(registry.finish_live_close(&lease, true));
}
