use super::*;
use futures::StreamExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

fn pcm_config(origin: &str, rate: u32, channels: u8) -> ProviderConfig {
    let mut c = config(origin);
    let template = c.extra.get_mut("template").unwrap();
    template["driver"] = json!("http-json-pcm-s16le@1");
    template["pcm"] = json!({"sample_rate": rate, "channels": channels});
    c
}

#[test]
fn pcm_schema_requires_one_exact_format_and_preserves_wav() {
    let url = "http://127.0.0.1:8123";
    let pcm = pcm_config(url, 24000, 2);
    let p = TemplateWav::new(&pcm).unwrap();
    assert_eq!(
        p.output_format(),
        Some(AudioFormat::PcmS16Le {
            sample_rate: 24000,
            channels: 2
        })
    );
    assert!(p.capabilities().supports_streaming);
    let wav = TemplateWav::new(&config(url)).unwrap();
    assert_eq!(wav.output_format(), Some(AudioFormat::Wav));
    assert!(!wav.capabilities().supports_streaming);
    assert!(!wav.cache_key_salt().unwrap().contains("\"pcm\""));
    assert_ne!(wav.cache_key_salt(), p.cache_key_salt());
    for (rate, channels) in [(7999, 1), (192001, 1), (24000, 0), (24000, 3)] {
        assert!(TemplateWav::new(&pcm_config(url, rate, channels)).is_err());
    }
    for value in [
        Value::Null,
        json!({}),
        json!({"sample_rate":24000,"channels":1,"endian":"be"}),
        json!({"sample_rate":24000.5,"channels":1}),
    ] {
        let mut bad = pcm.clone();
        bad.extra.get_mut("template").unwrap()["pcm"] = value.clone();
        assert!(TemplateWav::new(&bad).is_err(), "{value}");
    }
    let mut missing = pcm.clone();
    missing
        .extra
        .get_mut("template")
        .unwrap()
        .as_object_mut()
        .unwrap()
        .remove("pcm");
    assert!(TemplateWav::new(&missing).is_err());
    let mut wrong = config(url);
    wrong.extra.get_mut("template").unwrap()["pcm"] = Value::Null;
    assert!(TemplateWav::new(&wrong).is_err());
    assert_ne!(
        p.cache_key_salt(),
        TemplateWav::new(&pcm_config(url, 48000, 2))
            .unwrap()
            .cache_key_salt()
    );
    assert_ne!(
        p.cache_key_salt(),
        TemplateWav::new(&pcm_config(url, 24000, 1))
            .unwrap()
            .cache_key_salt()
    );
}

async fn open_socket(listener: TcpListener) -> TcpStream {
    let (mut socket, _) = listener.accept().await.unwrap();
    let mut request = vec![];
    let mut buf = [0u8; 512];
    while !request.windows(4).any(|b| b == b"\r\n\r\n") {
        let n = socket.read(&mut buf).await.unwrap();
        assert!(n > 0);
        request.extend_from_slice(&buf[..n]);
        assert!(request.len() < 8192);
    }
    let body_start = request.windows(4).position(|b| b == b"\r\n\r\n").unwrap() + 4;
    let headers = String::from_utf8_lossy(&request[..body_start]).to_ascii_lowercase();
    assert!(!headers.contains("authorization:") && !headers.contains("cookie:"));
    let content_length = headers
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(key, _)| *key == "content-length")
        .map(|(_, value)| value.trim().parse::<usize>().unwrap())
        .unwrap();
    while request.len() < body_start + content_length {
        let n = socket.read(&mut buf).await.unwrap();
        assert!(n > 0);
        request.extend_from_slice(&buf[..n]);
    }

    socket
}

async fn send_chunk(socket: &mut TcpStream, bytes: &[u8]) -> std::io::Result<()> {
    socket
        .write_all(format!("{:x}\r\n", bytes.len()).as_bytes())
        .await?;
    socket.write_all(bytes).await?;
    socket.write_all(b"\r\n").await
}

