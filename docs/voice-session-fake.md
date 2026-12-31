# Experimental duplex voice session: offline contract

The fake-session tests are a development checkpoint, not a Live provider or a feature
that can be enabled in the app. Classic LLM → sentence TTS, with its existing
providers including speech-synthesis Realtime and local HTTP voice templates,
remains unchanged. Do not import this experimental controller into App,
PetWindow, Settings, provider registration, or IPC.

## Ownership and lifecycle

- A session belongs to one selected window, character, conversation and selection
  generation. Treat a later return to the same character/conversation as a new
  selection. A transport receives a lease stamp (session ID and monotonic epoch);
  a reused session ID is not authority to send data for a newer session.
  The selection/policy callback denies admission before transport opening, and
  is a check, not an event subscription. A caller must
  use `closeCurrent()` on selection/window change, even while opening, rather
  than wait for the next transport event.
- A single injected output lease serializes fake sessions using that output.
  Opening is separate from capture. Starting, muting and stopping input, stopping
  output, and closing the session are independent operations. Input is fake,
  explicitly supplied by the test, and never requests microphone permission.
  Mute and stop revoke the capture signal for cooperative senders and reject
  stale acknowledgments; they cannot unsend bytes already delivered. Pending
  accounting is retained across mute cycles until a send settles or times out.
  Each transport attempt has a fixed media kind and cannot reopen the same stamp.
- The PCM fixture sends signed 16-bit little-endian mono at 24 kHz with explicit
  output generation and frame sequence. The real `AudioStreamManager` schedules
  samples through its existing Web Audio graph in source order, even when resume
  is pending; the fake session does not create a second player. Old messages or
  asynchronous playback completions must not restart or clear a replacement
  output after cancellation.
- Opaque track tokens use a test-only sink attachment. They do not identify a
  locally decodable audio buffer, provide a trustworthy sample clock, or imply
  that a person heard anything. An opaque track without a final event can remain
  attached until explicit stop or close. Do not infer utterance boundaries from
  that track or turn track attachment into a transcript final event. A token
  is never implicitly attached again, and up to 64 distinct tokens may be
  observed in one fixture session.
- Stop locally before asking the transport to stop. The generation fence rejects
  late output from the stopped response. Close invalidates the session and
  prevents stale transport events from reviving it. Local stop or close does not
  establish that remote resources were released. Unknown external outcomes must
  not trigger a silent retry, reconnect or alternate provider.
- The synthetic media contract limits each PCM chunk to 16 KiB, each pending
  direction to 64 chunks and 1,000,000 bytes, and local open/media waits to
  15 seconds. These are fixture safety bounds, not a negotiated provider format or
  latency target. The existing player retains its scheduled-audio limits. A
  failed cleanup or media timeout (including a stale operation that has not
  settled) can quarantine the lease instead of starting another session.
  Fake stop/close/attach/result controls must be synchronous, return undefined,
  and invalidate only their own stamp; asynchronous returns are not cleanup
  acknowledgments. Fake delegation retains up to 16 IDs with 30-second waits
  and never submits a real chat or tool call.

## What the offline tests prove

Run the focused suites without a model, account, network or physical devices:

```sh
npm test -- src/core/services/voice-session.test.ts src/lib/voice-session-player.test.ts src/lib/audio-player.test.ts
```

The controller suite exercises fake transport and lifecycle transitions. The
player suite exercises the same production PCM scheduling and cancellation code
used by sentence TTS, with mocked Web Audio nodes and explicit event ordering.
The opaque track case is a fake sink ownership/attachment contract, **not**
WebRTC, a native MediaStream bridge, or a listening test. A scheduled buffer or
attached token is not evidence of audible playback.

## Next-stage gates

This checkpoint does not replace classic TTS's current output ownership.
`src/core/services.ts` creates one player per WebView, not a global desktop
singleton; an injected test lease does not prevent another WebView or a
classic TTS event from using its own player. Before exposure, a real integration
must enforce one authoritative window/session owner across classic speech,
Live playback, and microphone capture, including pending starts, role switches,
window destruction and late IPC events. It must preserve cancellation and audio
buffer limits and use the same playback/animation path, not an extra player.

No real capture, model, transport, remote tool execution, persisted Live history,
provider secrets or new settings are introduced here. A real adapter must prove
its own capability and format contract, input and output interruption semantics,
native device and WebView behavior, consent, credential security and bounded
resource use. Do not claim full duplex, barge-in, exact transcript timing or
audibility just because the fake tests pass.

Before any Live connection, fail closed under roles or distributions that
require pre-play content review. In particular, the Steam build's existing
content restrictions and review path must not be bypassed by streaming media
or a direct provider. No automatic cloud/classic fallback is allowed when an
explicit Live connection is unavailable. Keep real provider support and release
eligibility separate from this offline checkpoint.

### Fake host delegation: identity, not authority

A simulation must declare `delegation: "host-task"` at session admission and
be given a host and result sink. A structured `{ kind: "host-task", text }`
notice carries a proposed task, **not** an executable tool name or permission.
The host approves and simulates exactly the same frozen request, including its
id, session epoch and host-selected window/character/conversation/selection.
Keep the id-scoped ledger in the session: a matching retry cannot re-execute;
conflicting reuse terminates that simulation. Local host output is not a wire
response: the fixture returns only `completed`, `denied`, or `unavailable`.
These are simulated local receipts, not proof of a remote action.

An id-only notice is `unavailable`: do not invent task text from the latest
partial/final transcript or spoken output. Native tool calls are not host-task
notices. A backend without the declared capability remains chat-only. None of
these fixtures grant permission to send private prompts, history or tool output.

A future real host must bind to the admitted Rust `TurnIdentity` and
`PromptSnapshot`, not a mutable frontend role. Keep the speech-facing persona
separate from the host's tool instructions. Do not route a provider event to
`ChatPolicy::Desktop`: the classic desktop code derives no external-tool
allowlist. Any real adapter must carry its own allowlist into
`ToolExecutionScope`, preserve `evaluate_permission_decision`, pending tool
approvals and memory ownership, and prove scope validity before execution.
No IPC or production caller implements this last step here.
