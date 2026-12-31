//! Application-owned chat journal. A WebView is a subscriber, never the owner.
use super::events::{ChatEvent, ChatEvents};
use super::persistence::{PendingChatSave, PendingUserSave};
use crate::chat::application::{ChatPolicy, ChatRequest, StreamChatResponse};
use crate::error::KokoroError;
use crate::mods::script_queue::ModScriptQueue;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

const HISTORY_REVISION: &str = "SELECT revision FROM chat_history_revision WHERE id = 1";

#[derive(Clone, Debug, Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "chat-runtime-changed")]
pub struct ChatTurnSnapshot {
    pub revision: u64,
    // Later speech updates must not make the reply look newer than its history.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completion_revision: Option<u64>,
    pub client_request_id: String,
    pub turn_id: Option<String>,
    pub character_id: Option<String>,
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_generation: Option<u64>,
    pub user_message_id: Option<i64>,
    pub assistant_message_id: Option<i64>,
    pub message: String,
    pub images: Vec<String>,
    pub hidden: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reusing_saved_prompt: bool,
    #[specta(type = crate::chat::event_payloads::ChatTurnStatus)]
    pub status: String,
    pub text: String,
    pub translation: Option<String>,
    #[specta(type = Vec<crate::chat::event_payloads::ChatTurnToolEvent>)]
    pub tools: Vec<Value>,
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<&'static str>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub user_save_failed: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub persistence_retryable: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub preparation_timed_out: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speech_error: Option<String>,
}

type Outcome = Result<StreamChatResponse, KokoroError>;

fn is_busy_rejection(outcome: &Outcome) -> bool {
    matches!(outcome, Err(KokoroError::Chat(error)) if error.starts_with("chat_turn_busy"))
}

enum RetiredOutcome {
    Terminal(Box<Outcome>),
    /// Only the fingerprint survives eviction. The response and its media are
    /// reloaded from SQLite under the normal admission and ownership guards.
    SavedExternalReply,
}
struct Entry {
    fingerprint: String,
    desktop: bool,
    snapshot: ChatTurnSnapshot,
    outcome: watch::Sender<Option<Outcome>>,
    pending_save: Option<PendingChatSave>,
    pending_user_save: Option<PendingUserSave>,
    user_save_retry_in_flight: bool,
}

pub(crate) enum SaveRetry {
    Pending(Box<PendingChatSave>),
    User(Box<PendingUserSave>),
    InFlight(watch::Receiver<Option<Outcome>>),
    Saved(Box<StreamChatResponse>),
}
#[derive(Default)]
struct Journal {
    revision: u64,
    entries: HashMap<String, Entry>,
    retired: HashMap<String, (String, RetiredOutcome)>,
    abandoned_drafts: HashMap<String, HashSet<String>>,
}
struct PlaybackOwner {
    request: String,
    window: String,
    media_lease: Option<String>,
    started: std::time::Instant,
}
#[derive(Default)]
pub struct ChatRuntimeState(
    Mutex<Journal>,
    Mutex<Option<PlaybackOwner>>,
    tokio::sync::Mutex<()>,
);

impl ChatRuntimeState {
    #[cfg(test)]
    pub(crate) fn forget_completed_for_restart_test(&self) {
        let mut journal = self.0.lock().unwrap();
        assert!(journal
            .entries
            .values()
            .all(|entry| entry.outcome.borrow().is_some()));
        *journal = Journal::default();
    }

    /// The caller holds the exclusive database gate after a successful import.
    /// Keep request tombstones so duplicate delivery cannot execute old intent
    /// against a different database, and keep revisions monotonic for subscribers.
    pub(crate) fn invalidate_imported_history(&self) {
        let mut journal = self.0.lock().unwrap();
        let replaced = Err(KokoroError::Chat(
            "chat_history_replaced: backup imported; send a new request".into(),
        ));
        for (id, entry) in std::mem::take(&mut journal.entries) {
            entry.outcome.send_replace(Some(replaced.clone()));
            journal.retired.insert(
                id,
                (
                    entry.fingerprint,
                    RetiredOutcome::Terminal(Box::new(replaced.clone())),
                ),
            );
        }
        for (_, outcome) in journal.retired.values_mut() {
            *outcome = RetiredOutcome::Terminal(Box::new(replaced.clone()));
        }
        journal.revision += 1;
        drop(journal);
        *self.1.lock().unwrap() = None;
    }

    pub fn begin_playback(&self, request: &str, window: &str, media_lease: Option<&str>) {
        *self.1.lock().unwrap() = Some(PlaybackOwner {
            request: request.into(),
            window: window.into(),
            media_lease: media_lease.map(str::to_owned),
            started: std::time::Instant::now(),
        });
    }
    pub fn finish_playback(
        &self,
        request: &str,
        window: &str,
        media_lease: Option<&str>,
        error: Option<String>,
    ) -> Option<ChatTurnSnapshot> {
        {
            let mut playback = self.1.lock().unwrap();
            if !playback.as_ref().is_some_and(|owner| {
                owner.request == request
                    && owner.window == window
                    && owner.media_lease.as_deref() == media_lease
            }) {
                return None;
            }
            *playback = None;
        }
        let error = error?;
        let turn_id = request.strip_prefix("chat_")?;
        let mut journal = self.0.lock().unwrap();
        let client_id = journal.entries.iter().find_map(|(id, entry)| {
            (entry.snapshot.turn_id.as_deref() == Some(turn_id)).then(|| id.clone())
        })?;
        Self::update_speech_error(&mut journal, &client_id, error)
    }
    pub fn is_playing(&self, window_is_open: impl FnOnce(&str) -> bool) -> bool {
        self.1.lock().unwrap().as_ref().is_some_and(|owner| {
            owner.started.elapsed() < std::time::Duration::from_secs(600)
                && window_is_open(&owner.window)
        })
    }
    /// Duplicate delivery shares the original outcome, including rejection. No queue.
    #[cfg(test)]
    pub fn begin(
        &self,
        request: &ChatRequest,
    ) -> Result<(bool, watch::Receiver<Option<Outcome>>), String> {
        self.begin_with_policy(request, ChatPolicy::Desktop)
            .map(|(created, outcome, _)| (created, outcome))
    }

    pub(crate) fn desktop_replay(
        &self,
        request: &ChatRequest,
    ) -> Result<Option<watch::Receiver<Option<Outcome>>>, String> {
        let Some(id) = request.client_request_id.as_deref() else {
            return Ok(None);
        };
        let journal = self.0.lock().unwrap();
        let fingerprint = request.fingerprint(ChatPolicy::Desktop)?;
        if let Some((original, outcome)) = journal.retired.get(id) {
            if original != &fingerprint {
                return Err(
                    "chat_request_conflict: client_request_id was reused with different input"
                        .into(),
                );
            }
            return match outcome {
                RetiredOutcome::Terminal(outcome) => {
                    Ok(Some(watch::channel(Some(outcome.as_ref().clone())).1))
                }
                RetiredOutcome::SavedExternalReply => Err(
                    "chat_request_conflict: retired request belongs to an external channel".into(),
                ),
            };
        }
        if let Some(entry) = journal.entries.get(id) {
            if entry.fingerprint != fingerprint {
                return Err(
                    "chat_request_conflict: client_request_id was reused with different input"
                        .into(),
                );
            }
            return Ok(Some(entry.outcome.subscribe()));
        }
        Ok(None)
    }