#[tokio::test]
async fn pcm_first_playable_frames_precede_eof_and_fragmentation_is_exact() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    // Stereo, multiple signed values and split samples/frames.
    let data: Vec<u8> = (-15_001..15_002i16).flat_map(|n| n.to_le_bytes()).collect();
    // Avoid constructing an incomplete stereo frame.
    let data = data[..data.len() - data.len() % 4].to_vec();
    let expected = data.clone();
    let (release, gate) = oneshot::channel();
    let task = tokio::spawn(async move {
        let mut socket = open_socket(listener).await;
        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: audio/pcm\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").await.unwrap();
        // 200 ms of prefix available, then wait until a valid event is observed.
        for chunk in data[..19200].chunks(997) {
            send_chunk(&mut socket, chunk).await.unwrap();
        }
        gate.await.unwrap();
        for chunk in data[19200..].chunks(3001) {
            send_chunk(&mut socket, chunk).await.unwrap();
        }
        socket.write_all(b"0\r\n\r\n").await.unwrap();
    });
    let p = TemplateWav::new(&pcm_config(&url, 24000, 2)).unwrap();
    let (_cancel, rx) = watch::channel(false);
    tokio::time::timeout(Duration::from_secs(4), async {
        let mut stream = p
            .synthesize_stream_for_request("hello", Default::default(), "pcm", rx)
            .await
            .unwrap();
        let first = stream.next().await.unwrap().unwrap();
        assert_eq!(
            first.format,
            Some(AudioFormat::PcmS16Le {
                sample_rate: 24000,
                channels: 2
            })
        );
        assert!(!first.data.is_empty() && first.data.len() % 4 == 0);
        let mut actual = first.data;
        release.send(()).unwrap();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.unwrap();
            assert_eq!(
                chunk.format,
                Some(AudioFormat::PcmS16Le {
                    sample_rate: 24000,
                    channels: 2
                })
            );
            assert!(chunk.data.len() <= 16_384 && chunk.data.len() % 4 == 0);
            actual.extend(chunk.data);
        }
        assert_eq!(actual, expected);
        task.await.unwrap();
    })
    .await
    .expect("incremental PCM must be available before EOF");
}

#[tokio::test]
async fn pcm_rejects_partial_status_ambiguous_mime_and_encoded_response() {
    for headers in [
        "HTTP/1.1 206 Partial Content\r\nContent-Type: audio/pcm\r\n",
        "HTTP/1.1 200 OK\r\nContent-Range: bytes 0-3/8\r\nContent-Type: audio/pcm\r\n",
        "HTTP/1.1 200 OK\r\n",
        "HTTP/1.1 200 OK\r\nContent-Type: audio/L16\r\n",
        "HTTP/1.1 200 OK\r\nContent-Type: audio/pcm; rate=22050\r\n",
        "HTTP/1.1 200 OK\r\nContent-Type: audio/pcm\r\nContent-Type: audio/wav\r\n",
        "HTTP/1.1 200 OK\r\nContent-Type: audio/pcm\r\nContent-Encoding: gzip\r\n",
        "HTTP/1.1 200 OK\r\nContent-Type: audio/pcm\r\nContent-Encoding: identity\r\nContent-Encoding: identity\r\n",
    ] {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let worker = tokio::spawn(async move {
            let mut socket = open_socket(listener).await;
            let _ = socket.write_all(format!("{headers}Content-Length: 4\r\nConnection: close\r\n\r\n").as_bytes()).await;
            let _ = socket.write_all(&[1, 2, 3, 4]).await;
        });
        let p = TemplateWav::new(&pcm_config(&url, 24000, 1)).unwrap();
        assert!(p.synthesize_stream("hello", Default::default()).await.is_err(), "{headers}");
        worker.await.unwrap();
    }
}

