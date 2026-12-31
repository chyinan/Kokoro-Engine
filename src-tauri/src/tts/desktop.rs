use crate::chat::runtime::ChatRuntimeState;
use crate::ipc::wire::emit_to;
use crate::voice_media::VoiceMediaRegistry;
use std::sync::{Arc, OnceLock};
use tauri::{AppHandle, Manager};

use super::{TtsPlayback, TtsPlaybackEvent};

pub(crate) struct TauriTtsPlayback {
    app: AppHandle,
    window: OnceLock<&'static str>,
    media_lease: OnceLock<String>,
    runtime: Option<Arc<ChatRuntimeState>>,
}

impl TauriTtsPlayback {
    pub(crate) fn new(app: &AppHandle, runtime: Option<Arc<ChatRuntimeState>>) -> Self {
        Self {
            app: app.clone(),
            window: OnceLock::new(),
            media_lease: OnceLock::new(),
            runtime,
        }
    }
}

impl TtsPlayback for TauriTtsPlayback {
    fn emit(&self, event: TtsPlaybackEvent) -> Result<(), String> {
        // The service emits Start first, after resolving selection and request ownership.
        let window = playback_window(&self.window, || {
            self.app.get_webview_window("main").is_some()
        });
        let result = match event {
            TtsPlaybackEvent::Start(mut event) => {
                if self.app.get_webview_window(window).is_none() {
                    return Err("voice playback window is unavailable".into());
                }
                let media = self.app.state::<VoiceMediaRegistry>();
                let token = media.reserve_playback(window, &event.request_id)?;
                if self.media_lease.set(token.clone()).is_err() {
                    media.finish_playback(window, &event.request_id, &token, true);
                    return Err("playback already started".into());
                }
                event.media_lease = Some(token.clone());
                if let Some(runtime) = &self.runtime {
                    runtime.begin_playback(&event.request_id, window, Some(&token));
                }
                let request_id = event.request_id.clone();
                let result = emit_to(&self.app, window, event);
                if result.is_err() {
                    // An emission error is not a local player acknowledgment.
                    media.finish_playback(window, &request_id, &token, false);
                    if let Some(runtime) = &self.runtime {
                        runtime.finish_playback(&request_id, window, Some(&token), None);
                    }
                }
                result
            }
            TtsPlaybackEvent::Audio(mut event) => {
                event.media_lease = self.media_lease.get().cloned();
                emit_to(&self.app, window, event)
            }
            TtsPlaybackEvent::End(mut event) => {
                event.media_lease = self.media_lease.get().cloned();
                emit_to(&self.app, window, event)
            }
            TtsPlaybackEvent::Error(mut event) => {
                event.media_lease = self.media_lease.get().cloned();
                emit_to(&self.app, window, event)
            }
            TtsPlaybackEvent::BrowserDelegate(mut event) => {
                event.media_lease = self.media_lease.get().cloned();
                emit_to(&self.app, window, event)
            }
        };
        result.map_err(|error| error.to_string())
    }
}

fn playback_window(
    target: &OnceLock<&'static str>,
    main_is_open: impl FnOnce() -> bool,
) -> &'static str {
    target.get_or_init(|| if main_is_open() { "main" } else { "pet" })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn playback_chooses_its_window_at_start_and_retains_it() {
        let target = OnceLock::new();
        assert!(target.get().is_none());
        assert_eq!(playback_window(&target, || false), "pet");
        assert_eq!(
            playback_window(&target, || panic!("the request already owns its target")),
            "pet"
        );
        assert_eq!(playback_window(&OnceLock::new(), || true), "main");
    }
}
