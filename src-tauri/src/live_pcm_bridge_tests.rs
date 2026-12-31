use super::*;

fn lease() -> (VoiceMediaRegistry, LiveMediaLease) {
    let registry = VoiceMediaRegistry::default();
    let lease = registry.reserve_live("offline").unwrap();
    (registry, lease)
}

fn observation(format: PcmFormat, bytes: Vec<u8>) -> Observation {
    Observation::Pcm {
        bytes,
        format,
        stream_id: Some("fixture".into()),
    }
}

fn pattern(size: usize) -> Vec<u8> {
    (0..size).map(|n| (n % 251) as u8).collect()
}

#[test]
fn startup_and_offer_refuse_incompatible_audio_instead_of_relabeling() {
    let (r, l) = lease();
    for f in [
        PcmFormat {
            codec: PcmCodec::F32le,
            ..OUTPUT_FORMAT
        },
        PcmFormat {
            sample_rate_hz: 16_000,
            ..OUTPUT_FORMAT
        },
        PcmFormat {
            sample_rate_hz: 48_000,
            ..OUTPUT_FORMAT
        },
        PcmFormat {
            channels: 2,
            ..OUTPUT_FORMAT
        },
    ] {
        assert!(PcmBridge::start(&r, l.clone(), f).is_err());
        let mut bridge = PcmBridge::start(&r, l.clone(), OUTPUT_FORMAT).unwrap();
        assert!(bridge
            .offer(&l, 0, observation(f, 1.0f32.to_le_bytes().to_vec()))
            .is_err());
        assert!(bridge.drain(&l, 0, 4).unwrap().is_none());
        assert!(!bridge
            .offer(&l, 0, observation(OUTPUT_FORMAT, vec![1, 0]))
            .unwrap());
    }
}

#[test]
fn packet_bound_and_sample_alignment_checked_again_at_boundary() {
    let (r, l) = lease();
    for size in [0, 1, MAX_WIRE_AUDIO_BYTES + 2] {
        let mut bridge = PcmBridge::start(&r, l.clone(), OUTPUT_FORMAT).unwrap();
        assert!(bridge
            .offer(&l, 0, observation(OUTPUT_FORMAT, vec![0; size]))
            .is_err());
        assert!(bridge.drain(&l, 0, usize::MAX).unwrap().is_none());
    }
}

#[test]
fn split_and_grant_are_lossless_and_sequences_are_generation_local() {
    let (r, l) = lease();
    let mut bridge = PcmBridge::start(&r, l.clone(), OUTPUT_FORMAT).unwrap();
    let input = pattern(19_200);
    assert!(bridge
        .offer(&l, 0, observation(OUTPUT_FORMAT, input.clone()))
        .unwrap());
    assert!(bridge.drain(&l, 0, 0).unwrap().is_none());
    let first = bridge.drain(&l, 0, usize::MAX).unwrap().unwrap();
    let second = bridge.drain(&l, 0, usize::MAX).unwrap().unwrap();
    assert_eq!(
        (
            first.output,
            first.seq,
            first.sample_offset,
            first.bytes.len()
        ),
        (0, 0, 0, MAX_SLICE_BYTES)
    );
    assert_eq!(
        (
            second.output,
            second.seq,
            second.sample_offset,
            second.bytes.len()
        ),
        (0, 1, 8192, 2816)
    );
    assert_eq!([first.bytes, second.bytes].concat(), input);
    assert!(bridge.drain(&l, 0, 1).unwrap().is_none());
    let next = pattern(20);
    assert!(bridge
        .offer(&l, 0, observation(OUTPUT_FORMAT, next.clone()))
        .unwrap());
    let third = bridge.drain(&l, 0, 3).unwrap().unwrap();
    let fourth = bridge.drain(&l, 0, 10).unwrap().unwrap();
    assert_eq!(
        (third.seq, third.sample_offset, third.bytes.len()),
        (2, 9600, 6)
    );
    assert_eq!(
        (fourth.seq, fourth.sample_offset, fourth.bytes.len()),
        (3, 9603, 14)
    );
    assert_eq!([third.bytes, fourth.bytes].concat(), next);
}

#[test]
fn one_packet_is_the_fixed_scratch_limit_and_max_packet_is_lossless() {
    let (r, l) = lease();
    let mut bridge = PcmBridge::start(&r, l.clone(), OUTPUT_FORMAT).unwrap();
    let data = pattern(MAX_WIRE_AUDIO_BYTES);
    assert!(bridge
        .offer(&l, 0, observation(OUTPUT_FORMAT, data.clone()))
        .unwrap());
    let mut frames = Vec::new();
    while let Some(slice) = bridge.drain(&l, 0, usize::MAX).unwrap() {
        assert_eq!(slice.seq, frames.len() as u64);
        assert_eq!(slice.sample_offset, frames.len() as u64 * 8192);
        assert_eq!(slice.bytes.len(), MAX_SLICE_BYTES);
        frames.push(slice.bytes);
    }
    assert_eq!(frames.len(), 8);
    assert_eq!(frames.concat(), data);
}

