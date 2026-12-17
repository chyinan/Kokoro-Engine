//! Turn and request aliases share one cancellation signal, even before admission.
use super::PendingToolApprovalState;
use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, watch};

pub(crate) const TURN_CANCELLED_BY_USER_MESSAGE: &str = "turn cancelled by user";
const TOMBSTONE_TTL: Duration = Duration::from_secs(60);
const MAX_TOMBSTONES: usize = 256;

struct TurnCancellationRecord {
    reason: Option<String>,
    cancel_tx: watch::Sender<bool>,
}

impl TurnCancellationRecord {
    fn cancel(&mut self, reason: Option<String>) {
        if self.reason.is_none() {
            self.reason = reason;
        }
        self.cancel_tx.send_replace(true);
    }
}

struct EarlyCancellation {
    reason: Option<String>,
    created: Instant,
    sequence: u64,
}

#[derive(Default)]
struct TurnCancellationInner {
    turns: HashMap<String, TurnCancellationRecord>,
    request_to_turn: HashMap<String, String>,
    tombstones: HashMap<String, EarlyCancellation>,
    tombstone_counter: u64,
}

impl TurnCancellationInner {
    fn resolve<'a>(&'a self, target: &'a str) -> Option<&'a str> {
        if self.turns.contains_key(target) {
            Some(target)
        } else {
            self.request_to_turn.get(target).map(String::as_str)
        }
    }

    fn signal(&self, target: &str) -> Option<&watch::Sender<bool>> {
        self.turns
            .get(self.resolve(target)?)
            .map(|entry| &entry.cancel_tx)
    }

    fn cancelled_early(&self, target: &str) -> bool {
        self.tombstones
            .get(target)
            .is_some_and(|entry| entry.created.elapsed() < TOMBSTONE_TTL)
    }

    fn prune_tombstones(&mut self) {
        let now = Instant::now();
        self.tombstones
            .retain(|_, entry| now.duration_since(entry.created) < TOMBSTONE_TTL);
        // At most one entry was added while holding the write lock.
        if self.tombstones.len() > MAX_TOMBSTONES {
            if let Some(oldest) = self
                .tombstones
                .iter()
                .min_by_key(|(_, entry)| (entry.created, entry.sequence))
                .map(|(id, _)| id.clone())
            {
                self.tombstones.remove(&oldest);
            }
        }
    }
}

pub struct TurnCancellationState {
    inner: RwLock<TurnCancellationInner>,
    finished_tx: broadcast::Sender<String>,
}

impl Default for TurnCancellationState {
    fn default() -> Self {
        Self::new()
    }
}

impl TurnCancellationState {
    pub fn new() -> Self {
        let (finished_tx, _) = broadcast::channel(64);
        Self {
            inner: RwLock::new(TurnCancellationInner::default()),
            finished_tx,
        }
    }

    pub async fn register_turn(&self, turn_id: &str) {
        self.register_turn_with_request(turn_id, None).await;
    }

    pub async fn register_turn_with_request(&self, turn_id: &str, client_request_id: Option<&str>) {
        let mut inner = self
            .inner
            .write()
            .unwrap_or_else(|error| error.into_inner());
        inner.prune_tombstones();

        // Consume both aliases even if both were stopped before registration.
        // Leaving either behind could cancel an unrelated retry.
        let by_turn = inner.tombstones.remove(turn_id);
        let by_request = client_request_id.and_then(|id| inner.tombstones.remove(id));
        let record =
            inner
                .turns
                .entry(turn_id.to_owned())
                .or_insert_with(|| TurnCancellationRecord {
                    reason: None,
                    cancel_tx: watch::channel(false).0,
                });
        if let Some(early) = by_turn.or(by_request) {
            record.cancel(
                early
                    .reason
                    .or_else(|| Some(TURN_CANCELLED_BY_USER_MESSAGE.to_owned())),
            );
        }
        if let Some(request_id) = client_request_id {
            inner
                .request_to_turn
                .insert(request_id.to_owned(), turn_id.to_owned());
        }
    }

    pub(super) async fn ensure_turn_not_cancelled(&self, turn_id: &str) -> Result<(), String> {
        if self.is_cancelled(turn_id).await {
            return Err(TURN_CANCELLED_BY_USER_MESSAGE.to_string());
        }
        Ok(())
    }