    pub(crate) fn begin_with_policy(
        &self,
        request: &ChatRequest,
        policy: ChatPolicy,
    ) -> Result<(bool, watch::Receiver<Option<Outcome>>, bool), String> {
        let id = request
            .client_request_id
            .as_deref()
            .ok_or("missing client_request_id")?;
        let fingerprint = request.fingerprint(policy)?;
        // A webhook redelivery can hit the execution guard before this journal
        // has loaded its original result from SQLite or the reply cache.
        let retry_busy = matches!(
            policy,
            ChatPolicy::External {
                source: "webhook",
                ..
            }
        );
        let mut journal = self.0.lock().unwrap();
        if request.character_id.as_ref().is_some_and(|character| {
            journal
                .abandoned_drafts
                .get(character)
                .is_some_and(|ids| ids.contains(id))
        }) {
            return Err("chat_draft_abandoned: the draft was restored before admission".into());
        }
        let mut replay_only = false;
        if let Some((original, result)) = journal.retired.get(id) {
            if original != &fingerprint {
                return Err(
                    "chat_request_conflict: client_request_id was reused with different input"
                        .into(),
                );
            }
            match result {
                RetiredOutcome::Terminal(result) if retry_busy && is_busy_rejection(result) => {}
                RetiredOutcome::Terminal(result) => {
                    let (_, receiver) = watch::channel(Some(result.as_ref().clone()));
                    return Ok((false, receiver, false));
                }
                RetiredOutcome::SavedExternalReply => replay_only = true,
            }
        }
        if let Some(entry) = journal.entries.get(id) {
            if entry.fingerprint != fingerprint {
                return Err(
                    "chat_request_conflict: client_request_id was reused with different input"
                        .into(),
                );
            }
            let retryable = !entry.desktop
                && entry.outcome.borrow().as_ref().is_some_and(|outcome| {
                    (replay_only && outcome.is_err())
                        || matches!(outcome, Err(KokoroError::ChatPersistence(_)))
                        || (outcome.is_err()
                            && entry.snapshot.user_message_id.is_none()
                            && (retry_busy
                                || !entry
                                    .snapshot
                                    .error
                                    .as_deref()
                                    .unwrap_or_default()
                                    .contains("chat_turn_busy")))
                });
            if !retryable {
                return Ok((false, entry.outcome.subscribe(), replay_only));
            }
            journal.entries.remove(id);
        }
        // Retain recent terminal requests for reconnect and idempotent retries. Active
        // entries are never evicted. Older history remains in SQLite.
        if journal.entries.len() >= 256 {
            let oldest = journal
                .entries
                .iter()
                .filter(|(_, e)| e.outcome.borrow().is_some())
                .min_by_key(|(_, e)| e.snapshot.completion_revision)
                .map(|(id, _)| id.clone());
            if let Some(id) = oldest {
                if let Some(entry) = journal.entries.remove(&id) {
                    let mut outcome = entry.outcome.borrow().clone().expect("terminal entry");
                    if let Ok(response) = &mut outcome {
                        response.speech_snapshot = None;
                        if entry.desktop {
                            // Desktop replays return the original IPC response,
                            // not another translation/media delivery. These
                            // fields are skipped by serialization and have
                            // already been delivered via the runtime events.
                            // Keep the wire fields (including save-retry text)
                            // and the fingerprint for process-wide idempotency.
                            response.translation = None;
                            response.images = Vec::new();
                            response.output_warnings = Vec::new();
                            response.external_media = Default::default();
                        }
                    }
                    // A recoverable external save/preparation failure must still
                    // reach SQLite after journal eviction. Started generations
                    // remain protected by the persisted user identity.
                    let saved_external_reply = matches!(
                        journal.retired.get(&id),
                        Some((_, RetiredOutcome::SavedExternalReply))
                    );
                    if saved_external_reply
                        || is_busy_rejection(&outcome)
                        || entry.desktop
                        || outcome.is_ok()
                        || (entry.snapshot.user_message_id.is_some()
                            && !matches!(outcome, Err(KokoroError::ChatPersistence(_))))
                    {
                        // Keep the fingerprint of busy rejections across eviction.
                        // A committed reply remains reloadable from SQLite.
                        let retired = if saved_external_reply
                            || (!entry.desktop
                                && outcome
                                    .as_ref()
                                    .is_ok_and(|reply| reply.assistant_message_id.is_some()))
                        {
                            RetiredOutcome::SavedExternalReply
                        } else {
                            RetiredOutcome::Terminal(Box::new(outcome))
                        };
                        journal.retired.insert(id, (entry.fingerprint, retired));
                    }
                }
            }
        }
        journal.revision += 1;
        let revision = journal.revision;
        let (outcome, rx) = watch::channel(None);
        journal.entries.insert(
            id.into(),
            Entry {
                fingerprint,
                desktop: policy.is_desktop(),
                snapshot: ChatTurnSnapshot {
                    revision,
                    completion_revision: None,
                    client_request_id: id.into(),
                    turn_id: None,
                    character_id: request.character_id.clone(),
                    conversation_id: request.conversation_id.clone(),
                    conversation_generation: request.conversation_generation,
                    user_message_id: None,
                    assistant_message_id: None,
                    message: request.message.clone(),
                    images: if policy.is_desktop() {
                        request.images.clone().unwrap_or_default()
                    } else {
                        Vec::new()
                    },
                    hidden: request.hidden,
                    reusing_saved_prompt: request.retry_failure.is_some()
                        || request.regenerate_reply.is_some(),
                    status: "pending".into(),
                    text: String::new(),
                    translation: None,
                    tools: vec![],
                    error: None,
                    error_code: None,
                    user_save_failed: false,
                    persistence_retryable: false,
                    preparation_timed_out: false,
                    speech_error: None,
                },
                outcome,
                pending_save: None,
                pending_user_save: None,
                user_save_retry_in_flight: false,
            },
        );
        Ok((true, rx, replay_only))
    }

    #[cfg(test)]
    pub fn snapshots(&self) -> Vec<ChatTurnSnapshot> {
        self.journal_snapshot().1
    }

    pub fn desktop_snapshots(
        &self,
        current_conversation_id: Option<&str>,
    ) -> (u64, Vec<ChatTurnSnapshot>) {
        self.snapshot_filter(|entry| {
            entry.desktop
                || (current_conversation_id.is_some()
                    && entry.snapshot.conversation_id.as_deref() == current_conversation_id)
        })
    }

    /// Legacy replies may have their origin in the live journal only. An
    /// outer None means unknown; Some(None) is a known non-user reply.
    pub(crate) fn reply_prompt(
        &self,
        character: &str,
        conversation: &str,
        assistant: i64,
        turn: Option<&str>,
    ) -> Option<Option<i64>> {
        let journal = self.0.lock().unwrap();
        journal.entries.values().find_map(|entry| {
            let snapshot = &entry.snapshot;
            if snapshot.character_id.as_deref() == Some(character)
                && snapshot.conversation_id.as_deref() == Some(conversation)
                && snapshot.assistant_message_id == Some(assistant)
                && turn.is_none_or(|id| snapshot.turn_id.as_deref() == Some(id))
            {
                Some(if snapshot.hidden { None } else { snapshot.user_message_id })
            } else {
                None
            }
        })
    }

    pub(crate) fn saved_prompt_attachment_count(
        &self,
        character: &str,
        conversation: &str,
        prompt: i64,
        request: &str,
    ) -> Option<usize> {
        let journal = self.0.lock().unwrap();
        let snapshot = &journal.entries.get(request)?.snapshot;
        (!snapshot.hidden
            && snapshot.character_id.as_deref() == Some(character)
            && snapshot.conversation_id.as_deref() == Some(conversation)
            && snapshot.user_message_id == Some(prompt))
        .then_some(snapshot.images.len())
    }

    pub(crate) fn failed_turn_prompt(
        &self,
        character: &str,
        conversation: &str,
        turn: &str,
    ) -> Option<i64> {
        let journal = self.0.lock().unwrap();
        journal.entries.values().find_map(|entry| {
            let snapshot = &entry.snapshot;
            if snapshot.status == "error"
                && !snapshot.hidden
                && snapshot.turn_id.as_deref() == Some(turn)
                && snapshot.character_id.as_deref() == Some(character)
                && snapshot.conversation_id.as_deref() == Some(conversation)
            {
                snapshot.user_message_id
            } else {
                None
            }
        })
    }

