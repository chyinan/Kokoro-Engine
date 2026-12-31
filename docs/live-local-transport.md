# First executable Live transport seam (local development only)

The prior seven-layer stack admits offline fakes. This Rust module connects the
actual template compiler, protocol verifier, native ownership registry and
PCM splitter to **one real WebSocket** over a numeric loopback IP. It does not
register a provider, expose a Tauri command, ship a Settings route, or start
capture/playback. It has no automatic startup, reconnect, URL fallback or
cloud/provider access. The existing TTS/chat paths are unchanged. Raw
WebSocket SDK diagnostics are suppressed in Kokoro's existing logger (including
the std-log bridge); only sanitized errors should reach the UI.

## Host contract

1. The trusted host selects a concrete reviewed profile/revision, approved
   endpoint and consented role/voice/model snapshot. Templates only supply
   validated relative paths and fixed query fields; explicit host credentials
   do not come from template data. Inputs are already-authorized PCM only.
2. Use the existing native media registry: reserve the selected window before
   opening. A lease can claim one socket, atomically. Failed open/terminal
   transport/Drop moves it to *closing*, not *free*. Only the host can finish
   the lease after device cleanup. This development path acquires no devices.
3. `live_template::local_socket::LocalSession::open` uses one fixed handshake
   deadline, cancellation and a trusted protocol evidence verifier.
   `requested_tools != none`, non-S16 input, incompatible output, non-loopback
   endpoints, and invalid credential/deadline settings are denied before dial.
   No template may introduce remote redirects, DNS names, custom auth headers,
   encrypted endpoints, or new permission grants. Loopback plaintext is for
   explicitly selected local fixture/server use only; a real credential must
   never be forwarded from a cloud-origin connection.
4. `append` writes aligned PCM chunks up to 16 KiB; `receive` reads bounded
   JSON, passes the original media observation through the same compiler and
   ingress, and keeps at most one decoded packet in `PcmBridge`. A second read
   while that packet is pending returns `Backpressure` without reading it.
   `drain` accepts a trusted, single-use reservation callback, not a capacity
   snapshot or played receipt. Device graph reservations and native-to-WebView
   delivery are not connected in this checkpoint. The socket's read/frame
   limits and the splitter's scratch bound are distinct from that later
   playout window and from operating-system TCP buffers.
5. `LocalSession` is owned by one serial host task. There is no independent
   background ingress that can accumulate frames. Terminal errors and
   cancellation invalidate authority and drop the socket. Explicit close
   best-effort emits the template close request and WebSocket close frame;
   failure or success doesn't establish remote acknowledgement or physical
   device release. A provider-specific interruption/restart barrier is not
   available yet. Stop the whole connection rather than relabel an old stream.

## Verification and supported subset

The loopback tests use independent synthetic peers with two different
template-shaped protocols; no vendor service, credentials, real recording,
speaker, model, or paid endpoint is used. The Gemini-shaped fixture explicitly
requests no tools; the checked-in tools-declaring template is rejected. The
MiniCPM F32 example is similarly rejected until real conversion is implemented.
The fixture negotiation fields are explicit mock evidence, **not vendor
capability facts**. The tests reassemble the 9600-sample packet from 5520 and
4080 samples byte-for-byte, then exercise the queued follow-up packet. They
verify timeout/confirmation, auth/role forwarding to the approved fixture,
atomic duplicate claim, cancellation, stale lease, malformed and oversized
messages, and no raw error disclosure.

Run `cargo test --manifest-path src-tauri/Cargo.toml live_template::local_socket`
on a configured native platform. A standalone Linux harness can import the
actual Rust modules without Tauri's system dependencies; this is not a full
Tauri/Windows/macOS release gate.

## Next gates, not claims of support

- Build a cancellable host actor that simultaneously services capture, socket
  ingress, player credit and hangup; serialize grants. These methods are
  intentionally a minimal transport facade, not that full-duplex actor.
- Bind the actor to one authoritative native window/character/conversation
  selection and generation, including shutdown, role switch and logout.
  Add typed IPC and generated registry checks, authenticated origin
  registration, per-connection secret storage and explicit network/budget
  consent. Use WSS for remote origins with no credential forwarding on
  redirect; review actual installed SDK logging/sensitive diagnostics.
- Wire to the existing TS graph's single-use reservation before each native
  PCM drain. Preserve 6000-frame local window including startup lead, pending
  memory, generation/stream identity, old-owner cleanup and classic TTS
  behavior. Prove cancellation under real concurrent input, stalled graph,
  device loss, hot unplug, multiple windows and 100 consecutive interrupts.
- Pin actual protocol versions and capabilities. OpenAI turn-based
  /v1/realtime and /v1/live/sessions are not interchangeable; Gemini turn
  versus duplex contracts differ. Opaque remote WebRTC audio, F32, rate
  conversion and interruption semantics must have their own verified
  implementations. Do not promote an example or template to certified
  provider merely because it matches the synthetic handshake.
- No plugin/Agent/strict-moderation equivalence inferred. Role instruction
  support does not establish compliance. Tools and persistent memory stay
  disabled here; later host delegation uses the existing authorization/task
  boundary. Steam availability and real provider cost/quality require
  separate product approval and actual acceptance testing.