    pub(super) async fn cancel_turn(
        &self,
        target_id: &str,
        reason: Option<String>,
    ) -> Result<(), String> {
        let target_trimmed = target_id.trim();
        if target_trimmed.is_empty() {
            return Err("target_id cannot be empty".to_string());
        }
        let mut inner = self
            .inner
            .write()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(id) = inner.resolve(target_trimmed).map(str::to_owned) {
            if let Some(record) = inner.turns.get_mut(&id) {
                record.cancel(reason);
                return Ok(());
            }
        }

        inner.tombstone_counter = inner.tombstone_counter.wrapping_add(1);
        let sequence = inner.tombstone_counter;
        inner.tombstones.insert(
            target_trimmed.to_owned(),
            EarlyCancellation {
                reason,
                created: Instant::now(),
                sequence,
            },
        );
        inner.prune_tombstones();
        Ok(())
    }

    pub(super) async fn is_cancelled(&self, turn_id: &str) -> bool {
        let inner = self.inner.read().unwrap_or_else(|error| error.into_inner());
        inner
            .signal(turn_id)
            .map_or_else(|| inner.cancelled_early(turn_id), |signal| *signal.borrow())
    }

    pub(super) async fn has_turn(&self, turn_id: &str) -> bool {
        let inner = self.inner.read().unwrap_or_else(|error| error.into_inner());
        inner.resolve(turn_id).is_some() || inner.cancelled_early(turn_id)
    }

    pub async fn subscribe_cancellation(&self, turn_id: &str) -> Option<watch::Receiver<bool>> {
        let inner = self.inner.read().unwrap_or_else(|error| error.into_inner());
        inner.signal(turn_id).map(watch::Sender::subscribe)
    }

    pub async fn resolve_turn_id(&self, target_id: &str) -> Option<String> {
        let inner = self.inner.read().unwrap_or_else(|error| error.into_inner());
        inner.resolve(target_id).map(str::to_owned)
    }

    pub(super) fn clear_turn(&self, turn_id: &str) {
        {
            let mut inner = self
                .inner
                .write()
                .unwrap_or_else(|error| error.into_inner());
            inner.turns.remove(turn_id);
            inner.request_to_turn.retain(|_, v| v != turn_id);
            inner.tombstones.remove(turn_id);
        }
        let _ = self.finished_tx.send(turn_id.to_string());
    }

    async fn cancel_turn_and_wait(
        &self,
        target_id: &str,
        reason: Option<String>,
        timeout: Duration,
        approval_state: &PendingToolApprovalState,
    ) -> Result<(), String> {
        let mut rx = self.finished_tx.subscribe();
        self.cancel_turn(target_id, reason).await?;

        let resolved_turn_id = self.resolve_turn_id(target_id).await;

        // Publish cancellation before dropping approval senders. Otherwise a
        // worker can observe a closed approval channel as an unexpected error.
        if let Some(turn_id) = resolved_turn_id.as_deref() {
            approval_state.cancel_turn(turn_id).await;
        }
        approval_state.cancel_turn(target_id).await;

        let Some(resolved_turn_id) = resolved_turn_id else {
            return Ok(());
        };

        if !self.has_turn(&resolved_turn_id).await {
            return Ok(());
        }

        let start = Instant::now();
        while start.elapsed() < timeout {
            let remaining = timeout.saturating_sub(start.elapsed());
            match tokio::time::timeout(remaining, rx.recv()).await {
                Ok(Ok(finished_id)) if finished_id == resolved_turn_id => return Ok(()),
                Ok(Ok(_)) => continue,
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => {
                    if !self.has_turn(&resolved_turn_id).await {
                        return Ok(());
                    }
                }
                _ => break,
            }
        }
        Ok(())
    }
}

pub(super) struct TurnCancellationGuard {
    state: Arc<TurnCancellationState>,
    turn_id: String,
}

impl TurnCancellationGuard {
    pub(super) fn new(state: Arc<TurnCancellationState>, turn_id: String) -> Self {
        Self { state, turn_id }
    }
}

impl Drop for TurnCancellationGuard {
    fn drop(&mut self) {
        self.state.clear_turn(&self.turn_id);
    }
}

pub(crate) async fn cancel_chat_turn_inner(
    turn_id: String,
    reason: Option<String>,
    cancel_state: Arc<TurnCancellationState>,
    approval_state: &PendingToolApprovalState,
) -> Result<(), String> {
    cancel_state
        .cancel_turn_and_wait(
            &turn_id,
            reason,
            Duration::from_millis(1000),
            approval_state,
        )
        .await
}
