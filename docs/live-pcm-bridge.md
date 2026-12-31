# Live PCM handoff: offline compatibility contract

This layer connects the shape of verified Rust wire observations to the
existing **offline** VoiceSession PCM fixture. It is not a provider, IPC
protocol, graph queue, microphone path, hardware clock or release feature.
Nothing calls it during product use. The native media admission and Live
wire verifier remain separate prerequisites. Ordinary TTS is unchanged.

## Fixed format and local ownership

- Current accepted output is mono signed 16-bit little-endian PCM at 24,000
  Hz. A host must check the selected compiled output format before opening
  a provider, and the pinned wire verifier must verify actual format and
  stream identity. The bridge checks format again on each PCM observation.
  It rejects F32, another sample rate, multiple channels, empty/unaligned/
  oversized audio, or a non-PCM observation. It does not relabel, resample,
  downmix or reinterpret audio. A provider may be ingress-compatible but
  still not playable through this bridge.
- Bind one bridge instance to one host-owned transport and native
  LiveMediaLease. Start with generation zero. The host supplies the original
  verified stream's immutable local generation, never "whichever generation
  is active now." Provider session ID, stream ID, transcript, and template
  cannot grant the local lease. Stale source/generation callbacks or grants
  have no effect. A future real host must use the same generation counter
  for the sink, or an explicitly bound equivalent, not create independent
  counters and assume they coincide.
- Stop local output and revoke its credit before activating the next
  generation. The bridge invalidates retained packet data and resets its
  sequence/sample ordinals. A slice handed out earlier remains tagged with
  its original generation; actual sink admission must check the current
  native owner and output generation again, including following any async
  boundary. Stop/hangup isn't a successful local-cleanup acknowledgment.

## One bounded packet and explicit sample grants

The verified wire parser already bounds each audio observation to 128 KiB.
The bridge owns at most one such packet and a cursor. Do not keep a second
queue of pending wire observations. With a pausable transport, pause audio
intake while pending_samples() remains nonzero. With an unpausable provider,
an overlapping PCM observation is an explicit terminal error. The host must
stop/fence media and tear down that session; no silent drop, retry, relabel,
implicit provider fallback or same-lease restart. An already delivered
prefix may have scheduled or played; clearing the undelivered suffix is not
a rollback of that prefix.

The host independently reserves the remaining sink sample capacity and
passes that grant to drain(). A slice is at most 16 KiB / 8192 samples, may
be smaller than the supplied grant, and is always aligned to whole PCM
samples. Zero credit consumes nothing. A returned slice is handed out only
once, not proof of delivery or consumption. It has local output generation,
contiguous sequence, sample_offset counting previous source samples handed
out in that generation, declared format and bytes. The counters fail closed
before exceeding JS safe-integer range. sample_offset is not hardware
position, wall time, conversation/turn boundaries, provider truncate offset,
or transcript/viseme timing.

The bridge does not mint or return credits. The host must not recycle credit
on receiving a chunk, on Promise<void> from scheduling, or by wall-clock
elapsed time. It must calculate a finite graph-based budget for pending
scheduling plus scheduled lead, including initial lead once, and preserve
pending allocations across cancellation until disposed. Debit actual samples
and prevent duplicate reservations, stale grants/replays and unbounded in-flight
copies. Keep the single raw parser/message allocation separate from admitted
playout budget, and test source-side backpressure/overflow.

In the offline TypeScript session, the existing player's Live-only PCM sink
reserves **before copying**. Its 6,000-frame window covers outstanding
reservations and scheduled graph lead (including the 480-frame startup lead),
at 24 kHz mono S16LE. Over-capacity push input closes the session with
`pcm-capacity`; it is not silently dropped. Unsettled work remains charged
across owner changes. Graph time is not a hardware clock or a played ACK.
Ordinary TTS retains its 8-second scheduling limit.

The native parser is not connected to this sink. Production needs one trusted,
serialized owner to bind a generation-scoped reservation to each Rust drain
**before** handing out samples; a capacity snapshot is not authorization.
Source-side backpressure, authenticated IPC, device cleanup and actual
end-to-ear latency are unverified.

## Verification

Rust tests in live_pcm_bridge_tests.rs use the actual WireIngress and
VoiceMediaRegistry modules. The generated shape matches the shared fixture
src/core/services/fixtures/live-pcm-bridge.json exactly. The synthetic
19,200-byte legal packet is reassembled byte-for-byte from 11,040 and 8,160
bytes under two distinct sample grants (5520 + 4080). This illustrates a
hypothetical 6000-frame window with a 480-frame initial lead, not a fixed
latency promise or proof of graph progress. A second generation restarts
indices and rejects delayed old callbacks. Other tests exercise all
supported packet boundaries, maximum 128 KiB / 8 full-size slices, resource
overflow, incompatible formats, revoked native lease and counter exhaustion.

The existing fake VoiceSessions test harness consumes the same fixture:

    npm test -- src/core/services/live-pcm-bridge.test.ts src/core/services/voice-session.test.ts src/lib/voice-session-player.test.ts src/lib/audio-player.test.ts

Run the ordinary Rust test suite to verify the native half. Neither fixture
establishes a native Rust→JS IPC transport, nor live provider support,
successful real playback, latency, interruption semantics, physical duplex,
Steam eligibility, or paid/account/device testing.
