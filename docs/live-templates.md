# Offline Live JSON PCM templates (v1)

This is an **offline development contract**, distinct from [single-sentence HTTP speech templates](./voice-templates.md). It is not a shipped Live provider, Settings editor, connection, microphone, Agent dispatcher, or package registry. None of the examples calls a server. Existing TTS and chat continue unchanged.

A template describes a finite JSON WebSocket envelope family, not a new program, process, plugin, or workflow. The same Rust compiler handles all example dialects; it contains no server/model-name branches. It does not establish that an arbitrary server implements the described protocol, is full-duplex, or follows a role instruction.

## What the author supplies

Copy an example in [examples/live-templates](../examples/live-templates), set a distinct `id` and `revision`, then map the documented server protocol using the [JSON Schema](../examples/live-templates/schema.json). The schema is an editor aid. Rust `live_template::CompiledTemplate::parse_json` on the original raw bytes is the authoritative parser. Parsing an already deserialized object loses duplicate keys. JSON Schema validity alone does not imply compiler acceptance.

- `schema_version: 1`, `driver: "ws-json-pcm@1"`: only this bounded envelope family.
- `path`: slash-prefixed relative route, no host, scheme, traversal, percent escape, query string or fragment. `query` contains fixed simple scalar values (for example `mode: "audio"`). It cannot choose known host credentials, model, role or voice. The origin, authentication, and trust policy belong to the host, **not** to a template.
- `media.input` and `media.output`: independently declare mono PCM `s16le` or `f32le` at 8–96 kHz. No sample-format inference, conversion, device handling or decoder is included.
- `startup`: `send-init`, `wait-greeting`, or `wait-queue` describes one finite initialization shape; the wait modes require an exact greeting selector. One init envelope, one ready selector with an opaque session-ID path, and an optional confirmation selector. The offline ingress below enforces opening order and one-time initialization. A real host must verify negotiated formats/capabilities and schedule deadlines.
- `append`: a fixed JSON object with one `media.base64` binding. Compile host-provided, aligned original PCM bytes to an envelope (up to 128 KiB, rejecting nonfinite F32); no microphone capture, resampling, pacing or send.
- `output`: exact audio/error selectors and optional text/listen selectors. A selector has one to three ANDed exact string comparisons addressed by typed paths, and must be provably disjoint from every other event selector. Extract payload and optional opaque stream ID by separate paths.
- `close`: `socket-only` or `request-ack` (one fixed request and matching receipt). A receipt is only a structural observation, not proof that media stopped, the provider closed, or that the lease can be released.

A `fixed` object carries bounded provider wire constants and explicitly present object/array parents. A binding writes one absent object leaf, for example `["session","audio","output","voice"]` or `["generation_config","speech_config",0,"voice"]`. An integer means an array index, never an expression; strings are exact keys. No interpolation, dynamic event filters, executable expressions, arbitrary code, retries, loops, files or interpolation of URLs. Bindings cannot overwrite literals, overlap other bindings, change known control discriminators or reserved identities, or inject known credential/context/tool/reference-media fields. Role instructions bind exactly once to a supported role-named leaf: instructions, prompt, system_message, system_prompt, system_instruction, text_prompt, persona or role_speech_instruction (underscore/case variants accepted). This is a structural convention, not a guarantee of server semantics.

The bound values available during init are:

| Source | Type / meaning |
|---|---|
| `connection.model` | Host-selected model ID; required only when bound. A server-selected fixed model needs no explicit binding. |
| `voice.id` | Host-selected provider voice ID; required only when bound. |
| `role.speech_instruction` | Host-authorized, frozen speech persona text; required once. Not the full Agent prompt, tools, memory, history or private files. |
| `media.input_rate_hz`, `media.output_rate_hz` | Derived integer format rate, not a separate conflicting constant. |
| `media.shared_s16_rate_hz` | Derived shared rate; only when both formats are identical PCM16. |
| `media.input_pcm_mime`, `media.output_pcm_mime` | Derived `audio/pcm;rate=...` string; PCM16 only. |
| `media.base64` | Append only, base64 of validated PCM input. |