    pub(crate) fn cancelled_response(&self, id: &str) -> Option<StreamChatResponse> {
        let journal = self.0.lock().unwrap();
        let snapshot = &journal.entries.get(id)?.snapshot;
        Some(StreamChatResponse {
            text: String::new(),
            conversation_id: snapshot.conversation_id.clone().unwrap_or_default(),
            user_message_id: snapshot.user_message_id,
            assistant_message_id: None,
            client_request_id: Some(id.into()),
            status: Some("cancelled".into()),
            ..Default::default()
        })
    }

    /// Recovering a draft may race its IPC delivery. If recovery reaches the journal
    /// first, close admission for that ID before the composer can send a new request.
    pub fn recover_draft_admission(&self, character_id: &str, request_id: &str) -> bool {
        let mut journal = self.0.lock().unwrap();
        if let Some(entry) = journal.entries.get(request_id) {
            return entry.snapshot.character_id.as_deref() == Some(character_id)
                && entry.outcome.borrow().is_none();
        }
        if !journal.retired.contains_key(request_id) {
            journal
                .abandoned_drafts
                .entry(character_id.into())
                .or_default()
                .insert(request_id.into());
        }
        false
    }

    fn revision(&self) -> u64 {
        self.0.lock().unwrap().revision
    }

    pub fn turn_scope(&self, id: &str) -> Option<ChatTurnSnapshot> {
        let journal = self.0.lock().unwrap();
        journal
            .entries
            .get(id)
            .or_else(|| {
                journal
                    .entries
                    .values()
                    .find(|entry| entry.snapshot.turn_id.as_deref() == Some(id))
            })
            .map(|entry| entry.snapshot.clone())
    }

    pub fn turn_text(&self, id: &str) -> Option<String> {
        self.0
            .lock()
            .unwrap()
            .entries
            .get(id)
            .map(|entry| entry.snapshot.text.clone())
    }

    #[cfg(test)]
    pub fn journal_snapshot(&self) -> (u64, Vec<ChatTurnSnapshot>) {
        self.snapshot_filter(|_| true)
    }

    fn snapshot_filter(&self, include: impl Fn(&Entry) -> bool) -> (u64, Vec<ChatTurnSnapshot>) {
        let journal = self.0.lock().unwrap();
        let mut snapshots: Vec<_> = journal
            .entries
            .values()
            .filter(|entry| include(entry))
            .map(|e| e.snapshot.clone())
            .collect();
        snapshots.sort_by_key(|s| s.completion_revision.unwrap_or(s.revision));
        (journal.revision, snapshots)
    }

    pub fn outcome(&self, target: &str) -> Option<watch::Receiver<Option<Outcome>>> {
        let journal = self.0.lock().unwrap();
        journal
            .entries
            .values()
            .find(|entry| {
                entry.snapshot.client_request_id == target
                    || entry.snapshot.turn_id.as_deref() == Some(target)
            })
            .map(|entry| entry.outcome.subscribe())
    }