#[test]
fn push_overflow_is_terminal_even_after_partial_handoff() {
    let (r, l) = lease();
    let mut bridge = PcmBridge::start(&r, l.clone(), OUTPUT_FORMAT).unwrap();
    assert!(bridge
        .offer(&l, 0, observation(OUTPUT_FORMAT, pattern(20)))
        .unwrap());
    assert_eq!(bridge.drain(&l, 0, 1).unwrap().unwrap().bytes.len(), 2);
    assert!(bridge
        .offer(&l, 0, observation(OUTPUT_FORMAT, vec![1, 0]))
        .is_err());
    assert!(bridge.drain(&l, 0, 100).unwrap().is_none());
    assert!(bridge.stop_output(&l, 0).unwrap().is_none());
    assert!(!bridge
        .offer(&l, 0, observation(OUTPUT_FORMAT, vec![2, 0]))
        .unwrap());
    // Failure does not acknowledge host or native resource release.
    assert!(r.live_is_current(&l));
    assert!(r.reserve_live("other").is_err());
}

#[test]
fn stale_callbacks_and_grants_do_not_retag_audio_after_stop_or_reconnect() {
    let (r, l) = lease();
    let mut bridge = PcmBridge::start(&r, l.clone(), OUTPUT_FORMAT).unwrap();
    assert!(bridge
        .offer(&l, 0, observation(OUTPUT_FORMAT, pattern(20)))
        .unwrap());
    let first = bridge.drain(&l, 0, 1).unwrap().unwrap();
    assert_eq!(first.output, 0);
    assert_eq!(bridge.stop_output(&l, 0).unwrap(), Some(1));
    assert!(bridge.drain(&l, 0, 100).unwrap().is_none());
    assert!(!bridge
        .offer(&l, 0, observation(OUTPUT_FORMAT, vec![1, 0]))
        .unwrap());
    assert!(bridge.stop_output(&l, 0).unwrap().is_none());
    assert!(bridge
        .offer(&l, 1, observation(OUTPUT_FORMAT, vec![2, 0]))
        .unwrap());
    assert!(bridge.drain(&l, 0, usize::MAX).unwrap().is_none());
    let new = bridge.drain(&l, 1, usize::MAX).unwrap().unwrap();
    assert_eq!((new.output, new.seq, new.sample_offset), (1, 0, 0));
    assert_eq!(new.bytes, [2, 0]);
    assert!(bridge
        .offer(&l, 1, observation(OUTPUT_FORMAT, pattern(20)))
        .unwrap());
    assert!(r.begin_live_close(&l));
    assert!(bridge.drain(&l, 1, 100).unwrap().is_none());
    assert!(!bridge
        .offer(&l, 1, observation(OUTPUT_FORMAT, vec![1, 0]))
        .unwrap());
    assert!(r.reserve_live("offline").is_err());
}

#[test]
fn safe_js_counter_exhaustion_is_not_rollover() {
    let (r, l) = lease();
    let mut bridge = PcmBridge::start(&r, l.clone(), OUTPUT_FORMAT).unwrap();
    bridge.next_seq = MAX_INDEX;
    assert!(bridge
        .offer(&l, 0, observation(OUTPUT_FORMAT, vec![0, 0]))
        .unwrap());
    assert!(bridge.drain(&l, 0, 1).is_err());
    assert!(bridge.drain(&l, 0, 1).unwrap().is_none());
    let mut bridge = PcmBridge::start(&r, l.clone(), OUTPUT_FORMAT).unwrap();
    bridge.next_sample = MAX_INDEX - 1;
    assert!(bridge
        .offer(&l, 0, observation(OUTPUT_FORMAT, vec![0; 4]))
        .unwrap());
    assert!(bridge.drain(&l, 0, 2).is_err());
    let mut bridge = PcmBridge::start(&r, l.clone(), OUTPUT_FORMAT).unwrap();
    bridge.generation = MAX_INDEX;
    assert!(bridge.stop_output(&l, MAX_INDEX).is_err());
    assert!(!bridge
        .offer(&l, MAX_INDEX, observation(OUTPUT_FORMAT, vec![0, 0]))
        .unwrap());
}

