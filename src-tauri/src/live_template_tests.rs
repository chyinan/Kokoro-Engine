use super::*;
use serde_json::json;

const VLLM: &str = include_str!("../../examples/live-templates/vllm-openai-live.json");
const GEMINI: &str = include_str!("../../examples/live-templates/gemini-live-interactions.json");
const MINICPM: &str = include_str!("../../examples/live-templates/minicpm-native-f32.json");

fn from(text: &str) -> CompiledTemplate {
    CompiledTemplate::parse_json(text.as_bytes()).unwrap()
}

fn mutate(change: impl FnOnce(&mut Value)) -> Result<CompiledTemplate> {
    let mut value: Value = serde_json::from_str(VLLM).unwrap();
    change(&mut value);
    CompiledTemplate::parse_json(&serde_json::to_vec(&value).unwrap())
}

fn host<'a>(role: &'a str) -> InitValues<'a> {
    InitValues {
        model: Some("test/model"),
        voice: Some("TestVoice"),
        role_speech_instruction: role,
    }
}

#[test]
fn vllm_live_036rc1_exact_envelopes() {
    let template = from(VLLM);
    assert_eq!(template.startup_mode(), StartupMode::SendInit);
    assert!(template.requires_confirmation());
    assert_eq!(template.path(), "/v1/live/sessions");
    assert!(template.query().is_empty());
    assert_eq!(template.requested_tools(), RequestedTools::None);
    assert_eq!(template.input_format().sample_rate_hz, 24000);
    assert_eq!(template.output_format(), template.input_format());
    assert_eq!(
        template.compile_init(host("Speak naturally.")).unwrap(),
        json!({
            "type":"session.start", "session":{
                "model":"test/model","instructions":"Speak naturally.",
                "audio":{"format":{"type":"audio/pcm","rate":24000},"output":{"voice":"TestVoice"}}
            }
        })
    );
    assert_eq!(
        template.compile_append(&[1, 0, 2, 0]).unwrap(),
        json!({"type":"session.input_audio.append","audio":"AQACAA=="})
    );
    assert_eq!(
        template
            .classify(&json!({"type":"session.started","session":{"id":"s1"}}))
            .unwrap(),
        Envelope::Ready { session_id: "s1" }
    );
    assert_eq!(
        template
            .classify(&json!({"type":"info","code":"capabilities"}))
            .unwrap(),
        Envelope::Confirmation
    );
    assert_eq!(
        template
            .classify(&json!({"type":"session.output_audio.delta","delta":"AgA="}))
            .unwrap(),
        Envelope::Audio {
            base64: "AgA=",
            stream_id: None
        }
    );
    assert_eq!(
        template.compile_close().unwrap(),
        Some(json!({"type":"session.close"}))
    );
    assert_eq!(
        template
            .classify(&json!({"type":"session.closed"}))
            .unwrap(),
        Envelope::CloseReceipt
    );
}

#[test]
fn gemini_distinct_event_discriminator_and_nested_array_binding() {
    let template = from(GEMINI);
    assert_eq!(template.path(), "/v1beta/interactions/live");
    assert_eq!(template.input_format().sample_rate_hz, 16000);
    assert_eq!(template.output_format().sample_rate_hz, 24000);
    assert_eq!(template.requested_tools(), RequestedTools::StructuredCalls);
    let role = "你好\n\"quoted\"";
    let output = template.compile_init(host(role)).unwrap();
    assert_eq!(
        output,
        json!({
            "event_type":"interaction.create","store":false,
            "model":"test/model","system_instruction":role,
            "generation_config":{"thinking_level":"medium","speech_config":[{"voice":"TestVoice","language":"en-US"}],
                "audio_config":{"input_stream":"audio/pcm;rate=16000"}}
        })
    );
    assert_eq!(
        template.compile_append(&[1, 0]).unwrap(),
        json!({"event_type":"input.audio.append","data":"AQA="})
    );
    assert_eq!(
        template
            .classify(&json!({"event_type":"interaction.created","interaction_id":"i1"}))
            .unwrap(),
        Envelope::Ready { session_id: "i1" }
    );
    assert_eq!(
        template
            .classify(&json!({"event_type":"output.audio.append","data":"AQA=","stream_id":"a1"}))
            .unwrap(),
        Envelope::Audio {
            base64: "AQA=",
            stream_id: Some("a1")
        }
    );
    assert_eq!(
        template.compile_close().unwrap(),
        Some(json!({"event_type":"interaction.complete"}))
    );
    assert_eq!(
        template
            .classify(&json!({"event_type":"interaction.completed"}))
            .unwrap(),
        Envelope::CloseReceipt
    );
    // Declaration is metadata only: no tool call event gains semantics.
    assert_eq!(
        template
            .classify(&json!({"event_type":"function_call","name":"launch","arguments":"{}"}))
            .unwrap(),
        Envelope::Unknown
    );
}