    pub fn event(&self, name: &str, payload: &Value) -> Option<ChatTurnSnapshot> {
        let mut journal = self.0.lock().unwrap();
        let request_id = payload
            .get("client_request_id")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| {
                let turn = payload.get("turn_id").and_then(Value::as_str)?;
                journal
                    .entries
                    .iter()
                    .find(|(_, e)| e.snapshot.turn_id.as_deref() == Some(turn))
                    .map(|(id, _)| id.clone())
            })?;
        if journal.entries.get(&request_id)?.outcome.borrow().is_some() {
            return None;
        }
        journal.revision += 1;
        let revision = journal.revision;
        let snapshot = &mut journal.entries.get_mut(&request_id)?.snapshot;
        snapshot.revision = revision;
        if let Some(id) = payload.get("turn_id").and_then(Value::as_str) {
            snapshot.turn_id = Some(id.into());
        }
        if let Some(id) = payload.get("conversation_id").and_then(Value::as_str) {
            snapshot.conversation_id = Some(id.into());
        }
        if let Some(generation) = payload
            .get("conversation_generation")
            .and_then(Value::as_u64)
        {
            snapshot.conversation_generation = Some(generation);
        }
        if let Some(id) = payload.get("user_message_id").and_then(Value::as_i64) {
            snapshot.user_message_id = Some(id);
        }
        if name == "chat-turn-bound" {
            if let Some(message) = payload.get("message").and_then(Value::as_str) {
                snapshot.message = message.to_owned();
            }
        }
        if let Some(id) = payload.get("assistant_message_id").and_then(Value::as_i64) {
            snapshot.assistant_message_id = Some(id);
        }
        if let Some(id) = payload.get("character_id").and_then(Value::as_str) {
            snapshot.character_id = Some(id.into());
        }
        match name {
            "chat-turn-acknowledged" => snapshot.status = "accepted".into(),
            "chat-turn-start" => snapshot.status = "streaming".into(),
            "chat-turn-delta" => snapshot.text.push_str(
                payload
                    .get("delta")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            ),
            "chat-turn-text-complete" => {
                snapshot.text = payload
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .into();
                snapshot.translation = payload
                    .get("translation")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
            }
            "chat-turn-translation" => {
                snapshot.translation = payload
                    .get("translation")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            }
            "chat-turn-tool" => snapshot.tools.push(payload.clone()),
            "chat-turn-finish"
                if payload.get("stage").and_then(Value::as_str) == Some("preparation_timeout") =>
            {
                snapshot.preparation_timed_out = true;
            }
            // Finish is only a notification: the executing task commits its terminal
            // outcome after persistence and cleanup, even if delivery fails.
            _ => {}
        }
        Some(snapshot.clone())
    }

    pub(crate) fn prepare_user_save_retry(&self, id: &str, pending: Option<PendingUserSave>) {
        if let Some(entry) = self.0.lock().unwrap().entries.get_mut(id) {
            entry.snapshot.user_save_failed = true;
            entry.pending_user_save = pending;
        }
    }

    pub(crate) fn start_user_save_retry(&self, id: &str) -> Option<ChatTurnSnapshot> {
        let mut journal = self.0.lock().unwrap();
        journal.entries.get(id)?.pending_user_save.as_ref()?;
        journal.revision += 1;
        let revision = journal.revision;
        let entry = journal.entries.get_mut(id)?;
        entry.pending_user_save = None;
        entry.user_save_retry_in_flight = true;
        entry.snapshot.revision = revision;
        entry.snapshot.completion_revision = None;
        entry.snapshot.status = "pending".into();
        entry.snapshot.error = None;
        entry.snapshot.error_code = None;
        entry.snapshot.user_save_failed = false;
        entry.outcome.send_replace(None);
        Some(entry.snapshot.clone())
    }

    pub(crate) fn prepare_save_retry(&self, id: &str, pending: PendingChatSave) {
        const MAX_PENDING_BYTES: usize = 16 * 1024 * 1024;
        let mut journal = self.0.lock().unwrap();
        if let Some(entry) = journal.entries.get_mut(id) {
            entry.pending_save = (pending.byte_len() <= MAX_PENDING_BYTES).then_some(pending);
        }
        while journal
            .entries
            .values()
            .filter_map(|entry| entry.pending_save.as_ref())
            .map(PendingChatSave::byte_len)
            .sum::<usize>()
            > MAX_PENDING_BYTES
        {
            let oldest = journal
                .entries
                .iter()
                .filter(|(_, entry)| entry.pending_save.is_some())
                .min_by_key(|(_, entry)| entry.snapshot.revision)
                .map(|(id, _)| id.clone());
            let Some(oldest) = oldest else {
                break;
            };
            journal.revision += 1;
            let revision = journal.revision;
            let entry = journal.entries.get_mut(&oldest).unwrap();
            entry.pending_save = None;
            entry.snapshot.persistence_retryable = false;
            entry.snapshot.revision = revision;
        }
    }

    pub(crate) async fn lock_save_retry(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.2.lock().await
    }

    pub(crate) fn save_retry(&self, id: &str) -> Result<SaveRetry, KokoroError> {
        let journal = self.0.lock().unwrap();
        let unavailable =
            || KokoroError::Validation("No failed chat save is available to retry".into());
        let entry = journal.entries.get(id).ok_or_else(unavailable)?;
        if !entry.desktop {
            return Err(unavailable());
        }
        let outcome = entry.outcome.borrow();
        match outcome.as_ref() {
            Some(Err(KokoroError::ChatPersistence(_))) => {
                if let Some(pending) = &entry.pending_save {
                    Ok(SaveRetry::Pending(Box::new(pending.clone())))
                } else if let Some(pending) = &entry.pending_user_save {
                    Ok(SaveRetry::User(Box::new(pending.clone())))
                } else {
                    Err(unavailable())
                }
            }
            None if entry.user_save_retry_in_flight => {
                Ok(SaveRetry::InFlight(entry.outcome.subscribe()))
            }
            Some(Ok(response)) if response.status.as_deref() == Some("completed") => {
                Ok(SaveRetry::Saved(Box::new(response.clone())))
            }
            _ => Err(unavailable()),
        }
    }

    pub(crate) fn retire_save_retry(&self, id: &str, reason: String) -> Option<ChatTurnSnapshot> {
        let mut journal = self.0.lock().unwrap();
        if !journal.entries.get(id)?.snapshot.persistence_retryable {
            return None;
        }
        journal.revision += 1;
        let revision = journal.revision;
        let entry = journal.entries.get_mut(id)?;
        entry.pending_save = None;
        entry.snapshot.persistence_retryable = false;
        entry.snapshot.error = Some(reason);
        entry.snapshot.revision = revision;
        Some(entry.snapshot.clone())
    }

    pub(crate) fn complete_save_retry(
        &self,
        id: &str,
        response: StreamChatResponse,
        created_generation: Option<u64>,
    ) -> Option<ChatTurnSnapshot> {
        let mut journal = self.0.lock().unwrap();
        let entry = journal.entries.get(id)?;
        if !entry.snapshot.persistence_retryable {
            return None;
        }
        journal.revision += 1;
        let revision = journal.revision;
        let entry = journal.entries.get_mut(id)?;
        entry.pending_save = None;
        entry.snapshot.revision = revision;
        entry.snapshot.completion_revision = Some(revision);
        entry.snapshot.status = "completed".into();
        entry.snapshot.conversation_id = Some(response.conversation_id.clone());
        if let Some(generation) = created_generation {
            entry.snapshot.conversation_generation = Some(generation);
        }
        entry.snapshot.assistant_message_id = response.assistant_message_id;
        entry.snapshot.error = None;
        entry.snapshot.error_code = None;
        entry.snapshot.persistence_retryable = false;
        entry.outcome.send_replace(Some(Ok(response)));
        Some(entry.snapshot.clone())
    }

    pub fn complete(&self, id: &str, result: Outcome) -> Option<ChatTurnSnapshot> {
        let mut journal = self.0.lock().unwrap();
        if journal.entries.get(id)?.outcome.borrow().is_some() {
            return None;
        }
        journal.revision += 1;
        let revision = journal.revision;
        let entry = journal.entries.get_mut(id)?;
        entry.snapshot.revision = revision;
        entry.snapshot.completion_revision = Some(revision);
        entry.user_save_retry_in_flight = false;
        match &result {
            Ok(response) => {
                entry.snapshot.status = response
                    .status
                    .clone()
                    .unwrap_or_else(|| "completed".into());
                entry.snapshot.conversation_id = (!response.conversation_id.is_empty())
                    .then(|| response.conversation_id.clone());
                entry.snapshot.user_message_id = response.user_message_id;
                entry.snapshot.assistant_message_id = response.assistant_message_id;
            }
            Err(error) => {
                entry.snapshot.status = match error {
                    KokoroError::Chat(message) if message.contains("turn cancelled by user") => {
                        "cancelled"
                    }
                    KokoroError::Chat(message) if message.contains("chat_turn_busy") => "rejected",
                    _ => "error",
                }
                .into();
                if matches!(error, KokoroError::ChatPersistence(_)) {
                    entry.snapshot.error_code = Some(KokoroError::CHAT_PERSISTENCE_CODE);
                    entry.snapshot.persistence_retryable = entry.pending_save.is_some();
                }
                if matches!(error, KokoroError::ContentBlocked(_)) {
                    entry.snapshot.error_code = Some(KokoroError::CONTENT_BLOCKED_CODE);
                    entry.snapshot.persistence_retryable = false;
                    entry.snapshot.text.clear();
                    entry.snapshot.translation = None;
                    entry.pending_save = None;
                }
                entry.snapshot.error = Some(match error {
                    KokoroError::ChatPersistence(message) => message.clone(),
                    _ => error.to_string(),
                });
            }
        }
        entry.outcome.send_replace(Some(result));
        Some(entry.snapshot.clone())
    }

    fn record_speech_error(&self, id: &str, error: String) -> Option<ChatTurnSnapshot> {
        let mut journal = self.0.lock().unwrap();
        Self::update_speech_error(&mut journal, id, error)
    }

    fn update_speech_error(
        journal: &mut Journal,
        id: &str,
        error: String,
    ) -> Option<ChatTurnSnapshot> {
        if journal.entries.get(id)?.snapshot.speech_error.is_some() {
            return None;
        }
        journal.revision += 1;
        let revision = journal.revision;
        let snapshot = &mut journal.entries.get_mut(id)?.snapshot;
        snapshot.revision = revision;
        snapshot.speech_error = Some(error);
        Some(snapshot.clone())
    }
}

/// Mod completions carry the authoritative text even if streaming fragments
/// were shed. Only the Mod payload is enriched; WebView events stay unchanged.
pub(crate) fn relay_chat_event(
    runtime: Option<&ChatRuntimeState>,
    queue: Option<&ModScriptQueue>,
    name: &str,
    mut payload: Value,
) -> Option<ChatTurnSnapshot> {
    let snapshot = runtime.and_then(|runtime| runtime.event(name, &payload));
    if let Some(queue) = queue {
        if name == "chat-turn-finish"
            && payload.get("status").and_then(Value::as_str) == Some("completed")
        {
            if let Some(snapshot) = &snapshot {
                payload["text"] = Value::String(snapshot.text.clone());
            }
        }
        queue.enqueue_chat_event(name, payload);
    }
    snapshot
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
pub struct ChatViewVersion {
    pub revision: u64,
    pub history_revision: i64,
    pub generation: u64,
    pub busy: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, specta::Type)]
pub struct ConversationMessage {
    pub id: i64,
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub metadata: Option<String>,
    pub created_at: String,
}

#[derive(Serialize, specta::Type)]
pub struct ChatViewSnapshot {
    #[serde(flatten)]
    pub version: ChatViewVersion,
    pub character_id: String,
    pub conversation_id: Option<String>,
    pub conversation_history_revision: Option<i64>,
    pub messages: Vec<ConversationMessage>,
    pub turns: Vec<ChatTurnSnapshot>,
}

