//! Process-wide admission for voice media. Classic activities keep their existing
//! handoff/overlap policy; a Live call must reserve both input and output atomically.
//! No Live provider or caller-facing Live admission command exists yet.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

const MAX_CLASSIC_CAPTURES: usize = 64;
const MAX_CLASSIC_PLAYBACKS: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq)]
enum CaptureOwner {
    Native(&'static str),
    WebView(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveMediaLease {
    window: String,
    epoch: u64,
}

#[derive(Debug, PartialEq, Eq)]
enum LivePhase {
    Active { transport_bound: bool },
    Closing,
}

#[derive(Default)]
struct MediaState {
    next: u64,
    captures: HashMap<u64, CaptureOwner>,
    // Request IDs are caller-controlled and may be reused. Media release uses
    // an independent native epoch in addition to the request and WebView.
    playback: HashMap<u64, (String, String)>,
    live: Option<(LiveMediaLease, LivePhase)>,
    uncertain: bool,
}

#[derive(Clone, Default)]
pub struct VoiceMediaRegistry(Arc<Mutex<MediaState>>);

impl MediaState {
    fn next_epoch(&mut self) -> Result<u64, String> {
        self.next = self
            .next
            .checked_add(1)
            .ok_or("voice media epoch exhausted")?;
        Ok(self.next)
    }

    fn admit_classic(&self) -> Result<(), String> {
        if self.live.is_some() {
            return Err("voice media is reserved by another session".into());
        }
        Ok(())
    }
}

impl VoiceMediaRegistry {
    fn reserve_capture(&self, owner: CaptureOwner) -> Result<u64, String> {
        let mut state = self.0.lock().map_err(|_| "voice media state unavailable")?;
        state.admit_classic()?;
        if state.captures.len() >= MAX_CLASSIC_CAPTURES {
            return Err("too many outstanding voice capture activities".into());
        }
        let id = state.next_epoch()?;
        state.captures.insert(id, owner);
        Ok(id)
    }

    fn finish_capture(&self, owner: &CaptureOwner, id: u64, clean: bool) -> bool {
        let Ok(mut state) = self.0.lock() else {
            return false;
        };
        if state.captures.get(&id) != Some(owner) {
            return false; // stale/foreign acknowledgments have no authority
        }
        state.captures.remove(&id);
        // A failed close cannot prove that media stopped. Do not admit a Live
        // call later on this process by merely timing out or recycling a token.
        state.uncertain |= !clean;
        true
    }

    pub(crate) fn reserve_web_capture(&self, window: &str) -> Result<String, String> {
        self.reserve_capture(CaptureOwner::WebView(window.into()))
            .map(|id| id.to_string())
    }

    pub(crate) fn finish_web_capture(&self, window: &str, token: &str, clean: bool) -> bool {
        let Ok(id) = token.parse::<u64>() else {
            return false;
        };
        if id.to_string() != token {
            return false;
        }
        self.finish_capture(&CaptureOwner::WebView(window.into()), id, clean)
    }

    pub(crate) fn reserve_native_capture(
        &self,
        worker: &'static str,
    ) -> Result<NativeCaptureLease, String> {
        let owner = CaptureOwner::Native(worker);
        let id = self.reserve_capture(owner.clone())?;
        Ok(NativeCaptureLease {
            registry: self.clone(),
            owner,
            id,
            finished: false,
        })
    }

    pub(crate) fn reserve_playback(&self, window: &str, request: &str) -> Result<String, String> {
        let mut state = self.0.lock().map_err(|_| "voice media state unavailable")?;
        state.admit_classic()?;
        let id = state.next_epoch()?;
        if state.playback.len() >= MAX_CLASSIC_PLAYBACKS {
            // An emission is not a receipt. Retire bounded orphan bookkeeping
            // without assuming silence or breaking unrelated classic controls.
            state.uncertain = true;
            if let Some(oldest) = state.playback.keys().min().copied() {
                state.playback.remove(&oldest);
            }
        }
        state.playback.insert(id, (window.into(), request.into()));
        Ok(id.to_string())
    }

    pub(crate) fn finish_playback(
        &self,
        window: &str,
        request: &str,
        token: &str,
        clean: bool,
    ) -> bool {
        let Ok(id) = token.parse::<u64>() else {
            return false;
        };
        if id.to_string() != token {
            return false;
        }
        let Ok(mut state) = self.0.lock() else {
            return false;
        };
        if !state
            .playback
            .get(&id)
            .is_some_and(|(owner, active)| owner == window && active == request)
        {
            return false;
        }
        state.playback.remove(&id);
        state.uncertain |= !clean;
        true
    }

    /// A destroyed or replaced WebView cannot acknowledge its local media. Keep
    /// the uncertainty latch (no future Live), but avoid accumulating abandoned
    /// classic records indefinitely. The native workers retain their own leases.
    pub(crate) fn forget_webview(&self, window: &str) {
        let Ok(mut state) = self.0.lock() else { return };
        let before = state.captures.len() + state.playback.len();
        state
            .captures
            .retain(|_, owner| !matches!(owner, CaptureOwner::WebView(label) if label == window));
        state.playback.retain(|_, (owner, _)| owner != window);
        if state.captures.len() + state.playback.len() != before {
            state.uncertain = true;
        }
        if let Some((lease, phase)) = state.live.as_mut() {
            if lease.window == window {
                *phase = LivePhase::Closing;
                state.uncertain = true;
            }
        }
    }

    /// The future native Live host (not a template/renderer IPC) may call this
    /// only after policy, selection and explicit user consent have been checked.
    pub fn reserve_live(&self, window: &str) -> Result<LiveMediaLease, String> {
        let mut state = self.0.lock().map_err(|_| "voice media state unavailable")?;
        if state.uncertain
            || state.live.is_some()
            || !state.captures.is_empty()
            || !state.playback.is_empty()
        {
            return Err("voice media is busy or its previous release is unconfirmed".into());
        }
        let lease = LiveMediaLease {
            window: window.into(),
            epoch: state.next_epoch()?,
        };
        state.live = Some((
            lease.clone(),
            LivePhase::Active {
                transport_bound: false,
            },
        ));
        Ok(lease)
    }

    pub fn live_is_current(&self, lease: &LiveMediaLease) -> bool {
        self.0.lock().is_ok_and(|state| {
            state.live.as_ref().is_some_and(|(current, phase)| {
                current == lease && matches!(phase, LivePhase::Active { .. })
            })
        })
    }

    /// Claim one physical socket for this lease, not just its reusable ID.
    /// Failure never fences a different or already-bound owner.
    pub(crate) fn claim_live_transport(&self, lease: &LiveMediaLease) -> bool {
        let Ok(mut state) = self.0.lock() else {
            return false;
        };
        let Some((current, LivePhase::Active { transport_bound })) = state.live.as_mut() else {
            return false;
        };
        if current != lease || *transport_bound {
            return false;
        }
        *transport_bound = true;
        true
    }

    /// Invalidate local media admission immediately; keep both reservations
    /// until the host confirms that all scoped resources have actually closed.
    pub fn begin_live_close(&self, lease: &LiveMediaLease) -> bool {
        let Ok(mut state) = self.0.lock() else {
            return false;
        };
        let Some((current, phase)) = state.live.as_mut() else {
            return false;
        };
        if current != lease {
            return false;
        }
        *phase = LivePhase::Closing;
        true
    }

    pub fn finish_live_close(&self, lease: &LiveMediaLease, clean: bool) -> bool {
        let Ok(mut state) = self.0.lock() else {
            return false;
        };
        if !state
            .live
            .as_ref()
            .is_some_and(|(current, phase)| current == lease && *phase == LivePhase::Closing)
        {
            return false;
        }
        if clean {
            state.live = None;
        } else {
            // A disconnected or timed-out provider/worker is not proof of
            // release. Retain ownership, including against classic starts.
            state.uncertain = true;
        }
        true
    }
}

/// Native worker owns this ticket for the entire device+frame-consumer lifetime.
/// Unexpected unwind/drop fails closed for future Live admission.
pub(crate) struct NativeCaptureLease {
    registry: VoiceMediaRegistry,
    owner: CaptureOwner,
    id: u64,
    finished: bool,
}
impl NativeCaptureLease {
    pub(crate) fn finish(mut self, clean: bool) {
        self.registry.finish_capture(&self.owner, self.id, clean);
        self.finished = true;
    }
}
impl Drop for NativeCaptureLease {
    fn drop(&mut self) {
        if !self.finished {
            self.registry.finish_capture(&self.owner, self.id, false);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    #[test]
    fn classic_activity_blocks_atomic_live_admission_across_windows() {
        let state = VoiceMediaRegistry::default();
        let web = state.reserve_web_capture("main").unwrap();
        let worker = state.reserve_native_capture("wake").unwrap();
        let playback = state.reserve_playback("pet", "speech").unwrap();
        assert!(state.reserve_live("pet").is_err());
        assert!(!state.finish_web_capture("pet", &web, true));
        assert!(!state.finish_playback("main", "speech", &playback, true));
        assert!(state.finish_web_capture("main", &web, true));
        worker.finish(true);
        assert!(state.reserve_live("main").is_err());
        assert!(state.finish_playback("pet", "speech", &playback, true));
        assert!(state.reserve_live("main").is_ok());
    }

    #[test]
    fn closing_invalidates_immediately_but_retains_exclusivity_until_ack() {
        let state = VoiceMediaRegistry::default();
        let live = state.reserve_live("main").unwrap();
        assert!(state.live_is_current(&live));
        assert!(state.reserve_web_capture("pet").is_err());
        assert!(state.reserve_native_capture("mic").is_err());
        assert!(state.reserve_playback("pet", "speech").is_err());
        assert!(!state.finish_live_close(&live, true));
        assert!(state.begin_live_close(&live));
        assert!(!state.live_is_current(&live));
        assert!(state.reserve_live("pet").is_err());
        assert!(state.reserve_web_capture("pet").is_err());
        assert!(state.finish_live_close(&live, true));
        let next = state.reserve_live("pet").unwrap();
        assert_ne!(live, next);
        assert!(!state.begin_live_close(&live));
        assert!(!state.finish_live_close(&live, false));
        assert!(state.live_is_current(&next));
    }

    #[test]
    fn unknown_cleanup_and_dropped_native_lease_fail_closed() {
        let state = VoiceMediaRegistry::default();
        let live = state.reserve_live("main").unwrap();
        assert!(state.begin_live_close(&live));
        assert!(state.finish_live_close(&live, false));
        assert!(state.reserve_live("pet").is_err());
        assert!(state.reserve_playback("pet", "speech").is_err());
        // A late matching affirmative receipt may release the held reservation,
        // but the uncertainty latch is intentionally not cleared by it.
        assert!(state.finish_live_close(&live, true));
        assert!(state.reserve_live("pet").is_err());
        let state = VoiceMediaRegistry::default();
        drop(state.reserve_native_capture("mic").unwrap());
        assert!(state.reserve_live("main").is_err());
        let state = VoiceMediaRegistry::default();
        let old = state.reserve_web_capture("pet").unwrap();
        assert!(state.finish_web_capture("pet", &old, false));
        assert!(state.reserve_live("main").is_err());
        // Classic capture recovery remains available as before.
        assert!(state.reserve_web_capture("main").is_ok());
    }

    #[test]
    fn destroyed_webview_is_not_a_successful_media_acknowledgment() {
        let state = VoiceMediaRegistry::default();
        let old = state.reserve_web_capture("pet").unwrap();
        let token = state.reserve_playback("pet", "speech").unwrap();
        let other = state.reserve_web_capture("main").unwrap();
        state.forget_webview("pet");
        assert!(!state.finish_web_capture("pet", &old, true));
        assert!(!state.finish_playback("pet", "speech", &token, true));
        assert!(state.finish_web_capture("main", &other, true));
        assert!(state.reserve_live("main").is_err());
        assert!(state.reserve_web_capture("pet").is_ok());
    }

    #[test]
    fn old_webview_callback_cannot_release_a_reused_window_label() {
        let state = VoiceMediaRegistry::default();
        let old = state.reserve_web_capture("pet").unwrap();
        assert!(state.finish_web_capture("pet", &old, true));
        let new = state.reserve_web_capture("pet").unwrap();
        assert_ne!(old, new);
        assert!(!state.finish_web_capture("pet", &old, false));
        assert!(state.reserve_live("main").is_err());
        assert!(state.finish_web_capture("pet", &new, true));
        assert!(state.reserve_live("main").is_ok());
    }

    #[test]
    fn reused_tts_request_id_cannot_authorize_stale_release() {
        let state = VoiceMediaRegistry::default();
        let old = state.reserve_playback("main", "same").unwrap();
        let replacement = state.reserve_playback("main", "same").unwrap();
        assert_ne!(old, replacement);
        assert!(state.finish_playback("main", "same", &old, true));
        assert!(!state.finish_playback("main", "same", &old, true));
        assert!(!state.finish_playback("pet", "same", &replacement, true));
        assert!(state.reserve_live("pet").is_err());
        assert!(state.finish_playback("main", "same", &replacement, true));
        assert!(state.reserve_live("pet").is_ok());
    }

    #[test]
    fn missing_playback_receipts_cannot_exhaust_classic_capture_or_admit_live() {
        let state = VoiceMediaRegistry::default();
        let mut requests = Vec::new();
        for n in 0..100 {
            let request = format!("preview-{n}");
            let token = state.reserve_playback("main", &request).unwrap();
            requests.push((request, token));
        }
        assert!(state.0.lock().unwrap().playback.len() <= MAX_CLASSIC_PLAYBACKS);
        let capture = state.reserve_web_capture("pet").unwrap();
        assert!(state.finish_web_capture("pet", &capture, true));
        for (request, token) in requests {
            state.finish_playback("main", &request, &token, true);
        }
        assert!(state.reserve_live("main").is_err());
        assert!(state.reserve_playback("pet", "next").is_ok());
    }

    #[test]
    fn two_concurrent_admissions_cannot_both_grant() {
        for _ in 0..100 {
            let state = VoiceMediaRegistry::default();
            let barrier = Barrier::new(2);
            std::thread::scope(|threads| {
                let background = threads.spawn(|| {
                    barrier.wait();
                    state.reserve_web_capture("pet").is_ok()
                });
                barrier.wait();
                let live = state.reserve_live("main").is_ok();
                assert_ne!(live, background.join().unwrap());
            });
        }
    }
}