#[test]
fn minicpm_queued_init_and_f32_are_data_mapped() {
    let template = from(MINICPM);
    assert_eq!(template.startup_mode(), StartupMode::WaitQueue);
    assert_eq!(
        template.query().get("mode").map(String::as_str),
        Some("audio")
    );
    assert_eq!(template.input_format().codec, PcmCodec::F32le);
    assert_eq!(
        template
            .classify(&json!({"type":"session.queued","position":2}))
            .unwrap(),
        Envelope::Unknown
    );
    assert_eq!(
        template
            .classify(&json!({"type":"session.queue_done"}))
            .unwrap(),
        Envelope::Greeting
    );
    assert_eq!(
        template.compile_init(host("Use this role.")).unwrap(),
        json!({"type":"session.init","payload":{"system_prompt":"Use this role.","config":{"length_penalty":1.1}}})
    );
    assert_eq!(
        template
            .classify(&json!({"type":"session.created","session_id":"s1"}))
            .unwrap(),
        Envelope::Ready { session_id: "s1" }
    );
    assert_eq!(
        template.compile_append(&0.5_f32.to_le_bytes()).unwrap(),
        json!({"type":"input.append","input":{"audio":"AAAAPw==","force_listen":false}})
    );
    assert_eq!(
        template
            .classify(&json!({"type":"response.output.delta","kind":"listen"}))
            .unwrap(),
        Envelope::Listen
    );
    assert_eq!(template.classify(&json!({"type":"response.output.delta","kind":"text","text":"words","response_id":"r1"})).unwrap(), Envelope::Text{partial:"words",stream_id:Some("r1")});
    assert_eq!(template.classify(&json!({"type":"response.output.delta","kind":"audio","audio":"AAAAPw==","response_id":"r1"})).unwrap(), Envelope::Audio{base64:"AAAAPw==",stream_id:Some("r1")});
    assert!(template.compile_append(&f32::NAN.to_le_bytes()).is_err());
    assert!(template.compile_append(&[0, 1]).is_err());
}

#[test]
fn wait_greeting_and_socket_only_fit_the_finite_contract() {
    // Synthetic alternative, not a claim about any real server.
    let template = mutate(|v| {
        v["startup"]["mode"] = json!("wait-greeting");
        v["startup"]["greeting"] = json!([{"path":["type"],"equals":"hello"}]);
        v["close"] = json!({"mode":"socket-only"});
    })
    .unwrap();
    assert_eq!(template.startup_mode(), StartupMode::WaitGreeting);
    assert_eq!(
        template.classify(&json!({"type":"hello"})).unwrap(),
        Envelope::Greeting
    );
    assert_eq!(template.compile_close().unwrap(), None);
    assert_eq!(
        template
            .classify(&json!({"type":"session.closed"}))
            .unwrap(),
        Envelope::Unknown
    );
}