#[tokio::test]
async fn pcm_rejects_empty_odd_oversized_and_overduration_bodies() {
    for (rate, channels, bytes, valid) in [
        (24000, 1, 0, false),
        (24000, 2, 5, false),
        (24000, 1, 999956, true),
        (24000, 1, 999958, false),
        (8000, 1, 480000, true),
        (8000, 1, 480002, false),
    ] {
        let mock = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/"))
            .respond_with(ResponseTemplate::new(200).set_body_raw(vec![0x5a; bytes], "audio/pcm"))
            .expect(1)
            .mount(&mock)
            .await;
        let result = TemplateWav::new(&pcm_config(&mock.uri(), rate, channels))
            .unwrap()
            .synthesize("hello", Default::default())
            .await;
        if valid {
            assert_eq!(result.unwrap(), vec![0x5a; bytes]);
        } else {
            assert!(result.is_err(), "{rate}/{channels}/{bytes}");
        }
    }
}

#[tokio::test]
async fn pcm_cumulative_unknown_length_and_late_invalid_eof_are_errors() {
    for (size, complete) in [(999958, true), (48001, true), (48000, false), (0, true)] {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let worker = tokio::spawn(async move {
            let mut socket = open_socket(listener).await;
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: audio/pcm\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").await.unwrap();
            let body = vec![0x5a; size];
            for bytes in body.chunks(16_000) {
                if send_chunk(&mut socket, bytes).await.is_err() {
                    return;
                }
            }
            if complete {
                let _ = socket.write_all(b"0\r\n\r\n").await;
            }
        });
        let p = TemplateWav::new(&pcm_config(&url, 24000, 1)).unwrap();
        let mut stream = p
            .synthesize_stream("hello", Default::default())
            .await
            .unwrap();
        let mut events = 0;
        let mut total = 0;
        loop {
            match stream.next().await {
                Some(Ok(chunk)) => {
                    assert!(chunk.data.len() <= 16384 && chunk.data.len() % 2 == 0);
                    events += 1;
                    total += chunk.data.len();
                }
                Some(Err(_)) => break,
                None => panic!("unexpected successful EOF for {size}/{complete}"),
            }
        }
        assert!(total <= 999956);
        if size > 0 {
            assert!(events > 0);
        }
        drop(stream);
        // The oversized body can be closed by the client before the server finishes.
        worker.await.unwrap();
    }
}

#[tokio::test]
async fn pcm_tiny_server_chunks_are_coalesced_and_complete_tail_is_retained() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let body: Vec<u8> = (0..9501i16).flat_map(|n| n.to_le_bytes()).collect();
    let expected = body.clone();
    let worker = tokio::spawn(async move {
        let mut socket = open_socket(listener).await;
        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: audio/pcm\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").await.unwrap();
        let mut framed = Vec::with_capacity(body.len() * 6 + 5);
        for byte in body {
            framed.extend_from_slice(b"1\r\n");
            framed.push(byte);
            framed.extend_from_slice(b"\r\n");
        }
        framed.extend_from_slice(b"0\r\n\r\n");
        socket.write_all(&framed).await.unwrap();
    });
    let p = TemplateWav::new(&pcm_config(&url, 24000, 1)).unwrap();
    let mut chunks = p
        .synthesize_stream("hello", Default::default())
        .await
        .unwrap();
    let mut actual = Vec::new();
    let mut count = 0;
    while let Some(chunk) = chunks.next().await {
        let chunk = chunk.unwrap();
        assert!(chunk.data.len() <= 16384 && chunk.data.len() % 2 == 0);
        actual.extend(chunk.data);
        count += 1;
    }
    assert_eq!(actual, expected);
    assert!(
        count <= 20,
        "fragmented response generated {count} IPC chunks"
    );
    worker.await.unwrap();
}