The compiler caps template bytes (16 KiB), nesting (12), nodes (512), map/array entries (32/16), literal UTF-8 bytes (2048) and binding path steps (8). It rejects duplicate JSON keys, malformed UTF-8, unsafe number ranges, reserved prototype keys, trailing JSON, unsupported versions/struct fields and overlapping selectors. It limits known protocol fields (including known credential aliases, control IDs, static role/voice/model overrides, context-message arrays and `store: true`) as defense in depth.

## Example contract coverage, not actual model verification

| Example | Wire contract and version | Demonstrated offline |
|---|---|---|
| [vLLM Live](../examples/live-templates/vllm-openai-live.json) | [vLLM-Omni 0.36.0rc1 Live sessions API](https://github.com/vllm-project/vllm-omni/blob/v0.36.0rc1/docs/serving/live_sessions_api.md), `/v1/live/sessions` | `session.start`, `session.started`, capabilities confirmation, symmetric 24 kHz PCM16, append/delta and close/closed |
| [Gemini Live Interactions](../examples/live-templates/gemini-live-interactions.json) | [Official Live Interactions docs](https://aistudio.google.com/docs/live-api/live-interactions), `/v1beta/interactions/live` | Distinct `event_type` discriminator, nested speech config, 16 kHz input/24 kHz output PCM16, interaction/stream IDs, complete/completed |
| [MiniCPM native audio](../examples/live-templates/minicpm-native-f32.json) | [Pinned Gateway protocol](https://github.com/OpenBMB/MiniCPM-o-Demo/blob/47709a9210dfd71afa76c058e017fc8c4db5c8d2/docs/audio-duplex-protocol.md), `/v1/realtime?mode=audio` | Queue receipt before init, asymmetric 16→24 kHz float32, distinct audio/text/listen kinds, close/closed |

This is deliberately not the vLLM-Omni v0.34 native duplex protocol or old OpenAI Realtime text/turn protocol. SGLang's [native full-duplex protocol](https://sgl-project.github.io/sglang-omni/developer_reference/full_duplex_guide.html#native-full-duplex-protocol) needs capability discovery before session and server greeting/update/updated order; only the finite greeting pattern is tested here, not SGLang's actual handshake. MiniCPM's actual queue timing and response gating need a runtime driver; classifying a queue event is not a session state machine.

Gemini is an offline wire comparator, not permission to contact a paid or cloud endpoint. Qwen Audio4 requires a delegation object and Azure voice selection can require structured objects: those shapes are intentionally outside this generic v1 compiler. Moshi/PersonaPlex binary/codec or native conditioning protocols, WebRTC remote tracks, arbitrary reference upload, model switching and context adaptation need separate reviewed capabilities. None of the examples is a promise that a local 16 GB GPU can run a given model/version; no model weights or API credentials are included.

## What passing validation does not prove

`CompiledTemplate::classify` operates on already parsed example JSON and yields structural observations. It does not decode inbound base64, prove stream identity or freshness, authorize a session transition, handle duplicate raw wire keys, or certify that a close receipt is valid. The separate offline ingress validates bounded raw frames and PCM under a current lease; the real host must still verify negotiated formats/identity, implement its protocol state, schedule cancellation, and fence every actual device operation. No substring/event priority guessing or automatic protocol fallback.

The body literals and selectors are deliberately extensible. A data-only compiler cannot know that a new vendor's differently named field has a privileged effect, that a route is harmless, or that the target really interprets a field as role conditioning. **Passing validation is not trust or permission**: no generic outbound network route is enabled by this change. Before network activation, authorize the separately chosen origin, pin a reviewed protocol/profile revision and enforce its permitted operations/options (including storage, external search, paid actions, resumption and who sees voice/persona data). An arbitrary third-party server may ignore declared restrictions; do not send private speech or credentials to unreviewed endpoints. Do not use a blacklist as the security model.

`requested_tools: "none" | "structured-calls" | "delegate-to-host"` is advisory, default `none`, not a provider capability or grant. The compiler has no tool definitions, call/result dispatch, context mutation, host Agent bridge or side effects. Any future actual native delegation or structured calls must go through Kokoro's existing authorized host Agent boundary. Unsupported models remain explicitly chat-only. Any transcript-triggered delegation requires a separate trusted, consented host flow with acknowledgement/de-duplication; it is not implemented here. Role switching must revoke the prior session and take a fresh authoritative role snapshot.

## Offline inbound adapter

`live_template::wire::WireIngress` accepts **one complete text-frame payload** per call. There is no socket client, Settings toggle, audio device, tool invocation or paid service. A transport must impose equivalent size limits **during assembly/decompression**, before passing a message to this adapter. It does not parse binary audio protocols, batched Gemini events, WebRTC tracks, or reassemble fragments.

1. A trusted host independently approves the connection, template revision and speech persona. Pass its actual process-wide [media registry/lease](./voice-media-ownership.md), monotonic opening deadline, and a verifier pinned to that protocol and revision to `start`. Inspect/dispatch an optional init just once. Queued profiles only yield init after the greeting has also been verified. Keep callbacks tagged with their original lease; never stamp old I/O with the current lease.
2. `receive` checks the native lease and enforces greeting → ready → optional confirmation. Its verifier sees the original bounded JSON and must positively verify peer identity/negotiation, expected codecs/rates and stream/interruption state. Where no negotiated format is echoed, only a separately reviewed fixed contract can supply it. A confirmation cannot grant new capabilities. Allow only known benign unmapped frames; unsupported required semantics are a reason to refuse the profile. A validating closure is host code, never community-supplied code.
3. PCM observations contain the unchanged sample bytes, declared format and optional **provider stream** ID. They do not mean audio was played; a stream ID is not a turn ID, a transcript is display-only, and `Listen` is not authorization to record. Check the lease, original transport, stream generation and playout ownership again when handing bytes to the device. No previous stream becomes current merely because a later incoming message named it.
4. Stop locally **before** disconnecting, interrupting an uncorrelated stream, or switching persona, and retire queued media. `stop`, EOF, provider error and a close receipt never free the native lease or assert clean device teardown. While waiting for a peer that sends no packets, the real transport must arm its own timeout and close; ingress checks the fixed deadline only when receiving a frame. No idle-session/billing timeout, pause/resume or reconnect is implemented.

Wire JSON requires unique keys, one root object, depth ≤12 and ≤512 nodes. Decoded PCM is at most 128 KiB per observation, with strict standard base64, complete mono samples and finite F32 values. The original 16 KiB template byte cap and 2 KiB literal limit are unchanged. Wire parsing permits larger audio strings but still restricts the whole message (base64 length for 128 KiB PCM plus 16 KiB envelope overhead). It retains no history or pending audio frames. Do **not** forward the result directly to the offline TypeScript VoiceSession fake: that sink accepts only mono 24 kHz PCM16 in frames ≤16,384 bytes. A future bridge must negotiate the exact format (or reject it), slice on sample boundaries within existing queue/backpressure limits, and propagate interruption/ownership fencing across every slice. In particular, an F32 payload cannot be relabeled PCM16.

The tests distinguish vLLM 0.36.0rc1’s extra capabilities event, Gemini turn-mode per-stream IDs and MiniCPM’s queue/F32. A single-channel duplex profile and a turn-oriented profile are **not** interchangeable. The harness does not infer an official OpenAI Live profile from vLLM, nor interpret `/v1/realtime` as `/v1/live/sessions`. Unreviewed Realtime, executable tool events, unsupported batch/interrupt shapes and other dialects need their own verified semantics before production use. Real service sessions, desktop audio and Steam distribution are not validated.

## Validation for developers

From the repo root with the normal Rust/native development environment:

```sh
cargo test --manifest-path src-tauri/Cargo.toml live_template::
cargo clippy --manifest-path src-tauri/Cargo.toml --lib -- -D warnings
```

Fixtures and focused tests are pure offline examples. They exercise actual Rust compiler output and structural classification across the three dialects, typed nested field paths, base64 input chunk compilation, missing host values and missing/distinct-dialect identity, malformed/oversized templates, raw duplicate keys, conflicting selectors, semantic role and credential aliases, and invalid media. No calls, voices, provider negotiation, live media, model compute, UI, or Steam acceptance have been tested by this module.