#[test]
fn missing_identity_and_cross_dialect_never_become_ready() {
    let a = from(VLLM);
    let b = from(GEMINI);
    assert!(a
        .classify(&json!({"type":"session.started","session":{}}))
        .is_err());
    assert!(b
        .classify(&json!({"event_type":"interaction.created"}))
        .is_err());
    assert_eq!(
        a.classify(&json!({"event_type":"interaction.created","interaction_id":"i"}))
            .unwrap(),
        Envelope::Unknown
    );
    assert_eq!(
        b.classify(&json!({"type":"session.started","session":{"id":"s"}}))
            .unwrap(),
        Envelope::Unknown
    );
    assert!(b
        .classify(&json!({"event_type":"output.audio.append","data":"AQA="}))
        .is_err());
}

#[test]
fn malformed_audio_or_missing_host_data_fail() {
    let template = from(VLLM);
    assert!(template.compile_append(&[]).is_err());
    assert!(template.compile_append(&[1]).is_err());
    assert!(template
        .compile_append(&vec![0; MAX_WIRE_AUDIO_BYTES + 2])
        .is_err());
    assert!(template.compile_init(host(" ")).is_err());
    assert!(template
        .compile_init(host(&"x".repeat(MAX_ROLE_BYTES + 1)))
        .is_err());
    assert!(template
        .compile_init(InitValues {
            model: None,
            ..host("role")
        })
        .is_err());
    assert!(template
        .compile_init(InitValues {
            voice: Some("bad\nvoice"),
            ..host("role")
        })
        .is_err());
    assert!(template
        .classify(&json!({"type":"session.output_audio.delta","delta":0}))
        .is_err());
}

#[test]
fn rejects_absolute_routes_and_query_credentials() {
    for path in [
        "https://example.org",
        "//example.org/ws",
        "/v1/../admin",
        "/%2e%2e/",
        "/foo?q=x",
        "/foo#fragment",
        "/foo\\bar",
    ] {
        assert!(mutate(|v| v["path"] = json!(path)).is_err(), "{path}");
    }
    for key in [
        "api_key",
        "access-token",
        "authorization",
        "text_prompt",
        "auth_token",
        "key",
    ] {
        assert!(
            mutate(|v| v["query"] = json!({(key):"hidden"})).is_err(),
            "{key}"
        );
    }
    assert!(mutate(|v| v["query"] = json!({"model":"https://example.org/m"})).is_err());
}

#[test]
fn rejects_unsupported_schema_lifecycle_or_declarations() {
    assert!(mutate(|v| v["driver"] = json!("python")).is_err());
    assert!(mutate(|v| v["schema_version"] = json!(2)).is_err());
    assert!(mutate(|v| v["origin"] = json!("ws://localhost")).is_err());
    assert!(mutate(|v| v["supports_tools"] = json!(true)).is_err());
    assert!(mutate(|v| v["requested_tools"] = json!("raw-script")).is_err());
    assert!(mutate(|v| v["startup"]["mode"] = json!("wait-queue")).is_err());
    assert!(mutate(|v| v["startup"]["mode"] = json!("repeat-until")).is_err());
    assert!(mutate(|v| v["media"]["input"]["sample_rate_hz"] = json!(999999)).is_err());
    assert!(mutate(|v| v["media"]["input"]["codec"] = json!("ogg")).is_err());
    assert!(mutate(|v| v["media"]["input"]["channels"] = json!(2)).is_err());
    assert!(mutate(|v| v["close"] = json!({"mode":"socket-only","extra":true})).is_err());
}

#[test]
fn rejects_tool_and_direct_context_fields_even_with_declaration() {
    for (key, val) in [
        ("tools", json!([])),
        ("functionCall", json!({})),
        ("ref_audio", json!("AAAA")),
        ("delegation", json!({})),
        ("memory", json!("private")),
        ("messages", json!([])),
        ("system_prompt", json!("overwrite")),
        ("store", json!(true)),
        ("authorization", json!("secret")),
    ] {
        assert!(
            mutate(|v| {
                v["requested_tools"] = json!("delegate-to-host");
                v["startup"]["init"]["fixed"]["session"][key] = val;
            })
            .is_err(),
            "{key}"
        );
    }
    assert!(
        mutate(|v| v["startup"]["init"]["bindings"][1]["source"] = json!("memory.all")).is_err()
    );
    assert!(
        mutate(|v| v["startup"]["init"]["bindings"][1]["path"] = json!(["session", "tools"]))
            .is_err()
    );
    assert!(
        mutate(|v| v["startup"]["init"]["bindings"][1]["path"] = json!(["session", "store"]))
            .is_err()
    );
    assert!(
        mutate(|v| v["startup"]["init"]["bindings"][1]["source"] = json!("media.base64")).is_err()
    );
    assert!(
        mutate(|v| v["append"]["bindings"][0]["source"] = json!("role.speech_instruction"))
            .is_err()
    );
}

