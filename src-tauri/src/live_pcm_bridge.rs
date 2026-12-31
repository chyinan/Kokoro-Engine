//! Offline handoff of one verified wire PCM packet at a time to a sink that
//! supports 24 kHz mono s16le. This is not a sink or an admission/consumption
//! receipt; the host must provide actual remaining sample credit.
use super::{wire::Observation, *};
use crate::voice_media::{LiveMediaLease, VoiceMediaRegistry};

pub const OUTPUT_FORMAT: PcmFormat = PcmFormat {
    codec: PcmCodec::S16le,
    sample_rate_hz: 24_000,
    channels: 1,
};
pub const MAX_SLICE_BYTES: usize = 16_384;
// Number.isSafeInteger in the current offline VoiceSession sink contract.
const MAX_INDEX: u64 = (1u64 << 53) - 1;

#[derive(Debug, PartialEq)]
pub struct PcmSlice {
    pub output: u64,
    pub seq: u64,
    /// Source samples offered to this output generation, not a played clock.
    pub sample_offset: u64,
    pub format: PcmFormat,
    pub bytes: Vec<u8>,
}

struct Packet {
    bytes: Vec<u8>,
    cursor: usize,
}

/// Owned by one trusted transport host. Provider metadata cannot supply a
/// native lease or choose a local generation. No sockets or IPC are opened.
pub struct PcmBridge<'a> {
    registry: &'a VoiceMediaRegistry,
    lease: LiveMediaLease,
    generation: u64,
    next_seq: u64,
    next_sample: u64,
    pending: Option<Packet>,
    ended: bool,
}

fn advance(index: u64, amount: u64) -> Result<u64> {
    index
        .checked_add(amount)
        .filter(|value| *value <= MAX_INDEX)
        .ok_or(invalid("Live PCM index exhausted"))
}

impl<'a> PcmBridge<'a> {
    /// The host checks its selected profile before opening a transport and
    /// verifies actual format/stream identity in WireIngress. There is no
    /// rate/codec/channel conversion or format inference here.
    pub fn start(
        registry: &'a VoiceMediaRegistry,
        lease: LiveMediaLease,
        format: PcmFormat,
    ) -> Result<Self> {
        ensure(registry.live_is_current(&lease), "Stale Live media lease")?;
        ensure(
            format == OUTPUT_FORMAT,
            "Unsupported Live playout PCM format",
        )?;
        Ok(Self {
            registry,
            lease,
            generation: 0,
            next_seq: 0,
            next_sample: 0,
            pending: None,
            ended: false,
        })
    }

    fn current(&mut self, source: &LiveMediaLease, generation: u64) -> bool {
        if self.ended || self.lease != *source || self.generation != generation {
            return false;
        }
        if !self.registry.live_is_current(source) {
            self.stop();
            return false;
        }
        true
    }

    /// Feed only observations from this generation's validated transport
    /// callback (not a generation read at delivery time). False is stale.
    /// An error is terminal: the host must fence the sink and transport.
    /// A prior submitted slice cannot be retracted by this bridge.
    pub fn offer(
        &mut self,
        source: &LiveMediaLease,
        generation: u64,
        observation: Observation,
    ) -> Result<bool> {
        if !self.current(source, generation) {
            return Ok(false);
        }
        let result = (|| {
            ensure(self.pending.is_none(), "Live PCM scratch overflow")?;
            let Observation::Pcm { bytes, format, .. } = observation else {
                return Err(invalid("Expected Live PCM"));
            };
            ensure(
                format == OUTPUT_FORMAT,
                "Unsupported Live playout PCM format",
            )?;
            format.validate_chunk(&bytes)?;
            self.pending = Some(Packet { bytes, cursor: 0 });
            Ok(true)
        })();
        if result.is_err() {
            self.stop();
        }
        result
    }

    /// Remaining unhanded source samples in this one scratch packet,
    /// not free sink capacity. A transport that supports intake backpressure
    /// can wait for zero before accepting another audio packet.
    pub fn pending_samples(&mut self, source: &LiveMediaLease, generation: u64) -> usize {
        if !self.current(source, generation) {
            return 0;
        }
        self.pending
            .as_ref()
            .map_or(0, |packet| (packet.bytes.len() - packet.cursor) / 2)
    }

    /// Drain at most the caller's independently reserved *sample* credit and
    /// the sink's per-frame cap. Zero credit defers the packet without copying.
    /// Do not call repeatedly on the same credit; a returned slice is handed
    /// out at most once, regardless of whether delivery succeeds. Retained
    /// old in-flight allocations and graph lead remain the host's responsibility.
    pub fn drain(
        &mut self,
        source: &LiveMediaLease,
        generation: u64,
        frame_credit: usize,
    ) -> Result<Option<PcmSlice>> {
        if !self.current(source, generation) || frame_credit == 0 {
            return Ok(None);
        }
        let Some(packet) = self.pending.as_mut() else {
            return Ok(None);
        };
        let frame_count = frame_credit
            .min(MAX_SLICE_BYTES / 2)
            .min((packet.bytes.len() - packet.cursor) / 2);
        let (Ok(next_seq), Ok(next_sample)) = (
            advance(self.next_seq, 1),
            advance(self.next_sample, frame_count as u64),
        ) else {
            self.stop();
            return Err(invalid("Live PCM index exhausted"));
        };
        let end = packet.cursor + frame_count * 2;
        let slice = PcmSlice {
            output: generation,
            seq: self.next_seq,
            sample_offset: self.next_sample,
            format: OUTPUT_FORMAT,
            bytes: packet.bytes[packet.cursor..end].to_vec(),
        };
        packet.cursor = end;
        if end == packet.bytes.len() {
            self.pending = None;
        }
        self.next_seq = next_seq;
        self.next_sample = next_sample;
        // The sink still checks authority again at the actual handoff.
        if !self.current(source, generation) {
            return Ok(None);
        }
        Ok(Some(slice))
    }

    /// Synchronous local fence. The host must stop the old sink generation,
    /// cancel its grants and independently establish the new source mapping
    /// before any new-generation bytes are offered.
    pub fn stop_output(&mut self, source: &LiveMediaLease, generation: u64) -> Result<Option<u64>> {
        if !self.current(source, generation) {
            return Ok(None);
        }
        let next = match advance(self.generation, 1) {
            Ok(next) => next,
            Err(e) => {
                self.stop();
                return Err(e);
            }
        };
        self.generation = next;
        self.pending = None;
        self.next_seq = 0;
        self.next_sample = 0;
        Ok(Some(next))
    }

    /// Terminal admission fence, not proof of stopped playback, remote
    /// teardown, native media release or resettable transport.
    pub fn stop(&mut self) {
        self.ended = true;
        self.pending = None;
    }
}

#[cfg(test)]
#[path = "live_pcm_bridge_tests.rs"]
mod tests;
