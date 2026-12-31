use super::*;

fn pcm(codec: PcmCodec) -> PcmFormat {
    PcmFormat {
        codec,
        sample_rate_hz: 24000,
        channels: 1,
    }
}

#[test]
fn raw_wire_never_coalesces_duplicate_json_fields() {
    assert!(wire_json(br#"{"type":"x","session":{"id":"other","id":"same"}}"#).is_err());
}

#[test]
fn raw_wire_requires_bounded_single_object() {
    for raw in [&b"[]"[..], b"null", b"true", b"{}{}", b"{}!", b""] {
        assert!(wire_json(raw).is_err());
    }
    assert!(wire_json(&vec![b' '; 200_000]).is_err());
}

#[test]
fn accepted_pcm_must_be_nonempty_aligned_and_finite() {
    let s16 = pcm(PcmCodec::S16le);
    let f32 = pcm(PcmCodec::F32le);
    assert!(decode_audio(s16, "").is_err());
    assert!(decode_audio(s16, "AQ==").is_err());
    for sample in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        assert!(decode_audio(f32, &STANDARD.encode(sample.to_le_bytes())).is_err());
    }
    for bad in ["!:", "AB==", "dGVz\ndA=="] {
        assert!(decode_audio(s16, bad).is_err());
    }
    assert_eq!(decode_audio(s16, "AQA=").unwrap(), [1, 0]);
}

#[test]
fn wire_supports_full_legal_audio_beyond_template_literal_size_but_has_a_ceiling() {
    let pcm = vec![42; MAX_WIRE_AUDIO_BYTES];
    let enc = STANDARD.encode(&pcm);
    let raw = serde_json::to_vec(&serde_json::json!({"type":"audio","data":enc})).unwrap();
    assert_eq!(
        decode_audio(
            self::pcm(PcmCodec::S16le),
            wire_json(&raw).unwrap()["data"].as_str().unwrap()
        )
        .unwrap(),
        pcm
    );
    assert!(decode_audio(
        self::pcm(PcmCodec::S16le),
        &STANDARD.encode(vec![42; MAX_WIRE_AUDIO_BYTES + 2])
    )
    .is_err());
}

use std::time::Duration;
const VLLM: &[u8] = include_bytes!("../../examples/live-templates/vllm-openai-live.json");
const GEMINI: &[u8] = include_bytes!("../../examples/live-templates/gemini-live-interactions.json");
const MINICPM: &[u8] = include_bytes!("../../examples/live-templates/minicpm-native-f32.json");

fn values() -> InitValues<'static> {
    InitValues {
        model: Some("fixture"),
        voice: Some("fictional"),
        role_speech_instruction: "Speak briefly.",
    }
}
fn deadline() -> Instant {
    Instant::now() + Duration::from_secs(5)
}
fn open<'a>(
    t: &'a CompiledTemplate,
    r: &'a VoiceMediaRegistry,
    l: &LiveMediaLease,
    verifier: &'a mut dyn FnMut(Evidence<'_>) -> bool,
) -> (WireIngress<'a>, Option<Value>) {
    WireIngress::start(t, r, l.clone(), values(), deadline(), verifier).unwrap()
}
fn lease() -> (VoiceMediaRegistry, LiveMediaLease) {
    let r = VoiceMediaRegistry::default();
    let l = r.reserve_live("fixture").unwrap();
    (r, l)
}
fn rx(s: &mut WireIngress<'_>, l: &LiveMediaLease, raw: &[u8]) -> Result<Observation> {
    s.receive(l, raw, Instant::now())
}

#[test]
fn greeting_cannot_disclose_init_when_the_pinned_peer_check_denies() {
    let t = CompiledTemplate::parse_json(MINICPM).unwrap();
    let (r, l) = lease();
    let mut deny = |_: Evidence<'_>| false;
    let (mut s, first) = open(&t, &r, &l, &mut deny);
    assert!(first.is_none());
    assert!(rx(
        &mut s,
        &l,
        br#"{"type":"session.queue_done","queue_id":"unverified"}"#
    )
    .is_err());
    assert_eq!(rx(&mut s, &l, b"not JSON").unwrap(), Observation::Stale);
}

