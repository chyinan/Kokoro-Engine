//! Chat turns share an activation read lock. The fair writer queue also covers
//! pending activations; the stored flag only records an interrupted mutation.
use super::{
    try_acquire_database_operation_read_guard, AIOrchestrator, DatabaseOperationReadGuard,
};
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::{Mutex, OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock};

#[derive(Debug, Default)]
pub struct ActivationGate {
    interrupted: Arc<RwLock<bool>>,
}

pub struct ActivationLockGuard {
    interrupted: OwnedRwLockWriteGuard<bool>,
    degraded: Option<Arc<Mutex<Option<String>>>>,
    fail_closed: bool,
    completed: bool,
}

impl ActivationLockGuard {
    pub fn arm_mutation(&mut self) {
        self.fail_closed = true;
    }

    pub fn mark_completed(&mut self) {
        self.completed = true;
    }

    pub fn set_degraded_target(&mut self, degraded: Arc<Mutex<Option<String>>>) {
        self.degraded = Some(degraded);
    }
}

impl std::fmt::Debug for ActivationLockGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ActivationLockGuard")
            .field("interrupted", &*self.interrupted)
            .field("fail_closed", &self.fail_closed)
            .field("completed", &self.completed)
            .finish()
    }
}

impl Drop for ActivationLockGuard {
    fn drop(&mut self) {
        if self.completed {
            *self.interrupted = false;
        } else if self.fail_closed {
            // A settings-only writer or an early validation failure must not
            // reopen the gate after an incomplete activation. Recovery marks
            // its guard completed once the backend is consistent again.
            *self.interrupted = true;
            if let Some(degraded) = &self.degraded {
                if let Ok(mut lock) = degraded.try_lock() {
                    if lock.is_none() {
                        *lock = Some(
                            "Character activation was interrupted before completion. Please re-activate or select a character."
                                .to_string(),
                        );
                    }
                }
            }
            tracing::warn!(
                "ActivationLockGuard dropped without completion after mutation armed (in-flight cancellation); keeping activation gate closed and runtime degraded."
            );
        }
    }
}

pub struct ChatTurnGuard {
    _read_guard: OwnedRwLockReadGuard<bool>,
    _database_operation_guard: Option<DatabaseOperationReadGuard>,
}

impl std::fmt::Debug for ChatTurnGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChatTurnGuard").finish()
    }
}

#[derive(Debug, Clone)]
pub struct ActiveChatTurnContext {
    pub client_request_id: String,
    pub started_at: Instant,
}

pub struct ChatTurnExecutionGuard {
    guard: tokio::sync::OwnedMutexGuard<Option<ActiveChatTurnContext>>,
}

impl ChatTurnExecutionGuard {
    pub fn context(&self) -> Option<&ActiveChatTurnContext> {
        self.guard.as_ref()
    }
}

impl Drop for ChatTurnExecutionGuard {
    fn drop(&mut self) {
        *self.guard = None;
    }
}

impl std::fmt::Debug for ChatTurnExecutionGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChatTurnExecutionGuard")
            .field("active", &*self.guard)
            .finish()
    }
}

impl ActivationGate {
    pub async fn acquire_activation_lock(&self) -> ActivationLockGuard {
        ActivationLockGuard {
            interrupted: self.interrupted.clone().write_owned().await,
            degraded: None,
            fail_closed: false,
            completed: false,
        }
    }

    pub fn enter_chat_turn(&self) -> Result<ChatTurnGuard, String> {
        let read = self.interrupted.clone().try_read_owned();
        match read {
            Ok(guard) if !*guard => Ok(ChatTurnGuard {
                _read_guard: guard,
                _database_operation_guard: None,
            }),
            _ => Err(
                "Character activation is in progress. Please retry after activation completes."
                    .to_string(),
            ),
        }
    }

    pub fn is_activating(&self) -> bool {
        !self.interrupted.try_read().is_ok_and(|guard| !*guard)
    }
}

impl AIOrchestrator {
    pub async fn acquire_activation_lock(&self) -> ActivationLockGuard {
        let mut guard = self.activation_gate.acquire_activation_lock().await;
        guard.set_degraded_target(self.runtime_degraded.clone());
        guard
    }

    pub fn enter_chat_turn(&self) -> Result<ChatTurnGuard, String> {
        let database_operation_guard =
            try_acquire_database_operation_read_guard().map_err(str::to_string)?;
        let mut guard = self.activation_gate.enter_chat_turn()?;
        guard._database_operation_guard = Some(database_operation_guard);
        Ok(guard)
    }

    pub async fn try_acquire_chat_turn(
        &self,
        client_request_id: &str,
    ) -> Result<ChatTurnExecutionGuard, String> {
        // Wait only for a mic start already in progress. A running chat still
        // rejects concurrent turns immediately, as before.
        let _admission = self.chat_admission.lock().await;
        let mut guard = self
            .chat_turn_lock
            .clone()
            .try_lock_owned()
            .map_err(|_| "chat_turn_busy: A chat turn is already in progress".to_string())?;
        *guard = Some(ActiveChatTurnContext {
            client_request_id: client_request_id.to_string(),
            started_at: Instant::now(),
        });
        Ok(ChatTurnExecutionGuard { guard })
    }

    pub fn is_chat_busy(&self) -> bool {
        self.chat_turn_lock.try_lock().is_err()
    }

    /// Called from the microphone worker after device/VAD preparation.
    pub(crate) fn start_if_chat_idle(
        &self,
        start: impl FnOnce() -> Result<bool, String>,
    ) -> Result<bool, String> {
        let Ok(_admission) = self.chat_admission.try_lock() else {
            return Ok(false);
        };
        if self.is_chat_busy() {
            return Ok(false);
        }
        start()
    }

    pub fn is_activating(&self) -> bool {
        self.activation_gate.is_activating()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn activation_stays_visible_during_writer_handoff() {
        let gate = ActivationGate::default();
        let first = gate.acquire_activation_lock().await;
        let mut second = Box::pin(gate.acquire_activation_lock());
        assert!(futures::poll!(&mut second).is_pending());
        drop(first);
        assert!(gate.is_activating());
        let second = second.await;
        assert!(gate.is_activating());
        assert!(gate.enter_chat_turn().is_err());
        drop(second);
        assert!(!gate.is_activating());
    }

    #[tokio::test]
    async fn cancelling_one_of_two_waiting_writers_keeps_the_other_queued() {
        let gate = ActivationGate::default();
        let reader = gate.enter_chat_turn().unwrap();
        let mut first = Box::pin(gate.acquire_activation_lock());
        let mut second = Box::pin(gate.acquire_activation_lock());
        assert!(futures::poll!(&mut first).is_pending());
        assert!(futures::poll!(&mut second).is_pending());
        drop(first);
        assert!(gate.is_activating());
        assert!(gate.enter_chat_turn().is_err());
        drop(second);
        assert!(!gate.is_activating());
        drop(reader);
    }

    #[tokio::test]
    async fn an_unrelated_writer_does_not_clear_an_interrupted_activation() {
        let gate = ActivationGate::default();
        let mut activation = gate.acquire_activation_lock().await;
        activation.arm_mutation();
        drop(activation);
        drop(gate.acquire_activation_lock().await);
        assert!(gate.is_activating());
        assert!(gate.enter_chat_turn().is_err());
        let mut recovery = gate.acquire_activation_lock().await;
        recovery.mark_completed();
        drop(recovery);
        assert!(gate.enter_chat_turn().is_ok());
    }
}
