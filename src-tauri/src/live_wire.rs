//! Offline JSON WebSocket ingress for one host-owned transport. There is no
//! socket, microphone, playout, tool or registry mutation in this module.
use super::*;
use crate::voice_media::{LiveMediaLease, VoiceMediaRegistry};
use std::time::Instant;

const MAX_ENCODED: usize = 4 * MAX_WIRE_AUDIO_BYTES.div_ceil(3);

fn wire_json(raw: &[u8]) -> Result<Value> {
    let value = parse_value(raw, MAX_ENCODED + MAX_TEMPLATE_BYTES, MAX_ENCODED)?;
    ensure(value.is_object(), "Expected one Live wire object")?;
    Ok(value)
}

fn decode_audio(format: PcmFormat, encoded: &str) -> Result<Vec<u8>> {
    ensure(encoded.len() <= MAX_ENCODED, "Oversized Live audio")?;
    let pcm = STANDARD
        .decode(encoded)
        .map_err(|_| invalid("Invalid Live audio base64"))?;
    format.validate_chunk(&pcm)?;
    Ok(pcm)
}

/// Handshake evidence is passed, in original bounded JSON form, to the
/// trusted host's pinned protocol verifier. Neither a wire discriminator nor
/// a community template can verify negotiated formats or change permissions.
pub enum Evidence<'a> {
    Greeting {
        raw: &'a Value,
    },
    Ready {
        session_id: &'a str,
        raw: &'a Value,
    },
    Confirmation {
        session_id: &'a str,
        raw: &'a Value,
    },
    /// Re-check active stream/format/context at each observed media payload.
    Payload {
        session_id: &'a str,
        stream_id: Option<&'a str>,
        raw: &'a Value,
    },
    /// Only the pinned profile may allow an unmapped, informational frame.
    Unmapped {
        raw: &'a Value,
    },
}

#[derive(Debug, PartialEq)]
pub enum Observation {
    /// A host-bound init compiled once after the selected startup signal.
    Init(Value),
    AwaitConfirmation,
    /// Protocol admission, not a grant to capture/play/call a tool.
    Ready,
    /// Audio still needs a current playout lease and stream/interruption check
    /// at the actual sink. No PTS, turn ID or played duration is fabricated.
    Pcm {
        bytes: Vec<u8>,
        format: PcmFormat,
        stream_id: Option<String>,
    },
    PartialText {
        text: String,
        stream_id: Option<String>,
    },
    Listen,
    /// Unknown in this profile, never a command or an implicit turn end.
    Unmapped,
    /// No further material from this session can be admitted.
    End,
    Stale,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Greeting,
    Ready,
    Confirmation,
    Open,
    End,
}

pub struct WireIngress<'a> {
    template: &'a CompiledTemplate,
    registry: &'a VoiceMediaRegistry,
    lease: LiveMediaLease,
    init: Option<Value>,
    session: Option<String>,
    phase: Phase,
    opening_deadline: Instant,
    verify: &'a mut dyn FnMut(Evidence<'_>) -> bool,
}