#[test]
fn vllm_ready_then_capabilities_then_pcm_does_not_invent_a_turn() {
    let t = CompiledTemplate::parse_json(VLLM).unwrap();
    let (r, l) = lease();
    let mut check = |e: Evidence<'_>| match e {
        Evidence::Ready { session_id, raw } => {
            session_id == "s1"
                && raw["session"]["audio"]["format"]
                    == serde_json::json!({"type":"audio/pcm","rate":24000})
        }
        Evidence::Confirmation { session_id, raw } => {
            session_id == "s1" && raw["code"] == "capabilities"
        }
        Evidence::Payload {
            session_id,
            stream_id,
            ..
        } => session_id == "s1" && stream_id.is_none(),
        _ => false,
    };
    let (mut s, first) = open(&t, &r, &l, &mut check);
    assert_eq!(first.unwrap()["type"], "session.start");
    assert_eq!(rx(&mut s,&l,br#"{"type":"session.started","session":{"id":"s1","audio":{"format":{"type":"audio/pcm","rate":24000}}}}"#).unwrap(),Observation::AwaitConfirmation);
    assert_eq!(
        rx(&mut s, &l, br#"{"type":"info","code":"capabilities"}"#).unwrap(),
        Observation::Ready
    );
    assert_eq!(
        rx(
            &mut s,
            &l,
            br#"{"type":"session.output_audio.delta","delta":"AQA="}"#
        )
        .unwrap(),
        Observation::Pcm {
            bytes: vec![1, 0],
            format: pcm(PcmCodec::S16le),
            stream_id: None
        }
    );
    assert_eq!(
        rx(&mut s, &l, br#"{"type":"session.closed"}"#).unwrap(),
        Observation::End
    );
    assert!(r.live_is_current(&l)); // peer ACK is not local release
    assert_eq!(rx(&mut s, &l, b"{").unwrap(), Observation::Stale);
}

#[test]
fn media_never_runs_before_handshake_or_after_incorrect_rate() {
    let t = CompiledTemplate::parse_json(VLLM).unwrap();
    let (r, l) = lease();
    for bad in [br#"{"type":"session.output_audio.delta","delta":"AQA="}"#.as_slice(),
                br#"{"type":"info","code":"capabilities"}"#,
                br#"{"type":"session.started","session":{"id":"s1","audio":{"format":{"type":"audio/pcm","rate":16000}}}}"#] {
        let mut verify=|e: Evidence<'_>|matches!(e,Evidence::Ready{raw,..} if raw["session"]["audio"]["format"]["rate"]==24000);
        let(mut s,_)=open(&t,&r,&l,&mut verify);
        assert!(rx(&mut s,&l,bad).is_err());
        assert_eq!(rx(&mut s,&l,b"bad").unwrap(),Observation::Stale);
    }
    let mut yes = |_: Evidence<'_>| true;
    let (mut s, _) = open(&t, &r, &l, &mut yes);
    assert_eq!(
        rx(
            &mut s,
            &l,
            br#"{"type":"session.started","session":{"id":"s1"}}"#
        )
        .unwrap(),
        Observation::AwaitConfirmation
    );
    assert!(rx(
        &mut s,
        &l,
        br#"{"type":"session.output_audio.delta","delta":"AQA="}"#
    )
    .is_err());
}

#[test]
fn registered_native_epoch_fences_old_callbacks_even_if_remote_id_is_reused() {
    let t = CompiledTemplate::parse_json(GEMINI).unwrap();
    let (r, old) = lease();
    let mut yes_old = |_: Evidence<'_>| true;
    let (mut stale, _) = open(&t, &r, &old, &mut yes_old);
    assert!(r.begin_live_close(&old));
    assert!(r.finish_live_close(&old, true));
    let new = r.reserve_live("fixture").unwrap();
    let mut yes_new = |_: Evidence<'_>| true;
    let (mut current, _) = open(&t, &r, &new, &mut yes_new);
    let ready = br#"{"event_type":"interaction.created","interaction_id":"reused"}"#;
    assert_eq!(rx(&mut stale, &old, ready).unwrap(), Observation::Stale);
    assert_eq!(rx(&mut current, &old, b"{").unwrap(), Observation::Stale);
    assert_eq!(rx(&mut current, &new, ready).unwrap(), Observation::Ready);
    current.stop();
    assert_eq!(rx(&mut current, &new, b"{}").unwrap(), Observation::Stale);
    assert!(r.live_is_current(&new));
}

#[test]
fn gemini_stream_id_must_match_the_host_not_the_last_wire_frame() {
    let t = CompiledTemplate::parse_json(GEMINI).unwrap();
    let (r, l) = lease();
    let mut check = |e: Evidence<'_>| match e {
        Evidence::Ready { session_id, .. } => session_id == "i1",
        Evidence::Payload {
            session_id,
            stream_id,
            ..
        } => session_id == "i1" && stream_id == Some("s1"),
        _ => false,
    };
    let (mut s, _) = open(&t, &r, &l, &mut check);
    assert_eq!(
        rx(
            &mut s,
            &l,
            br#"{"event_type":"interaction.created","interaction_id":"i1"}"#
        )
        .unwrap(),
        Observation::Ready
    );
    assert_eq!(
        rx(
            &mut s,
            &l,
            br#"{"event_type":"output.audio.append","data":"AQA=","stream_id":"s1"}"#
        )
        .unwrap(),
        Observation::Pcm {
            bytes: vec![1, 0],
            format: pcm(PcmCodec::S16le),
            stream_id: Some("s1".into())
        }
    );
    assert!(rx(
        &mut s,
        &l,
        br#"{"event_type":"output.audio.append","data":"AQA=","stream_id":"old"}"#
    )
    .is_err());
}

#[test]
fn timeout_not_extended_by_informational_frames_and_wrong_family_does_not_fallback() {
    let t = CompiledTemplate::parse_json(GEMINI).unwrap();
    let (r, l) = lease();
    let mut check =
        |e: Evidence<'_>| matches!(e,Evidence::Unmapped{raw} if raw["event_type"]=="ping");
    let (mut s, _) = open(&t, &r, &l, &mut check);
    let end = s.opening_deadline;
    assert_eq!(
        rx(&mut s, &l, br#"{"event_type":"ping"}"#).unwrap(),
        Observation::Unmapped
    );
    assert!(s
        .receive(
            &l,
            br#"{"event_type":"interaction.created","interaction_id":"i1"}"#,
            end
        )
        .is_err());
    let mut deny = |_: Evidence<'_>| false;
    let (mut s, _) = open(&t, &r, &l, &mut deny);
    assert!(rx(
        &mut s,
        &l,
        br#"{"type":"session.created","session":{"id":"s1"}}"#
    )
    .is_err());
}

#[test]
fn queued_f32_sends_init_once_and_rejects_nonfinite_output() {
    let t = CompiledTemplate::parse_json(MINICPM).unwrap();
    let (r, l) = lease();
    let mut yes = |_: Evidence<'_>| true;
    let (mut s, first) = open(&t, &r, &l, &mut yes);
    assert!(first.is_none());
    assert!(
        matches!(rx(&mut s,&l,br#"{"type":"session.queue_done"}"#).unwrap(),Observation::Init(v) if v["type"]=="session.init")
    );
    assert_eq!(
        rx(
            &mut s,
            &l,
            br#"{"type":"session.created","session_id":"q"}"#
        )
        .unwrap(),
        Observation::Ready
    );
    assert_eq!(
        rx(
            &mut s,
            &l,
            br#"{"type":"response.output.delta","kind":"text","response_id":"q1","text":"hello"}"#
        )
        .unwrap(),
        Observation::PartialText {
            text: "hello".into(),
            stream_id: Some("q1".into())
        }
    );
    let wire = |sample: f32| {
        serde_json::to_vec(&serde_json::json!({"type":"response.output.delta","kind":"audio","response_id":"q1","audio":STANDARD.encode(sample.to_le_bytes())})).unwrap()
    };
    assert!(
        matches!(rx(&mut s,&l,&wire(0.5)).unwrap(),Observation::Pcm{format,bytes,..} if format==pcm(PcmCodec::F32le)&&bytes==0.5f32.to_le_bytes())
    );
    assert!(rx(&mut s, &l, &wire(f32::NAN)).is_err());
}

#[test]
fn media_revoked_while_verifying_is_not_returned() {
    let t = CompiledTemplate::parse_json(GEMINI).unwrap();
    let (r, l) = lease();
    let mut check = |e: Evidence<'_>| {
        if matches!(e, Evidence::Payload { .. }) {
            assert!(r.begin_live_close(&l));
        }
        true
    };
    let (mut s, _) = open(&t, &r, &l, &mut check);
    assert_eq!(
        rx(
            &mut s,
            &l,
            br#"{"event_type":"interaction.created","interaction_id":"i1"}"#
        )
        .unwrap(),
        Observation::Ready
    );
    assert_eq!(
        rx(
            &mut s,
            &l,
            br#"{"event_type":"output.audio.append","data":"AQA=","stream_id":"s1"}"#
        )
        .unwrap(),
        Observation::Stale
    );
}
