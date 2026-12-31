# Desktop voice-media admission (pre-Live gate)

This checkpoint does not add a provider, open a connection, request a
microphone for Live, expose a Live setting, or replace the offline
`voice-session-fake` controller. It makes the existing desktop capture and
playback paths visible to an app-owned admission registry before a future
trusted native Live host can attempt to acquire them.

- The registry reserves classic capture before a WebView requests permission
  or the native mic/wake worker constructs its input stream. A denied or
  abandoned permission request must release its exact lease. Stop invalidates
  the local caller before allowing stale permission completions to return
  tracks. The WebView must stop its tracks before acknowledging; native
  capture must drop its stream and stop its worker tasks. IPC window identity
  comes from Tauri, not from caller-supplied labels.
- The native desktop TTS emitter assigns a decimal-string media epoch to every
  Start, audio, browser speech delegate, error and End of each request.
  Request IDs alone do not identify a playback lifetime. The existing
  per-WebView audio player/browser-speech path fences older epochs, including
  when an async decode completes after replacement. The chat runtime also
  requires the exact stamp, so an older receipt cannot clear replacement
  playback status.
- Local player cancellation precedes release. Failed source stop/disconnect,
  browser cancellation, or missing receipts are NOT successful release
  evidence. A destroyed/reloaded WebView is likewise not a receipt. An
  uncertain cleanup blocks future Live admission in this process. Lost
  playback receipt bookkeeping is bounded and can be retired without disabling
  unrelated classic capture/playback; retiring it never clears uncertainty.
- Keep existing classic coexistence (e.g. microphone-based interruption
  during speech); this is not a new policy of mutually exclusive classic
  microphone and player. An eventual Live call must acquire **both** atomically
  only when all tracked classic activity is released and there is no uncertainty.
  The trusted host's close begins by invalidating the active stamp, holds
  both reservations through async close, and releases them only on an exact
  affirmative close receipt. A WebView or community template cannot acquire
  this native Live lease via IPC.
- The registry tracks **physical** capture/playout admission, not every already
  dispatched classic STT/network request. Existing web STT work may finish
  after tracks stop; keep Live input buffers, transport and callback epochs
  isolated from legacy STT state and never use an unscoped classic audio
  buffer or old transcription to drive a Live session. Fencing does not
  unsend earlier bytes. Legacy provider cancel commands still address
  classic request IDs, not Live media epochs.

The standalone Rust tests exercise simultaneous classic/Live admission,
stale/foreign receipts, retained closing reservations, cleanup uncertainty,
destroyed windows, and bounded lost-receipt recovery. Frontend tests exercise
the actual classic hooks, event handlers and AudioStreamManager with simulated
devices, pending promises, Play/Stop calls and IPC. No physical device,
WebRTC track, model endpoint, network transport, security trust of a third-party
template, or Steam release is validated by these tests. Before enabling any
provider, run the native desktop and generated IPC checks and actual
Windows/macOS microphone/playback/hangup acceptance, along with explicit
permission, policy, budget and stale-event checks for that transport.