#[test]
fn source_lease_must_match_and_revocation_drops_retained_scratch() {
    let (r, l) = lease();
    let mut bridge = PcmBridge::start(&r, l.clone(), OUTPUT_FORMAT).unwrap();
    assert!(bridge
        .offer(&l, 0, observation(OUTPUT_FORMAT, pattern(20)))
        .unwrap());
    assert_eq!(bridge.pending_samples(&l, 0), 10);
    assert!(r.begin_live_close(&l));
    assert_eq!(bridge.pending_samples(&l, 0), 0);
    assert!(bridge.pending.is_none());
    assert!(r.finish_live_close(&l, true));
    let next = r.reserve_live("offline").unwrap();
    assert!(PcmBridge::start(&r, l.clone(), OUTPUT_FORMAT).is_err());
    let mut new = PcmBridge::start(&r, next.clone(), OUTPUT_FORMAT).unwrap();
    assert!(new
        .offer(&next, 0, observation(OUTPUT_FORMAT, vec![0x10, 0]))
        .unwrap());
    // Old callback or credit cannot consume or disrupt current data.
    assert!(!new
        .offer(&l, 0, observation(OUTPUT_FORMAT, vec![0x33, 0]))
        .unwrap());
    assert!(new.drain(&l, 0, 1).unwrap().is_none());
    assert!(new.stop_output(&l, 0).unwrap().is_none());
    assert_eq!(new.pending_samples(&next, 0), 1);
    assert_eq!(
        new.drain(&next, 0, 1).unwrap().unwrap().bytes,
        vec![0x10, 0]
    );
}

#[test]
fn wire_to_frontend_shared_fixture_preserves_alignment_and_generation() {
    use crate::live_template::wire::{Evidence, WireIngress};
    use serde_json::json;
    use std::time::{Duration, Instant};
    let template = CompiledTemplate::parse_json(include_bytes!(
        "../../examples/live-templates/vllm-openai-live.json"
    ))
    .unwrap();
    let (r, l) = lease();
    let mut check = |event: Evidence<'_>| match event {
        Evidence::Ready { session_id, raw } => {
            session_id == "s1"
                && raw["session"]["audio"]["format"] == json!({"type":"audio/pcm","rate":24000})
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
    let mut bridge = PcmBridge::start(&r, l.clone(), template.output_format()).unwrap();
    let now = Instant::now();
    let (mut ingress, _) = WireIngress::start(
        &template,
        &r,
        l.clone(),
        InitValues {
            model: Some("fixture"),
            voice: Some("fixture"),
            role_speech_instruction: "Synthetic fixture.",
        },
        now + Duration::from_secs(3),
        &mut check,
    )
    .unwrap();
    assert_eq!(ingress.receive(&l,br#"{"type":"session.started","session":{"id":"s1","audio":{"format":{"type":"audio/pcm","rate":24000}}}}"#,now).unwrap(),Observation::AwaitConfirmation);
    assert_eq!(
        ingress
            .receive(&l, br#"{"type":"info","code":"capabilities"}"#, now)
            .unwrap(),
        Observation::Ready
    );
    let receive = |ingress: &mut WireIngress<'_>, bytes: &[u8]| {
        ingress
            .receive(
                &l,
                &serde_json::to_vec(
                    &json!({"type":"session.output_audio.delta","delta":STANDARD.encode(bytes)}),
                )
                .unwrap(),
                now,
            )
            .unwrap()
    };
    let packet = pattern(19_200);
    let verified_old = receive(&mut ingress, &packet);
    assert!(bridge.offer(&l, 0, verified_old).unwrap());
    assert_eq!(bridge.pending_samples(&l, 0), 9600);
    // Explicit sample allowances from a fictional acceptance policy (6000
    // frames less a 480-frame initial lead, followed by an independently
    // supplied later credit). No fabricated graph progress/receipt here.
    let a = bridge.drain(&l, 0, 5520).unwrap().unwrap();
    assert_eq!(bridge.pending_samples(&l, 0), 4080);
    assert!(bridge.drain(&l, 0, 0).unwrap().is_none());
    let b = bridge.drain(&l, 0, 4080).unwrap().unwrap();
    assert_eq!(bridge.pending_samples(&l, 0), 0);
    assert_eq!([a.bytes.clone(), b.bytes.clone()].concat(), packet);
    // A queued old provider observation has the old generation; do not map
    // it to whichever local generation happens to be current at delivery.
    let stale = receive(&mut ingress, &[12, 34]);
    assert_eq!(bridge.stop_output(&l, 0).unwrap(), Some(1));
    assert!(!bridge.offer(&l, 0, stale).unwrap());
    assert!(bridge
        .offer(&l, 1, receive(&mut ingress, &[0, 128, 255, 127]))
        .unwrap());
    let c = bridge.drain(&l, 1, 2).unwrap().unwrap();
    let fixture = |slice: PcmSlice| {
        json!({
            "output":slice.output,"seq":slice.seq,"sample_offset":slice.sample_offset,
            "format":{"codec":match slice.format.codec {PcmCodec::S16le=>"s16le",PcmCodec::F32le=>"f32le"},"sample_rate_hz":slice.format.sample_rate_hz,"channels":slice.format.channels},
            "base64":STANDARD.encode(slice.bytes)
        })
    };
    let actual = json!({"frames":[fixture(a),fixture(b),fixture(c)]});
    let expected: Value = serde_json::from_str(include_str!(
        "../../src/core/services/fixtures/live-pcm-bridge.json"
    ))
    .unwrap();
    assert_eq!(actual, expected);
}