impl<'a> WireIngress<'a> {
    /// Bind this driver to exactly one transport callback source. The host
    /// separately approves origin/profile, pins the verifier and sets deadlines.
    /// A reconnect gets a new lease and driver; never retag an old callback.
    pub fn start(
        template: &'a CompiledTemplate,
        registry: &'a VoiceMediaRegistry,
        lease: LiveMediaLease,
        values: InitValues<'_>,
        opening_deadline: Instant,
        verify: &'a mut dyn FnMut(Evidence<'_>) -> bool,
    ) -> Result<(Self, Option<Value>)> {
        ensure(registry.live_is_current(&lease), "Stale Live media lease")?;
        ensure(
            Instant::now() < opening_deadline,
            "Live handshake deadline elapsed",
        )?;
        let mut init = Some(template.compile_init(values)?);
        let (phase, send) = match template.startup_mode() {
            StartupMode::SendInit => (Phase::Ready, init.take()),
            StartupMode::WaitGreeting | StartupMode::WaitQueue => (Phase::Greeting, None),
        };
        Ok((
            Self {
                template,
                registry,
                lease,
                init,
                session: None,
                phase,
                opening_deadline,
                verify,
            },
            send,
        ))
    }

    /// Synchronous local fence, before sending close. It does not release the
    /// owner registry: a remote close/EOF cannot prove native media cleanup.
    pub fn stop(&mut self) {
        self.phase = Phase::End;
        self.init = None;
        self.session = None;
    }

    fn check_payload(&mut self, stream_id: Option<&str>, raw: &Value) -> Result<()> {
        let session_id = self
            .session
            .as_deref()
            .ok_or(invalid("Missing Live session"))?;
        ensure(
            (self.verify)(Evidence::Payload {
                session_id,
                stream_id,
                raw,
            }),
            "Unverified Live stream",
        )
    }

    /// The verifier must check the selected service's actual negotiation (or an
    /// independently reviewed fixed profile); it must not blindly trust the
    /// template. Verification is bound at start, not supplied by raw frames.
    /// A delayed callback from another transport has no effect, even if malformed.
    pub fn receive(
        &mut self,
        source: &LiveMediaLease,
        raw: &[u8],
        now: Instant,
    ) -> Result<Observation> {
        if source != &self.lease {
            return Ok(Observation::Stale);
        }
        if self.phase == Phase::End || !self.registry.live_is_current(&self.lease) {
            self.stop();
            return Ok(Observation::Stale);
        }
        let result = (|| {
            ensure(
                self.phase == Phase::Open || now < self.opening_deadline,
                "Live handshake deadline elapsed",
            )?;
            let frame = wire_json(raw)?;
            match self.template.classify(&frame)? {
                Envelope::Greeting if self.phase == Phase::Greeting => {
                    ensure(
                        (self.verify)(Evidence::Greeting { raw: &frame }),
                        "Unverified Live greeting",
                    )?;
                    self.phase = Phase::Ready;
                    Ok(Observation::Init(
                        self.init.take().ok_or(invalid("Missing Live init"))?,
                    ))
                }
                Envelope::Ready { session_id } if self.phase == Phase::Ready => {
                    ensure(
                        (self.verify)(Evidence::Ready {
                            session_id,
                            raw: &frame,
                        }),
                        "Live handshake not verified",
                    )?;
                    self.session = Some(session_id.to_owned());
                    if self.template.requires_confirmation() {
                        self.phase = Phase::Confirmation;
                        Ok(Observation::AwaitConfirmation)
                    } else {
                        self.phase = Phase::Open;
                        Ok(Observation::Ready)
                    }
                }
                Envelope::Confirmation if self.phase == Phase::Confirmation => {
                    let session_id = self
                        .session
                        .as_deref()
                        .ok_or(invalid("Missing Live session"))?;
                    ensure(
                        (self.verify)(Evidence::Confirmation {
                            session_id,
                            raw: &frame,
                        }),
                        "Live confirmation not verified",
                    )?;
                    self.phase = Phase::Open;
                    Ok(Observation::Ready)
                }
                Envelope::Audio { base64, stream_id } if self.phase == Phase::Open => {
                    self.check_payload(stream_id, &frame)?;
                    let format = self.template.output_format();
                    Ok(Observation::Pcm {
                        bytes: decode_audio(format, base64)?,
                        format,
                        stream_id: stream_id.map(str::to_owned),
                    })
                }
                Envelope::Text { partial, stream_id } if self.phase == Phase::Open => {
                    self.check_payload(stream_id, &frame)?;
                    Ok(Observation::PartialText {
                        text: partial.into(),
                        stream_id: stream_id.map(str::to_owned),
                    })
                }
                Envelope::Listen if self.phase == Phase::Open => {
                    self.check_payload(None, &frame)?;
                    Ok(Observation::Listen)
                }
                Envelope::Error => Err(invalid("Live provider reported an error")),
                Envelope::CloseReceipt => {
                    self.stop();
                    Ok(Observation::End)
                }
                Envelope::Unknown => {
                    ensure(
                        (self.verify)(Evidence::Unmapped { raw: &frame }),
                        "Unreviewed Live wire event",
                    )?;
                    Ok(Observation::Unmapped)
                }
                _ => Err(invalid("Out-of-order Live wire event")),
            }
        })();
        if !self.registry.live_is_current(&self.lease) {
            self.stop();
            return Ok(Observation::Stale);
        }
        if result.is_err() {
            self.stop();
        }
        result
    }
}

#[cfg(test)]
#[path = "live_wire_tests.rs"]
mod tests;
