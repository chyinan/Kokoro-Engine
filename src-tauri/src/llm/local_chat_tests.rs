use super::{
    llm_config::{LlmConfig, LlmProviderConfig},
    messages::{assistant_tool_calls_message, tool_result_message, user_text_message},
    provider::{LlmChatMessage, LlmProvider, LlmStreamEvent, LlmToolDefinition},
    service::LlmService,
};
use crate::lifecycle::AppLifecycle;
use futures::StreamExt;
use serde_json::{json, Value};
use std::{collections::HashMap, path::PathBuf, sync::Arc};
use wiremock::{
    matchers::{body_partial_json, header, method, path},
    Mock, MockServer, ResponseTemplate,
};

fn config(kind: &str, id: &str, model: &str, server: &MockServer) -> LlmProviderConfig {
    LlmProviderConfig {
        id: id.into(),
        provider_type: kind.into(),
        enabled: true,
        // Per-connection UI setting, not a claim about the model.
        supports_native_tools: false,
        api_key: None,
        api_key_env: None,
        base_url: Some(if kind == "openai" {
            format!("{}/v1", server.uri())
        } else {
            server.uri()
        }),
        model: Some(model.into()),
        extra: HashMap::new(),
    }
}
fn service(providers: Vec<LlmProviderConfig>, system_provider: Option<String>) -> LlmService {
    LlmService::from_config_with_lifecycle(
        LlmConfig {
            active_provider: providers[0].id.clone(),
            system_provider,
            providers,
            ..LlmConfig::default()
        },
        PathBuf::new(),
        AppLifecycle::new(),
    )
}
fn completion(content: &str) -> Value {
    json!({
        "id":"chatcmpl-1", "object":"chat.completion","created":1,"model":"test",
        "choices":[{"index":0,"message":{"role":"assistant","content":content},"finish_reason":"stop"}]
    })
}
fn sse(delta: Value, reason: Option<&str>) -> String {
    format!(
        "data: {}\n\n",
        json!({
            "id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"test",
            "choices":[{"index":0,"delta":delta,"finish_reason":reason}]
        })
    )
}
fn tools() -> Vec<LlmToolDefinition> {
    vec![LlmToolDefinition {
        name: "wave".into(),
        description: "Fixture tool only".into(),
        parameters: vec![],
    }]
}
async fn local(kind: &str, server: &MockServer) -> Arc<dyn LlmProvider> {
    service(vec![config(kind, kind, "test", server)], None)
        .try_provider()
        .await
        .unwrap()
}
#[tokio::test]
async fn configured_local_instances_keep_exact_ids_endpoints_and_models() {
    for kind in ["ollama", "llama_cpp"] {
        let a = MockServer::start().await;
        let b = MockServer::start().await;
        let auth = if kind == "ollama" {
            "Bearer ollama"
        } else {
            "Bearer llama.cpp"
        };
        for (server, model, answer) in [(&a, "model-a", "answer-a"), (&b, "model-b", "answer-b")] {
            Mock::given(method("POST"))
                .and(path("/v1/chat/completions"))
                .and(header("authorization", auth))
                .and(body_partial_json(json!({"model":model})))
                .respond_with(ResponseTemplate::new(200).set_body_json(completion(answer)))
                .expect(1)
                .mount(server)
                .await;
        }
        let s = service(
            vec![
                config(kind, "local-a", "model-a", &a),
                config(kind, "local-b", "model-b", &b),
            ],
            Some("local-b".into()),
        );
        // Same immutable provider snapshot used by the production chat application.
        let (cfg, chat, system) = s.execution_snapshot().await;
        assert_eq!(
            chat.chat(vec![user_text_message("probe")], None)
                .await
                .unwrap(),
            "answer-a"
        );
        assert_eq!(
            system
                .chat(vec![user_text_message("probe")], None)
                .await
                .unwrap(),
            "answer-b"
        );
        assert_eq!(chat.id(), "local-a");
        assert_eq!(system.id(), "local-b");
        assert!(
            !cfg.providers
                .iter()
                .find(|p| p.id == chat.id())
                .unwrap()
                .supports_native_tools
        );
    }
}
async fn rich_stream_yields_reasoning_then_complete_tool(kind: &str) {
    {
        let server = MockServer::start().await;
        let wire_key = if kind == "ollama" {
            "reasoning"
        } else {
            "reasoning_content"
        };
        let body = sse(json!({(wire_key):"analysis"}), None)
            + &sse(json!({"content":"one"}), None)
            + &sse(
                json!({"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"wave","arguments":"{"}}]}),
                None,
            )
            + &sse(
                json!({"tool_calls":[{"index":0,"function":{"arguments":"}"}}]}),
                None,
            )
            + &sse(json!({}), Some("tool_calls"));
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .respond_with(ResponseTemplate::new(200).set_body_raw(body, "text/event-stream"))
            .expect(1)
            .mount(&server)
            .await;
        let p = local(kind, &server).await;
        let e = p
            .chat_stream_with_tools_rich(vec![user_text_message("probe").into()], None, tools())
            .await
            .unwrap()
            .collect::<Vec<_>>()
            .await;
        assert!(
            matches!(e.as_slice(), [Ok(LlmStreamEvent::ReasoningContent(r)),Ok(LlmStreamEvent::Text(t)),Ok(LlmStreamEvent::ToolCall(c))]
            if r=="analysis" && t=="one" && c.id=="call-1" && c.name=="wave" && c.args.is_empty()),
            "{kind}: {e:?}"
        );
    }
}
async fn rich_replay_preserves_assistant_reasoning_and_tool_result(kind: &str) {
    {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .respond_with(ResponseTemplate::new(200).set_body_raw(
                sse(json!({"content":"done"}), Some("stop")),
                "text/event-stream",
            ))
            .expect(1)
            .mount(&server)
            .await;
        let p = local(kind, &server).await;
        let assistant = LlmChatMessage {
            message: assistant_tool_calls_message(
                None,
                vec![("call-1".into(), "wave".into(), "{}".into())],
            ),
            reasoning_content: Some("prior reasoning".into()),
            provider_data: Vec::new(),
        };
        let e = p
            .chat_stream_with_tools_rich(
                vec![
                    user_text_message("probe").into(),
                    assistant,
                    tool_result_message("call-1", "success").into(),
                ],
                None,
                tools(),
            )
            .await
            .unwrap()
            .collect::<Vec<_>>()
            .await;
        assert!(
            matches!(e.as_slice(),[Ok(LlmStreamEvent::Text(t))] if t=="done"),
            "{kind}: {e:?}"
        );
        let requests = server.received_requests().await.unwrap();
        let v: Value = serde_json::from_slice(&requests[0].body).unwrap();
        let m = &v["messages"];
        let wire_key = if kind == "ollama" {
            "reasoning"
        } else {
            "reasoning_content"
        };
        let other_key = if kind == "ollama" {
            "reasoning_content"
        } else {
            "reasoning"
        };
        assert_eq!(m[1][wire_key], "prior reasoning", "{kind}");
        assert!(m[1].get(other_key).is_none());
        assert_eq!(m[1]["tool_calls"][0]["id"], "call-1");
        assert_eq!(m[2]["tool_call_id"], "call-1");
        assert_eq!(m[2]["content"], "success");
    }
}
#[tokio::test]
async fn local_rich_text_and_tool_streams_require_valid_terminal() {
    for kind in ["ollama", "llama_cpp", "openai"] {
        for (terminal, want_tool) in [
            ("", false),
            ("stop", true),
            ("length", false),
            ("content_filter", false),
            ("tool_calls", true),
            ("[DONE]", true),
        ] {
            let server = MockServer::start().await;
            let mut body = sse(
                json!({"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"wave","arguments":"{}"}}]}),
                None,
            );
            if terminal == "[DONE]" {
                body.push_str("data: [DONE]\n\n");
            } else if !terminal.is_empty() {
                body.push_str(&sse(json!({}), Some(terminal)));
            }
            Mock::given(method("POST"))
                .and(path("/v1/chat/completions"))
                .respond_with(ResponseTemplate::new(200).set_body_raw(body, "text/event-stream"))
                .expect(1)
                .mount(&server)
                .await;
            let p = local(kind, &server).await;
            let e = p
                .chat_stream_with_tools_rich(vec![user_text_message("probe").into()], None, tools())
                .await
                .unwrap()
                .collect::<Vec<_>>()
                .await;
            if want_tool {
                assert!(
                    matches!(e.as_slice(),[Ok(LlmStreamEvent::ToolCall(c))] if c.id=="call-1"),
                    "{kind}/{terminal}: {e:?}"
                );
            } else {
                assert!(
                    !e.iter()
                        .any(|x| matches!(x, Ok(LlmStreamEvent::ToolCall(_)))),
                    "{kind}/{terminal}: {e:?}"
                );
            }
        }
    }
}

#[tokio::test]
async fn ollama_rich_stream_yields_reasoning_then_complete_tool() {
    rich_stream_yields_reasoning_then_complete_tool("ollama").await;
}
#[tokio::test]
async fn llama_cpp_rich_stream_yields_reasoning_then_complete_tool() {
    rich_stream_yields_reasoning_then_complete_tool("llama_cpp").await;
}
#[tokio::test]
async fn openai_rich_stream_yields_reasoning_then_complete_tool() {
    rich_stream_yields_reasoning_then_complete_tool("openai").await;
}
#[tokio::test]
async fn ollama_rich_replay_preserves_assistant_reasoning_and_tool_result() {
    rich_replay_preserves_assistant_reasoning_and_tool_result("ollama").await;
}
#[tokio::test]
async fn llama_cpp_rich_replay_preserves_assistant_reasoning_and_tool_result() {
    rich_replay_preserves_assistant_reasoning_and_tool_result("llama_cpp").await;
}
#[tokio::test]
async fn openai_rich_replay_preserves_assistant_reasoning_and_tool_result() {
    rich_replay_preserves_assistant_reasoning_and_tool_result("openai").await;
}
#[tokio::test]
async fn classic_text_stream_filters_reasoning_and_handles_terminal() {
    for kind in ["ollama", "llama_cpp", "openai"] {
        for (terminal, success) in [("stop", true), ("[DONE]", true), ("", false)] {
            let server = MockServer::start().await;
            let wire_key = if kind == "ollama" {
                "reasoning"
            } else {
                "reasoning_content"
            };
            let mut body =
                sse(json!({(wire_key):"analysis"}), None) + &sse(json!({"content":"one"}), None);
            if terminal == "[DONE]" {
                body.push_str("data: [DONE]\n\n");
            } else if !terminal.is_empty() {
                body.push_str(&sse(json!({}), Some(terminal)));
            }
            Mock::given(method("POST"))
                .and(path("/v1/chat/completions"))
                .respond_with(ResponseTemplate::new(200).set_body_raw(body, "text/event-stream"))
                .expect(1)
                .mount(&server)
                .await;
            let p = local(kind, &server).await;
            let e = p
                .chat_stream(vec![user_text_message("probe")], None)
                .await
                .unwrap()
                .collect::<Vec<_>>()
                .await;
            assert_eq!(
                e.first(),
                Some(&Ok("one".into())),
                "{kind}/{terminal}: {e:?}"
            );
            if success {
                assert_eq!(e.len(), 1, "{kind}/{terminal}: {e:?}");
            } else {
                assert!(
                    matches!(e.as_slice(),[Ok(_),Err(err)] if err.contains("ended before")),
                    "{kind}/{terminal}: {e:?}"
                );
            }
        }
    }
}

#[test]
fn existing_local_constructors_keep_identity_and_tool_capability_defaults() {
    // Constructors do not contact the endpoint or discover a specific model.
    let ollama = super::ollama::OllamaProvider::new(None, "local".into());
    let llama = super::llama_cpp::LlamaCppProvider::new(None, None, "llama".into());
    assert_eq!(ollama.id(), "ollama");
    assert!(!ollama.supports_native_tools());
    assert_eq!(llama.id(), "llama");
    assert!(llama.supports_native_tools());
}

#[tokio::test]
async fn local_connection_test_uses_same_configs_as_chat_snapshot() {
    use super::service::test_config_connection;
    for kind in ["ollama", "llama_cpp"] {
        let a = MockServer::start().await;
        let b = MockServer::start().await;
        for (server, model) in [(&a, "model-a"), (&b, "model-b")] {
            Mock::given(method("POST"))
                .and(path("/v1/chat/completions"))
                .and(body_partial_json(json!({"model":model})))
                .respond_with(ResponseTemplate::new(200).set_body_json(completion("OK")))
                .expect(1)
                .mount(server)
                .await;
        }
        let cfg = LlmConfig {
            active_provider: "local-a".into(),
            system_provider: Some("local-b".into()),
            providers: vec![
                config(kind, "local-a", "model-a", &a),
                config(kind, "local-b", "model-b", &b),
            ],
            ..Default::default()
        };
        let outcome = test_config_connection(cfg, &AppLifecycle::new())
            .await
            .unwrap();
        assert_eq!(outcome.tested_targets[0].provider_id, "local-a");
        assert_eq!(outcome.tested_targets[1].provider_id, "local-b");
    }
}

#[tokio::test]
async fn dialect_does_not_duplicate_or_reinterpret_unselected_reasoning_metadata() {
    for (kind, delta, expected) in [
        (
            "openai",
            json!({"reasoning_content":"selected","reasoning":{"summary":"opaque"}}),
            "selected",
        ),
        (
            "llama_cpp",
            json!({"reasoning_content":"selected","reasoning":{"summary":"opaque"}}),
            "selected",
        ),
        (
            "ollama",
            json!({"reasoning":"selected","reasoning_content":{"summary":"opaque"}}),
            "selected",
        ),
    ] {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse(delta, Some("stop")), "text/event-stream"),
            )
            .expect(1)
            .mount(&server)
            .await;
        let p = local(kind, &server).await;
        let e = p
            .chat_stream_rich(vec![user_text_message("probe").into()], None)
            .await
            .unwrap()
            .collect::<Vec<_>>()
            .await;
        assert!(
            matches!(e.as_slice(),[Ok(LlmStreamEvent::ReasoningContent(t))] if t==expected),
            "{kind}: {e:?}"
        );
    }
    for kind in ["ollama", "llama_cpp", "openai"] {
        let server = MockServer::start().await;
        let wire_key = if kind == "ollama" {
            "reasoning"
        } else {
            "reasoning_content"
        };
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .respond_with(ResponseTemplate::new(200).set_body_raw(
                sse(json!({(wire_key):{"bad":true}}), Some("stop")),
                "text/event-stream",
            ))
            .expect(1)
            .mount(&server)
            .await;
        let p = local(kind, &server).await;
        let events = p
            .chat_stream_rich(vec![user_text_message("probe").into()], None)
            .await
            .unwrap()
            .collect::<Vec<_>>()
            .await;
        assert!(
            matches!(events.as_slice(), [Err(err)] if err.contains(wire_key) && err.contains("expected a string"))
        );
    }
}

async fn assert_no_native_tools_not_declared(kind: &str, with_empty_list: bool) {
    let server = MockServer::start().await;
    let wire_key = if kind == "ollama" {
        "reasoning"
    } else {
        "reasoning_content"
    };
    let body = sse(json!({(wire_key):"analysis"}), None)
        + &sse(json!({"content":"answer"}), None)
        + &sse(
            json!({"tool_calls":[{"index":0,"id":"not-requested","type":"function","function":{"name":"wave","arguments":"{}"}}]}),
            Some("tool_calls"),
        );
    Mock::given(method("POST"))
        .and(path("/v1/chat/completions"))
        .respond_with(ResponseTemplate::new(200).set_body_raw(body, "text/event-stream"))
        .expect(1)
        .mount(&server)
        .await;
    let p = local(kind, &server).await;
    let messages = vec![user_text_message("probe").into()];
    let stream = if with_empty_list {
        p.chat_stream_with_tools_rich(messages, None, vec![])
            .await
            .unwrap()
    } else {
        p.chat_stream_rich(messages, None).await.unwrap()
    };
    let e = stream.collect::<Vec<_>>().await;
    let requests = server.received_requests().await.unwrap();
    let v: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert!(v.get("tools").is_none(), "{kind}: {v:?}");
    assert!(
        matches!(e.as_slice(),[Ok(LlmStreamEvent::ReasoningContent(r)),Ok(LlmStreamEvent::Text(t))]
                if r=="analysis" && t=="answer"),
        "{kind}: {e:?}"
    );
}

#[tokio::test]
async fn local_no_native_tools_when_not_declared() {
    for kind in ["ollama", "llama_cpp"] {
        for with_empty_list in [false, true] {
            assert_no_native_tools_not_declared(kind, with_empty_list).await;
        }
    }
}

#[tokio::test]
async fn local_shared_chat_does_not_replay_http_status_errors() {
    for kind in ["ollama", "llama_cpp"] {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .respond_with(ResponseTemplate::new(429).set_body_json(json!({"error":"fixture only"})))
            .expect(1)
            .mount(&server)
            .await;
        let p = local(kind, &server).await;
        let result = p
            .chat_stream_rich(vec![user_text_message("probe").into()], None)
            .await;
        assert!(matches!(result, Err(err) if err.contains("429")), "{kind}");
    }
}

#[tokio::test]
async fn dropping_local_rich_sse_closes_the_actual_unfinished_http_connection() {
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;
    for kind in ["ollama", "llama_cpp"] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let peer = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(socket);
            let mut line = String::new();
            let mut len = None;
            loop {
                line.clear();
                assert!(socket.read_line(&mut line).await.unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
                let lower = line.to_ascii_lowercase();
                if let Some(header) = lower.strip_prefix("content-length:") {
                    len = Some(header.trim().parse::<usize>().unwrap());
                }
            }
            let len = len.expect("fixture JSON request has content-length");
            assert!(len < 65536);
            let mut body = vec![0; len];
            socket.read_exact(&mut body).await.unwrap();
            let mut socket = socket.into_inner();
            let chunk = sse(json!({"content":"one"}), None);
            socket.write_all(format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n",
                chunk.len(), chunk,
            ).as_bytes()).await.unwrap();
            socket.flush().await.unwrap();
            // Deliberately never send a completion marker or end the HTTP body.
            // The stream owns the unfinished body; dropping it closes this peer.
            let mut extra = [0u8; 1];
            matches!(socket.read(&mut extra).await, Ok(0) | Err(_))
        });
        let p = service(
            vec![LlmProviderConfig {
                id: kind.into(),
                provider_type: kind.into(),
                enabled: true,
                supports_native_tools: false,
                api_key: None,
                api_key_env: None,
                base_url: Some(format!("http://{addr}")),
                model: Some("test".into()),
                extra: HashMap::new(),
            }],
            None,
        )
        .try_provider()
        .await
        .unwrap();
        let mut stream = tokio::time::timeout(
            Duration::from_secs(2),
            p.chat_stream_rich(vec![user_text_message("probe").into()], None),
        )
        .await
        .unwrap()
        .unwrap();
        let event = tokio::time::timeout(Duration::from_secs(2), stream.next())
            .await
            .unwrap();
        assert!(
            matches!(event,Some(Ok(LlmStreamEvent::Text(t))) if t=="one"),
            "{kind}"
        );
        drop(stream);
        assert!(
            tokio::time::timeout(Duration::from_secs(2), peer)
                .await
                .unwrap()
                .unwrap(),
            "{kind}"
        );
    }
}