/// Read-only restoration. Unlike load_conversation this never switches selection,
/// increments its generation, cancels work, or writes anything.
pub async fn get_chat_view(
    state: &crate::ai::context::AIOrchestrator,
    runtime: &ChatRuntimeState,
    known_version: Option<ChatViewVersion>,
) -> Result<Option<ChatViewSnapshot>, crate::error::KokoroError> {
    let _database_operation_guard =
        crate::ai::context::acquire_database_operation_read_guard().await;
    if let Some(known) = known_version {
        let history_revision = sqlx::query_scalar(HISTORY_REVISION)
            .fetch_one(&state.db)
            .await?;
        let current = ChatViewVersion {
            history_revision,
            revision: runtime.revision(),
            generation: state.current_conversation_generation(),
            busy: state.is_chat_busy(),
        };
        if known == current {
            return Ok(None);
        }
    }
    let _selection = state.selection.conversation_switch_lock.lock().await;
    let character_id = state.character_id.lock().await.clone();
    let conversation_id = state.selection.current_conversation_id.lock().await.clone();
    // Capture the journal before SQLite so any completed turn included in this
    // revision has already persisted its history before the read starts.
    let (revision, turns) = runtime.desktop_snapshots(conversation_id.as_deref());
    // Bind the history stamp to the same SQLite snapshot as the rows. A write
    // that races this read will still be visible to the next version check.
    let mut tx = state.db.begin().await?;
    let history_revision = sqlx::query_scalar(HISTORY_REVISION)
        .fetch_one(&mut *tx)
        .await?;
    let mut messages = vec![];
    let mut conversation_history_revision = None;
    if let Some(id) = &conversation_id {
        conversation_history_revision =
            super::retry::conversation_message_revision(&mut tx, id).await?;
        let rows = sqlx::query_as::<_, (i64, String, String, Option<String>, String)>(
            super::persistence::CONVERSATION_HISTORY,
        )
        .bind(id)
        .fetch_all(&mut *tx)
        .await?;
        messages = rows
            .into_iter()
            .map(
                |(id, role, content, metadata, created_at)| ConversationMessage {
                    id,
                    role,
                    content,
                    metadata,
                    created_at,
                },
            )
            .collect();
    }
    tx.commit().await?;
    Ok(Some(ChatViewSnapshot {
        version: ChatViewVersion {
            revision,
            history_revision,
            generation: state.current_conversation_generation(),
            busy: state.is_chat_busy(),
        },
        character_id,
        conversation_id,
        conversation_history_revision,
        messages,
        turns,
    }))
}

/// Automatic playback is a revocable view effect, separate from the saved turn.
#[derive(Clone, serde::Serialize, specta::Type)]
pub(crate) struct ChatPlaybackScope {
    pub client_request_id: String,
    pub turn_id: String,
    pub character_id: String,
    pub conversation_id: String,
    pub selection_generation: u64,
}

impl ChatPlaybackScope {
    pub(crate) async fn is_selected(&self, state: &crate::ai::context::AIOrchestrator) -> bool {
        let Ok(_activation) = state.enter_chat_turn() else {
            return false;
        };
        let _selection = state.selection.conversation_switch_lock.lock().await;
        self.matches_selection(state).await
    }

    /// Caller holds activation and the selection lock, including through request registration.
    pub(crate) async fn matches_selection(
        &self,
        state: &crate::ai::context::AIOrchestrator,
    ) -> bool {
        state.current_conversation_generation() == self.selection_generation
            && state.get_character_id().await == self.character_id
            && state
                .selection
                .current_conversation_id
                .lock()
                .await
                .as_deref()
                == Some(self.conversation_id.as_str())
    }
}

/// One execution owner schedules speech; restoring a view never synthesizes.
#[allow(clippy::too_many_arguments)]
pub(crate) fn speak_completed_turn(
    state: Arc<crate::ai::context::AIOrchestrator>,
    events: ChatEvents,
    tts: Option<crate::tts::TtsService>,
    hooks: Option<crate::hooks::HookRuntime>,
    client_request_id: String,
    turn_id: String,
    text: String,
    speech: crate::characters::activation::ResolvedTts,
    snapshot: Option<Arc<crate::tts::manager::TtsExecutionSnapshot>>,
) {
    use crate::characters::activation::ResolvedTtsMode;
    let text = speech_text(&text);
    if text.trim().is_empty()
        || matches!(
            speech.mode,
            ResolvedTtsMode::TextOnly | ResolvedTtsMode::LocalPresetConfirmation
        )
    {
        return;
    }
    // Disabled/unconfigured speech stays disabled for this turn. A configured
    // but unavailable provider is represented by an explicit failed snapshot.
    let Some(snapshot) = snapshot else {
        return;
    };
    let Some(turn) = events.runtime.turn_scope(&client_request_id) else {
        return;
    };
    let (Some(character_id), Some(conversation_id)) = (turn.character_id, turn.conversation_id)
    else {
        return;
    };
    let tasks = state
        .lifecycle
        .scope(crate::lifecycle::TaskStage::Work, "chat speech");
    let shutdown = tasks.token();
    let _ = tasks.spawn_durable("automatic playback", async move {
        let Some(tts) = tts else {
            return;
        };
        let Some(Some(scope)) = shutdown
            .run_until_cancelled(async {
                let _activation = state.enter_chat_turn().ok()?;
                let _selection = state.selection.conversation_switch_lock.lock().await;
                if state.get_character_id().await != character_id
                    || state
                        .selection
                        .current_conversation_id
                        .lock()
                        .await
                        .as_deref()
                        != Some(conversation_id.as_str())
                {
                    return None;
                }
                Some(ChatPlaybackScope {
                    client_request_id: client_request_id.clone(),
                    turn_id: turn_id.clone(),
                    character_id,
                    conversation_id,
                    selection_generation: state.current_conversation_generation(),
                })
            })
            .await
        else {
            return;
        };
        let Some(playback) = events
            .desktop
            .as_ref()
            .and_then(|desktop| desktop.playback(events.runtime.clone()))
        else {
            return;
        };
        let request_id = format!("chat_{turn_id}");
        let speech = tts.speak_snapshot(
            playback.as_ref(),
            hooks.as_ref(),
            text,
            request_id.clone(),
            snapshot,
            &scope,
            &state,
        );
        tokio::pin!(speech);
        let result = tokio::select! {
            biased;
            _ = shutdown.cancelled() => {
                tts.cancel_request(Some(&request_id)).await;
                speech.await
            }
            result = &mut speech => result,
        };
        if let Err(error) = result {
            tracing::warn!(target: "tts", "chat auto speech failed: {error}");
            if let Some(snapshot) = events
                .runtime
                .record_speech_error(&client_request_id, error.to_string())
            {
                events.notify(ChatEvent::RuntimeChanged(snapshot));
            }
        }
    });
}

