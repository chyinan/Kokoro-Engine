//! Bounded recovery for a main WebView2 instance.
//!
//! A renderer exit leaves an error page, whereas a browser exit closes the
//! controller. Rate limiting must not silently leave either state on screen.
use std::time::{Duration, Instant};

const RETRY_WINDOW: Duration = Duration::from_secs(30);
const MAX_RELOADS: u8 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ProcessFailure {
    Gpu,
    Renderer,
    Browser,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RecoveryAction {
    RefreshGraphics,
    Reload,
    ReportAndExit,
    Ignore,
}

#[derive(Default)]
pub(super) struct RecoveryPolicy {
    burst_start: Option<Instant>,
    reloads: u8,
    terminal: bool,
}

impl RecoveryPolicy {
    pub(super) fn on_failure(&mut self, failure: ProcessFailure, now: Instant) -> RecoveryAction {
        if self.terminal {
            return RecoveryAction::Ignore;
        }
        match failure {
            ProcessFailure::Gpu => RecoveryAction::RefreshGraphics,
            ProcessFailure::Browser => self.reload_failed(),
            ProcessFailure::Renderer => {
                if self
                    .burst_start
                    .is_none_or(|start| now.duration_since(start) >= RETRY_WINDOW)
                {
                    self.burst_start = Some(now);
                    self.reloads = 0;
                }
                if self.reloads >= MAX_RELOADS {
                    return self.reload_failed();
                }
                self.reloads += 1;
                RecoveryAction::Reload
            }
        }
    }

    pub(super) fn reload_failed(&mut self) -> RecoveryAction {
        if self.terminal {
            return RecoveryAction::Ignore;
        }
        self.terminal = true;
        RecoveryAction::ReportAndExit
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn second_renderer_exit_within_cooldown_retries_and_third_reports() {
        let mut policy = RecoveryPolicy::default();
        let start = Instant::now();
        for seconds in [0, 10] {
            assert_eq!(
                policy.on_failure(
                    ProcessFailure::Renderer,
                    start + Duration::from_secs(seconds)
                ),
                RecoveryAction::Reload
            );
        }
        assert_eq!(
            policy.on_failure(ProcessFailure::Renderer, start + Duration::from_secs(15)),
            RecoveryAction::ReportAndExit
        );
        assert_eq!(
            policy.on_failure(ProcessFailure::Renderer, start + Duration::from_secs(90)),
            RecoveryAction::Ignore,
            "do not queue another recovery after the native restart message"
        );
    }

    #[test]
    fn renderer_after_quiet_window_gets_fresh_budget() {
        let mut policy = RecoveryPolicy::default();
        let start = Instant::now();
        for seconds in [0, 10, 30, 31] {
            assert_eq!(
                policy.on_failure(
                    ProcessFailure::Renderer,
                    start + Duration::from_secs(seconds)
                ),
                RecoveryAction::Reload
            );
        }
    }

    #[test]
    fn browser_exit_requires_one_native_restart_notice() {
        let mut policy = RecoveryPolicy::default();
        let now = Instant::now();
        assert_eq!(
            policy.on_failure(ProcessFailure::Browser, now),
            RecoveryAction::ReportAndExit
        );
        assert_eq!(
            policy.on_failure(ProcessFailure::Browser, now),
            RecoveryAction::Ignore
        );
    }

    #[test]
    fn actual_reload_error_requests_native_restart_once() {
        let mut policy = RecoveryPolicy::default();
        let now = Instant::now();
        assert_eq!(
            policy.on_failure(ProcessFailure::Renderer, now),
            RecoveryAction::Reload
        );
        assert_eq!(policy.reload_failed(), RecoveryAction::ReportAndExit);
        assert_eq!(policy.reload_failed(), RecoveryAction::Ignore);
    }

    #[test]
    fn gpu_recovery_does_not_consume_renderer_retry_budget() {
        let mut policy = RecoveryPolicy::default();
        let now = Instant::now();
        for _ in 0..10 {
            assert_eq!(
                policy.on_failure(ProcessFailure::Gpu, now),
                RecoveryAction::RefreshGraphics
            );
        }
        assert_eq!(
            policy.on_failure(ProcessFailure::Renderer, now),
            RecoveryAction::Reload
        );
        assert_eq!(
            policy.on_failure(ProcessFailure::Renderer, now),
            RecoveryAction::Reload
        );
    }
}
