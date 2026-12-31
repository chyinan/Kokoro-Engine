# Offline Live JSON PCM templates (v1)

This is an **offline development contract**, distinct from [single-sentence HTTP speech templates](./voice-templates.md). It is not a shipped Live provider, Settings editor, connection, microphone, Agent dispatcher, or package registry. None of the examples calls a server. Existing TTS and chat continue unchanged.

A template describes a finite JSON WebSocket envelope family, not a new program, process, plugin, or workflow. The same Rust compiler handles all example dialects; it contains no server/model-name branches. It does not establish that an arbitrary server implements the described protocol, is full-duplex, or follows a role instruction.

## What the author supplies

Copy an example in [examples/live-templates](../examples/live-templates), set a distinct `id` and `revision`, then map the documented server protocol using the [JSON Schema](../examples/live-templates/schema.json). The schema is an editor aid. Rust `live_template::CompiledTemplate::parse_json` on the original raw bytes is the authoritative parser. Parsing an already deserialized object loses duplicate keys. JSON Schema validity alone does not imply compiler acceptance.

- `schema_version: 1`, `driver: "ws-json-pcm@1"`: only this bounded envelope family.
- `path`: slash-prefixed relative route, no host, scheme, traversal, percent escape, query string or fragment. `query` contains fixed simple scalar values (for example `mode: "audio"`). It cannot choose known host credentials, model, role or voice. The origin, authentication, and trust policy belong to the host, **not** to a template.
- `media.input` and `media.output`: independently declare mono PCM `s16le` or `f32le` at 8–96 kHz. No sample-format inference, conversion, device handling or decoder is included.
- `startup`: `send-init`, `wait-greeting`, or `wait-queue` describes one finite initialization shape; the wait modes require an exact greeting selector. One init envelope, one ready selector with an opaque session-ID path, and an optional confirmation selector. The caller still needs to enforce ordering, one-time initialization, deadlines and negotiated formats/capabilities.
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

`CompiledTemplate::classify` operates on already parsed example JSON and yields structural observations. It does not decode inbound base64, prove stream identity or freshness, authorize a session transition, handle duplicate raw wire keys, or certify that a close receipt is valid. A future transport must enforce bounded raw parsing, strict codec/rate/frame/finite-value validation, identity/no-stale-event fencing, capability negotiation, handshake deadlines and stateful cancellation before actual audio reaches playback. No substring/event priority guessing or automatic protocol fallback.

The body literals and selectors are deliberately extensible. A data-only compiler cannot know that a new vendor's differently named field has a privileged effect, that a route is harmless, or that the target really interprets a field as role conditioning. **Passing validation is not trust or permission**: no generic outbound network route is enabled by this change. Before network activation, authorize the separately chosen origin, pin a reviewed protocol/profile revision and enforce its permitted operations/options (including storage, external search, paid actions, resumption and who sees voice/persona data). An arbitrary third-party server may ignore declared restrictions; do not send private speech or credentials to unreviewed endpoints. Do not use a blacklist as the security model.

`requested_tools: "none" | "structured-calls" | "delegate-to-host"` is advisory, default `none`, not a provider capability or grant. The compiler has no tool definitions, call/result dispatch, context mutation, host Agent bridge or side effects. Any future actual native delegation or structured calls must go through Kokoro's existing authorized host Agent boundary. Unsupported models remain explicitly chat-only. Any transcript-triggered delegation requires a separate trusted, consented host flow with acknowledgement/de-duplication; it is not implemented here. Role switching must revoke the prior session and take a fresh authoritative role snapshot.

## Validation for developers

From the repo root with the normal Rust/native development environment:

```sh
cargo test --manifest-path src-tauri/Cargo.toml live_template::tests
cargo clippy --manifest-path src-tauri/Cargo.toml --lib -- -D warnings
```

Fixtures and focused tests are pure offline examples. They exercise actual Rust compiler output and structural classification across the three dialects, typed nested field paths, base64 input chunk compilation, missing host values and missing/distinct-dialect identity, malformed/oversized templates, raw duplicate keys, conflicting selectors, semantic role and credential aliases, and invalid media. No calls, voices, provider negotiation, live media, model compute, UI, or Steam acceptance have been tested by this module.