#[test]
fn rejects_binding_collisions_or_invalid_nested_targets() {
    assert!(
        mutate(|v| v["startup"]["init"]["bindings"][1]["path"] = json!(["session", "type"]))
            .is_err()
    );
    assert!(mutate(|v| v["startup"]["init"]["bindings"][1]["path"] = json!(["type"])).is_err());
    assert!(mutate(
        |v| v["startup"]["init"]["bindings"][1]["path"] = json!(["session", "missing", "prompt"])
    )
    .is_err());
    assert!(mutate(
        |v| v["startup"]["init"]["bindings"][1]["path"] = json!(["session", 0, "prompt"])
    )
    .is_err());
    assert!(
        mutate(|v| v["startup"]["init"]["bindings"][1]["path"] = json!(["session", "model"]))
            .is_err()
    );
    assert!(mutate(
        |v| v["startup"]["init"]["bindings"][0]["source"] = json!("role.speech_instruction")
    )
    .is_err());
    assert!(mutate(
        |v| v["startup"]["init"]["bindings"][1]["path"] = json!(["session", "__proto__"])
    )
    .is_err());
    let mut gemini: Value = serde_json::from_str(GEMINI).unwrap();
    gemini["startup"]["init"]["bindings"][2]["path"][2] = json!(1);
    assert!(CompiledTemplate::parse_json(&serde_json::to_vec(&gemini).unwrap()).is_err());
}

#[test]
fn ambiguous_selectors_are_rejected_without_priority_rules() {
    assert!(mutate(|v| v["output"]["error"] = v["startup"]["ready"]["event"].clone()).is_err());
    assert!(
        mutate(|v| v["output"]["audio"]["event"] = json!([{"path":["kind"],"equals":"audio"}]))
            .is_err()
    );
    assert!(mutate(|v| v["output"]["audio"]["event"] =
        json!([{"path":["type"],"equals":"audio"},{"path":["type"],"equals":"delta"}]))
    .is_err());
}

#[test]
fn rejects_duplicate_keys_at_raw_import_boundary() {
    let duplicate_top = VLLM.replace(
        "\"schema_version\": 1",
        "\"schema_version\": 2, \"schema_version\": 1",
    );
    assert_ne!(duplicate_top, VLLM);
    assert!(CompiledTemplate::parse_json(duplicate_top.as_bytes()).is_err());
    let nested = VLLM.replace(
        "\"type\": \"audio/pcm\"",
        "\"type\": \"other\", \"type\": \"audio/pcm\"",
    );
    assert_ne!(nested, VLLM);
    assert!(CompiledTemplate::parse_json(nested.as_bytes()).is_err());
}

#[test]
fn rejects_deep_oversized_or_reserved_json_before_compilation() {
    let mut deep = json!("leaf");
    for _ in 0..20 {
        deep = json!({"nest":deep});
    }
    assert!(mutate(|v| v["startup"]["init"]["fixed"]["session"]["extra"] = deep).is_err());
    assert!(mutate(
        |v| v["startup"]["init"]["fixed"]["session"]["option"] = json!("x".repeat(2049))
    )
    .is_err());
    assert!(mutate(
        |v| v["startup"]["init"]["fixed"]["session"]["nested"] = json!({"__proto__":{"a":1}})
    )
    .is_err());
    let large = VLLM.to_string() + &" ".repeat(MAX_TEMPLATE_BYTES);
    assert!(CompiledTemplate::parse_json(large.as_bytes()).is_err());
    assert!(CompiledTemplate::parse_json(format!("{VLLM} {{}}").as_bytes()).is_err());
}