#[tokio::test]
async fn pcm_cancellation_and_deadline_interrupt_after_first_chunk() {
    for should_cancel in [true, false] {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let worker = tokio::spawn(async move {
            let mut socket = open_socket(listener).await;
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: audio/pcm\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").await.unwrap();
            send_chunk(&mut socket, &[0x5a; 960]).await.unwrap();
            let mut chunk = [0; 512];
            loop {
                match socket.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
        });
        let mut p = TemplateWav::new(&pcm_config(&url, 24000, 1)).unwrap();
        if !should_cancel {
            p.client = Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(1))
                .build()
                .unwrap();
        }
        let (cancel, rx) = watch::channel(false);
        let mut stream = p
            .synthesize_stream_for_request("hello", Default::default(), "pcm-cancel", rx)
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            assert_eq!(stream.next().await.unwrap().unwrap().data, vec![0x5a; 960]);
            if should_cancel {
                cancel.send_replace(true);
            }
            let result = stream.next().await.unwrap();
            if should_cancel {
                assert!(matches!(result, Err(TtsError::Cancelled)));
            } else {
                assert!(matches!(result, Err(TtsError::Timeout(_))));
            }
            drop(stream);
            worker.await.unwrap();
        })
        .await
        .expect("cancelled or timed out PCM body must be dropped");
    }
}

#[tokio::test]
async fn published_pcm_fixture_sends_exact_pinned_request() {
    use wiremock::matchers::body_json;
    let case: Value = serde_json::from_str(include_str!(
        "../../../../examples/voice-templates/tests/pcm-protocol-case.json"
    ))
    .unwrap();
    let template: Value = serde_json::from_str(include_str!(
        "../../../../examples/voice-templates/kokoro-fastapi-pcm.json"
    ))
    .unwrap();
    let mock = MockServer::start().await;
    let fixture = vec![0, 1, 0xff, 0x80, 0x34, 0x12];
    Mock::given(method("POST"))
        .and(path(case["endpoint"].as_str().unwrap()))
        .and(body_json(&case["expected"]))
        .respond_with(ResponseTemplate::new(200).set_body_raw(fixture.clone(), "audio/pcm"))
        .expect(1)
        .mount(&mock)
        .await;
    let mut config = pcm_config(&mock.uri(), 24000, 1);
    config.extra.insert("template".into(), template);
    config.model = case["connection"]["model"].as_str().map(String::from);
    config.default_voice = case["connection"]["default_voice"]
        .as_str()
        .map(String::from);
    let p = TemplateWav::new(&config).unwrap();
    let bytes = p
        .synthesize(case["utterance"].as_str().unwrap(), Default::default())
        .await
        .unwrap();
    assert_eq!(bytes, fixture);
}

#[tokio::test]
async fn pcm_rejects_transfer_codings_and_conflicting_framing() {
    for framing in [
        "Transfer-Encoding: gzip, chunked\r\n",
        "Transfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n",
        "Transfer-Encoding: chunked\r\nContent-Length: 4\r\n",
    ] {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let worker = tokio::spawn(async move {
            let mut socket = open_socket(listener).await;
            let _ = socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: audio/pcm\r\n{framing}Connection: close\r\n\r\n4\r\n\x1f\x7fAB\r\n0\r\n\r\n").as_bytes()).await;
        });
        let p = TemplateWav::new(&pcm_config(&url, 24000, 1)).unwrap();
        assert!(
            p.synthesize_stream("hello", Default::default())
                .await
                .is_err(),
            "{framing}"
        );
        worker.await.unwrap();
    }
}

#[tokio::test]
async fn already_cancelled_request_takes_precedence_over_invalid_text() {
    let server = MockServer::start().await;
    for pcm in [false, true] {
        let c = if pcm {
            pcm_config(&server.uri(), 24000, 1)
        } else {
            config(&server.uri())
        };
        let p = TemplateWav::new(&c).unwrap();
        let (_cancel, rx) = watch::channel(true);
        assert!(matches!(
            p.synthesize_stream_for_request("", Default::default(), "already-cancelled", rx)
                .await,
            Err(TtsError::Cancelled)
        ));
        let (sender, closed) = watch::channel(false);
        drop(sender);
        assert!(matches!(
            p.synthesize_stream_for_request("", Default::default(), "closed", closed)
                .await,
            Err(TtsError::Cancelled)
        ));
    }
    assert!(server.received_requests().await.unwrap().is_empty());
}