fn speech_text(text: &str) -> String {
    let mut text =
        crate::chat::tags::strip_leaked_tags(&crate::chat::tags::strip_translate_tags(text));
    for prefix in ["[EMOTION:", "[IMAGE_PROMPT:", "[CUE:", "[TOOL_CALL:"] {
        while let Some(start) = text.find(prefix) {
            let end = text[start..]
                .find(']')
                .map(|offset| start + offset + 1)
                .unwrap_or(text.len());
            text.replace_range(start..end, "");
        }
    }
    text.trim().into()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn pending_with_memory_bytes(bytes: usize) -> PendingChatSave {
        PendingChatSave {
            target: super::super::persistence::ConversationTarget {
                require_character: false,
                character_id: "character-a".into(),
                conversation_id: "conversation-a".into(),
                create: false,
            },
            messages: vec![],
            expected_revision: 0,
            replace_after_message_id: None,
            turn_id: "turn".into(),
            user_message_id: Some(1),
            creation_generation: None,
            text: "answer".into(),
            has_assistant_text: true,
            speech: None,
            speech_snapshot: None,
            post_commit: super::super::post_commit::DesktopPostCommit {
                scope: None,
                request_id: "request".into(),
                turn_id: "turn".into(),
                character_id: "character-a".into(),
                conversation_id: Some("conversation-a".into()),
                database_generation: 0,
                provider: Arc::new(crate::llm::provider::OpenAIProvider::new(
                    "fixture".into(),
                    Some("http://127.0.0.1:9".into()),
                    None,
                )),
                memory: Some(super::super::post_commit::DesktopMemoryWork {
                    epoch: 0,
                    count: 5,
                    history: vec![crate::ai::context::Message {
                        role: "user".into(),
                        content: "x".repeat(bytes),
                        metadata: None,
                    }],
                    language: "en".into(),
                    event: None,
                    structured: false,
                }),
                background: None,
            },
        }
    }

    #[test]
    fn deferred_history_counts_toward_the_bounded_save_retry_cache() {
        let runtime = ChatRuntimeState::default();
        for id in ["first", "second"] {
            runtime.begin(&request(id)).unwrap();
            runtime.prepare_save_retry(id, pending_with_memory_bytes(9 * 1024 * 1024));
            runtime.complete(id, Err(KokoroError::ChatPersistence("fixture".into())));
        }
        assert!(runtime.save_retry("first").is_err());
        assert!(!runtime.turn_scope("first").unwrap().persistence_retryable);
        assert!(matches!(
            runtime.save_retry("second"),
            Ok(SaveRetry::Pending(_))
        ));
        runtime.begin(&request("oversized")).unwrap();
        runtime.prepare_save_retry("oversized", pending_with_memory_bytes(17 * 1024 * 1024));
        runtime.complete(
            "oversized",
            Err(KokoroError::ChatPersistence("fixture".into())),
        );
        assert!(runtime.save_retry("oversized").is_err());
    }

    fn request(id: &str) -> ChatRequest {
        serde_json::from_value(serde_json::json!({"message":"question", "client_request_id":id,"character_id":"character-a","conversation_id":"conversation-a"})).unwrap()
    }

    #[test]
    fn webhook_save_preparation_and_busy_failures_remain_retryable_after_eviction() {
        for (error, user_message_id) in [
            (KokoroError::ChatPersistence("fixture".into()), Some(7)),
            (KokoroError::Stt("unavailable".into()), None),
            (KokoroError::Chat("chat_turn_busy: fixture".into()), None),
        ] {
            let failure = Err(error);
            let busy_rejection = is_busy_rejection(&failure);
            let runtime = ChatRuntimeState::default();
            let policy = ChatPolicy::External {
                create_conversation: true,
                image_output: true,
                source: "webhook",
            };
            let original = request("recoverable");
            assert!(runtime.begin_with_policy(&original, policy).unwrap().0);
            runtime.event("chat-turn-bound", &serde_json::json!({"client_request_id":"recoverable", "user_message_id":user_message_id}));
            runtime.complete("recoverable", failure.clone());
            assert!(runtime.begin_with_policy(&original, policy).unwrap().0);
            runtime.event("chat-turn-bound", &serde_json::json!({"client_request_id":"recoverable", "user_message_id":user_message_id}));
            runtime.complete("recoverable", failure);
            for index in 0..256 {
                let id = format!("other-{index}");
                runtime.begin(&request(&id)).unwrap();
                runtime.complete(&id, result(&id));
            }
            let mut changed = original.clone();
            changed.message = "changed input".into();
            if busy_rejection {
                assert!(matches!(
                    runtime.begin_with_policy(&changed, policy),
                    Err(error) if error.starts_with("chat_request_conflict:")
                ));
            }
            assert!(runtime.begin_with_policy(&original, policy).unwrap().0);
            assert!(runtime.begin_with_policy(&changed, policy).is_err());
        }
    }
    fn result(id: &str) -> Outcome {
        Ok(StreamChatResponse {
            text: "answer".into(),
            conversation_id: "conversation-a".into(),
            user_message_id: Some(1),
            assistant_message_id: Some(2),
            client_request_id: Some(id.into()),
            status: Some("completed".into()),
            ..Default::default()
        })
    }
    #[tokio::test]
    async fn idle_view_check_skips_selection_lock_and_notices_history_changes() {
        let state = crate::ai::context::AIOrchestrator::new("sqlite::memory:")
            .await
            .unwrap();
        let journal = ChatRuntimeState::default();
        sqlx::query("INSERT INTO conversations (id, character_id, created_at, updated_at) VALUES ('a', 'default', 'now', 'now')")
            .execute(&state.db).await.unwrap();
        *state.selection.current_conversation_id.lock().await = Some("a".into());
        let initial = get_chat_view(&state, &journal, None)
            .await
            .unwrap()
            .unwrap();

        // A matched version must return without contending for the selection lock.
        let guard = state.selection.conversation_switch_lock.lock().await;
        let idle = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            get_chat_view(&state, &journal, Some(initial.version)),
        )
        .await
        .expect("idle check must not wait for selection")
        .unwrap();
        assert!(idle.is_none());
        drop(guard);

        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, created_at) VALUES ('a', 'user', 'original', 'now')")
            .execute(&state.db).await.unwrap();
        let added = get_chat_view(&state, &journal, Some(initial.version))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(added.messages[0].content, "original");

        sqlx::query(
            "UPDATE conversation_messages SET content = 'edited' WHERE conversation_id = 'a'",
        )
        .execute(&state.db)
        .await
        .unwrap();
        let edited = get_chat_view(&state, &journal, Some(added.version))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(edited.version.revision, added.version.revision);
        assert_eq!(edited.messages[0].content, "edited");

        sqlx::query("DELETE FROM conversation_messages WHERE conversation_id = 'a'")
            .execute(&state.db)
            .await
            .unwrap();
        let deleted = get_chat_view(&state, &journal, Some(edited.version))
            .await
            .unwrap()
            .unwrap();
        assert!(deleted.messages.is_empty());
    }

    #[test]
    fn one_shot_camera_context_is_absent_from_turn_snapshots() {
        let journal = ChatRuntimeState::default();
        let mut with_camera = request("camera");
        let attachments = vec!["https://example.test/image.png".to_string()];
        with_camera.images = Some(attachments.clone());
        with_camera.camera_frame = Some("data:image/jpeg;base64,private-camera-frame".into());
        journal.begin(&with_camera).unwrap();
        let snapshot = journal.complete("camera", result("camera")).unwrap();
        assert_eq!(snapshot.images, attachments);
        assert!(!serde_json::to_string(&journal.snapshots())
            .unwrap()
            .contains("private-camera-frame"));
    }

    #[tokio::test]
    async fn imported_history_drops_old_attachments_and_invalidates_cached_views() {
        let state = crate::ai::context::AIOrchestrator::new("sqlite::memory:")
            .await
            .unwrap();
        let journal = ChatRuntimeState::default();
        sqlx::query("INSERT INTO conversations (id, character_id, created_at, updated_at) VALUES ('a', 'default', 'now', 'now')")
            .execute(&state.db).await.unwrap();
        *state.selection.current_conversation_id.lock().await = Some("a".into());
        sqlx::query("INSERT INTO conversation_messages (id, conversation_id, role, content, metadata, created_at) VALUES (1, 'a', 'user', 'device A', '{\"client_request_id\":\"a\"}', 'now')")
            .execute(&state.db).await.unwrap();
        let mut original = request("a");
        original.images = Some(vec!["device-a-image".into()]);
        journal.begin(&original).unwrap();
        journal.complete("a", result("a"));
        let before = get_chat_view(&state, &journal, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(before.turns[0].images, vec!["device-a-image"]);
        {
            // This fixture owns its isolated state; production import holds the
            // global write gate, which must not interfere with parallel tests.
            let mut tx = state.db.begin().await.unwrap();
            sqlx::query("DELETE FROM conversation_messages")
                .execute(&mut *tx)
                .await
                .unwrap();
            sqlx::query("INSERT INTO conversation_messages (id, conversation_id, role, content, metadata, created_at) VALUES (1, 'a', 'user', 'device B', '{\"client_request_id\":\"b\"}', 'now')")
                .execute(&mut *tx).await.unwrap();
            tx.commit().await.unwrap();
            journal.invalidate_imported_history();
        }
        let after = get_chat_view(&state, &journal, Some(before.version))
            .await
            .unwrap()
            .unwrap();
        assert!(after.version.revision > before.version.revision);
        assert_eq!(after.messages[0].content, "device B");
        assert!(after.turns.is_empty());
        let (created, old) = journal.begin(&original).unwrap();
        assert!(!created, "import must not make old IDs executable again");
        assert!(old
            .borrow()
            .as_ref()
            .unwrap()
            .as_ref()
            .unwrap_err()
            .to_string()
            .contains("chat_history_replaced"));
        assert!(journal.complete("a", result("a")).is_none());
        assert!(journal.begin(&request("new-intent")).unwrap().0);
    }

    #[test]
    fn duplicate_delivery_shares_outcome_without_another_execution() {
        let journal = ChatRuntimeState::default();
        let (first, a) = journal.begin(&request("a")).unwrap();
        let (second, b) = journal.begin(&request("a")).unwrap();
        assert!(first);
        assert!(!second);
        journal.complete("a", result("a")).unwrap();
        assert_eq!(*a.borrow(), *b.borrow());
        assert!(!journal.begin(&request("a")).unwrap().0);
    }

    #[test]
    fn audio_admission_uses_original_bytes_without_retaining_them_in_json() {
        let journal = ChatRuntimeState::default();
        let mut original = request("audio");
        original.audio = Some(crate::chat::application::ChatAudioInput {
            data: vec![42; 3 * 1024 * 1024],
            format: "wav".into(),
        });
        let encoded = serde_json::to_string(&original).unwrap();
        assert!(
            encoded.len() < 1024,
            "Audio must be hashed before JSON encoding"
        );
        let from_ipc: ChatRequest = serde_json::from_str(&encoded).unwrap();
        assert!(
            from_ipc.audio.is_none(),
            "Desktop IPC cannot submit adapter audio"
        );
        let policy = ChatPolicy::External {
            create_conversation: true,
            image_output: true,
            source: "webhook",
        };
        assert!(journal.begin_with_policy(&original, policy).unwrap().0);
        journal.complete("audio", result("audio")).unwrap();
        assert!(!journal.begin_with_policy(&original, policy).unwrap().0);
        let mut changed = original.clone();
        changed.audio.as_mut().unwrap().data[0] = 43;
        assert!(journal
            .begin_with_policy(&changed, policy)
            .unwrap_err()
            .contains("chat_request_conflict"));
        original.audio.as_mut().unwrap().format = "mp3".into();
        assert!(journal
            .begin_with_policy(&original, policy)
            .unwrap_err()
            .contains("chat_request_conflict"));
        assert!(serde_json::to_string(&journal.snapshots()).unwrap().len() < 1024);
    }
    #[test]
    fn conflict_is_rejected_without_changing_original_request() {
        let journal = ChatRuntimeState::default();
        journal.begin(&request("a")).unwrap();
        let mut other = request("a");
        other.message = "different".into();
        assert!(journal
            .begin(&other)
            .unwrap_err()
            .contains("chat_request_conflict"));
        assert_eq!(journal.snapshots()[0].message, "question");
    }
    #[test]
    fn terminal_is_single_assignment_and_ignores_late_events() {
        let journal = ChatRuntimeState::default();
        journal.begin(&request("a")).unwrap();
        journal.event(
            "chat-turn-acknowledged",
            &serde_json::json!({"client_request_id":"a","turn_id":"t"}),
        );
        journal.event(
            "chat-turn-delta",
            &serde_json::json!({"turn_id":"t","delta":"full text"}),
        );
        let before = journal.complete("a", result("a")).unwrap();
        assert!(journal
            .complete("a", Err(KokoroError::Chat("late failure".into())))
            .is_none());
        assert!(journal
            .event(
                "chat-turn-delta",
                &serde_json::json!({"turn_id":"t","delta":"late"})
            )
            .is_none());
        let after = &journal.snapshots()[0];
        assert_eq!(before.revision, after.revision);
        assert_eq!(after.text, "full text");
        assert_eq!(after.status, "completed");
    }
    #[test]
    fn speech_failure_is_recoverable_on_either_side_of_chat_completion() {
        for failure_first in [true, false] {
            let journal = ChatRuntimeState::default();
            let (_, outcome) = journal.begin(&request("a")).unwrap();
            journal.event(
                "chat-turn-text-complete",
                &serde_json::json!({"client_request_id":"a", "text":"answer"}),
            );
            let record_failure = || {
                journal
                    .record_speech_error("a", "speech failed".into())
                    .unwrap()
            };
            if failure_first {
                assert_eq!(record_failure().status, "pending");
            }
            let completed = journal.complete("a", result("a")).unwrap();
            if !failure_first {
                assert!(record_failure().revision > completed.revision);
            }

            let snapshot = journal.snapshots().pop().unwrap();
            assert_eq!(snapshot.speech_error.as_deref(), Some("speech failed"));
            assert_eq!(snapshot.completion_revision, Some(completed.revision));
            assert_eq!(snapshot.status, "completed");
            assert_eq!(snapshot.text, "answer");
            assert_eq!(snapshot.assistant_message_id, Some(2));
            assert!(snapshot.error.is_none());
            assert_eq!(*outcome.borrow(), Some(result("a")));
        }
    }
    #[test]
    fn playback_failure_is_recorded_once_for_the_reply_owned_by_the_output_window() {
        for failure_first in [true, false] {
            let runtime = ChatRuntimeState::default();
            runtime.begin(&request("other-client")).unwrap();
            runtime.begin(&request("speech-client")).unwrap();
            runtime.event(
                "chat-turn-text-complete",
                &serde_json::json!({"client_request_id":"speech-client", "turn_id":"spoken-turn", "text":"answer"}),
            );
            let complete = || {
                runtime
                    .complete("speech-client", result("speech-client"))
                    .unwrap()
            };
            let mut completed = (!failure_first).then(complete);

            runtime.begin_playback("chat_spoken-turn", "pet", None);
            let error = || Some("Audio could not be decoded".into());
            assert!(runtime
                .finish_playback("chat_spoken-turn", "main", None, error())
                .is_none());
            assert!(runtime
                .finish_playback("chat_old-turn", "pet", None, error())
                .is_none());
            let failed = runtime
                .finish_playback("chat_spoken-turn", "pet", None, error())
                .unwrap();
            assert!(runtime
                .finish_playback("chat_spoken-turn", "pet", None, error())
                .is_none());
            if let Some(completed) = &completed {
                assert!(failed.revision > completed.revision);
            } else {
                completed = Some(complete());
            }
            let turns = runtime.snapshots();
            let reply = turns
                .iter()
                .find(|turn| turn.client_request_id == "speech-client")
                .unwrap();
            assert_eq!(
                reply.speech_error.as_deref(),
                Some("Audio could not be decoded")
            );
            assert_eq!(
                reply.completion_revision,
                completed.unwrap().completion_revision
            );
            assert_eq!(reply.status, "completed");
            assert_eq!(reply.text, "answer");
            assert_eq!(reply.assistant_message_id, Some(2));
            assert!(reply.error.is_none());
            assert!(turns
                .iter()
                .find(|turn| turn.client_request_id == "other-client")
                .unwrap()
                .speech_error
                .is_none());

            runtime.begin_playback("preview", "main", None);
            assert!(runtime
                .finish_playback("preview", "main", None, error())
                .is_none());
            assert!(runtime.1.lock().unwrap().is_none());
        }
    }
    #[test]
    fn same_request_playback_cannot_be_finished_by_an_old_epoch_or_legacy_receipt() {
        let runtime = ChatRuntimeState::default();
        runtime.begin_playback("chat_same", "main", Some("100"));
        runtime.begin_playback("chat_same", "main", Some("101"));
        assert!(runtime
            .finish_playback("chat_same", "main", Some("100"), Some("stale".into()))
            .is_none());
        assert!(runtime
            .finish_playback("chat_same", "main", None, Some("legacy".into()))
            .is_none());
        assert!(runtime.is_playing(|window| window == "main"));
        assert!(runtime
            .finish_playback("chat_same", "pet", Some("101"), None)
            .is_none());
        assert!(runtime.is_playing(|_| true));
        runtime.finish_playback("chat_same", "main", Some("101"), None);
        assert!(!runtime.is_playing(|_| true));
    }

    #[test]
    fn late_subscriber_gets_complete_text_and_identity_without_replaying_events() {
        let journal = ChatRuntimeState::default();
        journal.begin(&request("a")).unwrap();
        journal.event(
            "chat-turn-acknowledged",
            &serde_json::json!({"client_request_id":"a","turn_id":"t"}),
        );
        for delta in ["one ", "two"] {
            journal.event(
                "chat-turn-delta",
                &serde_json::json!({"turn_id":"t","delta":delta}),
            );
        }
        let (revision, snapshots) = journal.journal_snapshot();
        assert_eq!(snapshots[0].text, "one two");
        assert_eq!(snapshots[0].revision, revision);
        assert_eq!(snapshots[0].character_id.as_deref(), Some("character-a"));
    }
    #[test]
    fn old_request_event_cannot_modify_new_request() {
        let journal = ChatRuntimeState::default();
        journal.begin(&request("a")).unwrap();
        journal.complete("a", result("a"));
        journal.begin(&request("b")).unwrap();
        journal.event(
            "chat-turn-start",
            &serde_json::json!({"client_request_id":"a","turn_id":"old"}),
        );
        let b = journal
            .snapshots()
            .into_iter()
            .find(|s| s.client_request_id == "b")
            .unwrap();
        assert_eq!(b.status, "pending");
        assert_eq!(b.turn_id, None);
    }
    #[test]
    fn payload_retirement_never_allows_the_same_logical_request_to_execute_again() {
        let journal = ChatRuntimeState::default();
        for n in 0..300 {
            let id = n.to_string();
            journal.begin(&request(&id)).unwrap();
            journal.complete(&id, result(&id));
        }
        assert!(journal.snapshots().len() <= 256);
        let (execute_again, result) = journal.begin(&request("0")).unwrap();
        assert!(!execute_again);
        assert!(result.borrow().as_ref().unwrap().is_ok());
        let mut changed = request("0");
        changed.message = "collision".into();
        assert!(journal.begin(&changed).is_err());
    }
    #[test]
    fn desktop_retirement_releases_non_wire_payloads_and_preserves_reply() {
        let runtime = ChatRuntimeState::default();
        let mut response = result("0").unwrap();
        // Save-retry replies may carry text on the wire. It must survive.
        response.text = "saved reply".into();
        response.translation = Some("translated text".repeat(4096));
        response.images.push(super::super::application::ChatImage {
            prompt: "image".into(),
            path: "fixture.png".into(),
        });
        response.output_warnings.push("fixture warning".into());
        let expected = serde_json::to_value(&response).unwrap();

        for index in 0..300 {
            let id = index.to_string();
            runtime.begin(&request(&id)).unwrap();
            let mut reply = response.clone();
            reply.client_request_id = Some(id.clone());
            runtime.complete(&id, Ok(reply));
        }
        {
            let journal = runtime.0.lock().unwrap();
            assert_eq!(journal.entries.len(), 256);
            assert_eq!(journal.retired.len(), 44);
            for (_, retired) in journal.retired.values() {
                let RetiredOutcome::Terminal(outcome) = retired else {
                    panic!("desktop reply must keep its terminal outcome");
                };
                let reply = outcome.as_ref().as_ref().unwrap();
                assert!(reply.translation.is_none());
                assert!(reply.images.is_empty());
                assert!(reply.output_warnings.is_empty());
                assert_eq!(reply.text, "saved reply");
            }
        }
        let replay = runtime.desktop_replay(&request("0")).unwrap().unwrap();
        let reply = replay.borrow();
        assert_eq!(
            serde_json::to_value(reply.as_ref().unwrap().as_ref().unwrap()).unwrap(),
            expected,
        );
        let mut changed = request("0");
        changed.message = "different input".into();
        assert!(runtime.begin(&changed).is_err());
    }

    #[test]
    fn external_retirement_drops_reply_payloads_but_keeps_replay_and_import_guards() {
        let runtime = ChatRuntimeState::default();
        let policy = ChatPolicy::External {
            create_conversation: true,
            image_output: true,
            source: "webhook",
        };
        for index in 0..300 {
            let id = index.to_string();
            runtime.begin_with_policy(&request(&id), policy).unwrap();
            let mut reply = result(&id).unwrap();
            reply
                .external_media
                .images
                .push(super::super::persistence::ExternalReplyImage {
                    prompt: "generated image".into(),
                    mime_type: "image/png".into(),
                    file_name: "image.png".into(),
                    data_base64: "A".repeat(64 * 1024),
                });
            runtime.complete(&id, Ok(reply));
        }
        {
            let journal = runtime.0.lock().unwrap();
            assert_eq!(journal.entries.len(), 256);
            assert_eq!(journal.retired.len(), 44);
            assert!(journal.retired.values().all(|(fingerprint, outcome)| {
                fingerprint.len() == 64 && matches!(outcome, RetiredOutcome::SavedExternalReply)
            }));
        }
        let mut changed = request("0");
        changed.message = "different input".into();
        assert!(runtime.begin_with_policy(&changed, policy).is_err());
        let (created, _, replay_only) = runtime.begin_with_policy(&request("0"), policy).unwrap();
        assert!(created && replay_only);
        let (duplicate, _, replay_only) = runtime.begin_with_policy(&request("0"), policy).unwrap();
        assert!(
            !duplicate && replay_only,
            "Concurrent replays share one worker"
        );
        runtime.complete(
            "0",
            Err(KokoroError::Chat("chat_turn_busy: fixture".into())),
        );
        for index in 0..256 {
            let id = format!("evict-busy-reload-{index}");
            runtime.begin(&request(&id)).unwrap();
            runtime.complete(&id, result(&id));
        }
        assert!(runtime.turn_scope("0").is_none());
        let (retry, _, replay_only) = runtime.begin_with_policy(&request("0"), policy).unwrap();
        assert!(
            retry && replay_only,
            "A busy reload must not poison a saved reply"
        );
        runtime.invalidate_imported_history();
        let (created, response, _) = runtime.begin_with_policy(&request("0"), policy).unwrap();
        assert!(!created);
        assert!(
            matches!(response.borrow().as_ref(), Some(Err(KokoroError::Chat(error))) if error.starts_with("chat_history_replaced:"))
        );
    }
    #[test]
    fn cancellation_completion_race_has_one_terminal_outcome() {
        for cancellation_first in [true, false] {
            let journal = ChatRuntimeState::default();
            journal.begin(&request("a")).unwrap();
            let cancelled = Err(KokoroError::Chat("turn cancelled by user".into()));
            let (first, second) = if cancellation_first {
                (cancelled, result("a"))
            } else {
                (result("a"), cancelled)
            };
            journal.complete("a", first).unwrap();
            assert!(journal.complete("a", second).is_none());
            assert_eq!(
                journal.snapshots()[0].status,
                if cancellation_first {
                    "cancelled"
                } else {
                    "completed"
                }
            );
        }
    }
    #[test]
    fn binding_saved_user_before_start_preserves_preparation_status() {
        let journal = ChatRuntimeState::default();
        journal.begin(&request("a")).unwrap();
        journal.event(
            "chat-turn-acknowledged",
            &serde_json::json!({"client_request_id":"a","turn_id":"t"}),
        );
        journal.event("chat-turn-bound", &serde_json::json!({"client_request_id":"a","turn_id":"t","user_message_id":41,"conversation_id":"conversation-a"}));
        let snapshot = &journal.snapshots()[0];
        assert_eq!(snapshot.status, "accepted");
        assert_eq!(snapshot.user_message_id, Some(41));
    }
    #[test]
    fn automatic_speech_does_not_read_control_markup() {
        assert_eq!(speech_text("[EMOTION:happy]Hello [TRANSLATE:你好][CUE:wave][IMAGE_PROMPT:sky][TOOL_CALL:clock]"), "Hello");
    }
}