#[test]
fn media_config_is_derived_without_disagreeing_duplicate_literals() {
    assert!(mutate(|v| v["media"]["output"]["sample_rate_hz"] = json!(16000)).is_err());
    assert!(mutate(|v| v["media"]["input"]["codec"] = json!("f32le")).is_err());
    let t = mutate(|v| {
        v["media"]["input"]["sample_rate_hz"] = json!(16000);
        v["media"]["output"]["sample_rate_hz"] = json!(16000);
    })
    .unwrap();
    assert_eq!(
        t.compile_init(host("role")).unwrap()["session"]["audio"]["format"]["rate"],
        json!(16000)
    );
    let mut t: Value = serde_json::from_str(GEMINI).unwrap();
    t["media"]["input"]["codec"] = json!("f32le");
    assert!(CompiledTemplate::parse_json(&serde_json::to_vec(&t).unwrap()).is_err());
}

#[test]
fn rejects_json_node_budget_and_unsafe_numeric_values() {
    let nested = (0..32)
        .map(|i| (format!("p{i}"), Value::Array(vec![Value::Null; 16])))
        .collect::<Map<_, _>>();
    assert!(
        mutate(|v| v["startup"]["init"]["fixed"]["session"]["extra"] = Value::Object(nested))
            .is_err()
    );
    assert!(mutate(
        |v| v["startup"]["init"]["fixed"]["session"]["temperature"] = json!(9007199254740992_u64)
    )
    .is_err());
    let invalid = VLLM.replace("\"schema_version\": 1", "\"schema_version\": NaN");
    assert!(CompiledTemplate::parse_json(invalid.as_bytes()).is_err());
}

#[test]
fn rejects_static_persona_or_voice_and_role_misrouting() {
    assert!(mutate(
        |v| v["startup"]["init"]["fixed"]["session"]["system_prompt"] =
            json!({"text":"override role"})
    )
    .is_err());
    assert!(mutate(
        |v| v["startup"]["init"]["fixed"]["session"]["voice"] = json!("other role voice")
    )
    .is_err());
    assert!(mutate(
        |v| v["startup"]["init"]["bindings"][1]["path"] = json!(["session", "voice_id"])
    )
    .is_err());
}

#[test]
fn event_fields_cannot_alias_discriminators_or_each_other() {
    assert!(mutate(|v| v["startup"]["ready"]["session_id"] = json!(["type"])).is_err());
    assert!(mutate(|v| v["output"]["audio"]["payload"] = json!(["type"])).is_err());
    assert!(mutate(|v| v["output"]["audio"]["stream_id"] = json!(["delta"])).is_err());
    assert!(mutate(|v| v["output"]["error"]
        .as_array_mut()
        .unwrap()
        .push(json!({"path":["type","child"],"equals":"nested"})))
    .is_err());
}

#[test]
fn rejects_known_credential_aliases_and_static_role_voice_model_conflicts() {
    for key in [
        "X-Api-Key",
        "x-api-key",
        "prompt",
        "system_message",
        "voice",
        "model",
    ] {
        assert!(
            mutate(|v| v["query"] = json!({(key):"different"})).is_err(),
            "{key}"
        );
        assert!(
            mutate(|v| v["startup"]["init"]["fixed"]["session"][key] = json!("different")).is_err(),
            "{key}"
        );
    }
    for path in ["language", "X-Api-Key", "session_id", "response_id"] {
        assert!(
            mutate(|v| v["startup"]["init"]["bindings"][1]["path"] = json!(["session", path]))
                .is_err(),
            "{path}"
        );
    }
    assert!(mutate(
        |v| v["startup"]["init"]["fixed"]["input"] = json!([{"role":"user","content":"history"}])
    )
    .is_err());
}
