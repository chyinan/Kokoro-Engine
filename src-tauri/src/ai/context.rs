//! Character runtime state, desktop selection and memory scheduling.
mod admission;
mod character_life;
pub(crate) mod history;
mod message_store;
mod prompt;
pub(crate) use prompt::recall_query;

use crate::ai::database_migrations;
use crate::ai::memory::MemoryManager;
use crate::ai::router::ModelRouter;
use crate::chat::external_memory::ExternalMemory;
use crate::chat::persistence::{ConversationTarget, ExternalReplies};
use crate::llm::messages::user_text_message;
use crate::llm::provider::LlmProvider;
pub use admission::{
    ActivationGate, ActivationLockGuard, ActiveChatTurnContext, ChatTurnExecutionGuard,
    ChatTurnGuard,
};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use std::collections::{HashMap, HashSet, VecDeque};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Instant;
use tokio::sync::{Mutex, OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock};

const CONVERSATION_SUMMARY_PROVIDER_TIMEOUT_SECS: u64 = 120;
const MAX_MEMORY_EVENT_COOLDOWNS: usize = 2048;
pub(crate) const DEFAULT_CHARACTER_ID: &str = "default";
const DEFAULT_CHARACTER_NAME: &str = "Kokoro";
const DEFAULT_USER_NAME: &str = "User";
const DEFAULT_SYSTEM_PROMPT: &str = "You are a helpful assistant.";

static DATABASE_OPERATION_GATE: OnceLock<Arc<RwLock<()>>> = OnceLock::new();
static DATABASE_OPERATION_GENERATION: AtomicU64 = AtomicU64::new(0);

pub(crate) struct DatabaseOperationReadGuard {
    _guard: OwnedRwLockReadGuard<()>,
    generation: u64,
}

impl DatabaseOperationReadGuard {
    pub(crate) fn is_current(&self) -> bool {
        DATABASE_OPERATION_GENERATION.load(Ordering::SeqCst) == self.generation
    }
}

pub(crate) fn database_operation_generation() -> u64 {
    DATABASE_OPERATION_GENERATION.load(Ordering::SeqCst)
}

pub(crate) fn database_operation_gate() -> Arc<RwLock<()>> {
    DATABASE_OPERATION_GATE
        .get_or_init(|| Arc::new(RwLock::new(())))
        .clone()
}

pub(crate) async fn acquire_database_operation_read_guard() -> DatabaseOperationReadGuard {
    let generation = DATABASE_OPERATION_GENERATION.load(Ordering::SeqCst);
    let guard = database_operation_gate().read_owned().await;
    DatabaseOperationReadGuard {
        _guard: guard,
        generation,
    }
}

pub(crate) fn try_acquire_database_operation_read_guard(
) -> Result<DatabaseOperationReadGuard, &'static str> {
    let generation = DATABASE_OPERATION_GENERATION.load(Ordering::SeqCst);
    let guard = database_operation_gate()
        .try_read_owned()
        .map_err(|_| "A backup import is in progress. Please retry after it completes.")?;
    Ok(DatabaseOperationReadGuard {
        _guard: guard,
        generation,
    })
}

pub(crate) async fn acquire_database_operation_write_guard() -> OwnedRwLockWriteGuard<()> {
    let guard = database_operation_gate().write_owned().await;
    DATABASE_OPERATION_GENERATION.fetch_add(1, Ordering::SeqCst);
    guard
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Message {
    pub role: String,
    pub content: String,
    // Optional metadata
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<serde_json::Value>,
}

fn is_external_chat_message(message: &Message) -> bool {
    // Keep the in-memory and SQL predicates aligned: main's legacy user save
    // IDs, original PR2 source tags, and the shared owner's fingerprint all
    // identify external input. A client_request_id alone is also used by desktop.
    message.metadata.as_ref().is_some_and(|metadata| {
        metadata["external_user_message_id"].is_i64()
            || matches!(
                metadata["source"].as_str(),
                Some("webhook" | "telegram" | "line" | "discord" | "qq")
            )
            || (message.role == "user"
                && (metadata["external_request_fingerprint"].is_string()
                    || (metadata["chat_save_id"].is_string()
                        && metadata.get("client_request_id").is_none())))
    })
}

fn linked_user_message_id(message: &Message) -> Option<i64> {
    message
        .metadata
        .as_ref()
        .and_then(|metadata| metadata["user_message_id"].as_i64())
}

pub fn is_vision_context_message(message: &Message) -> bool {
    message.role == "context"
        || message
            .metadata
            .as_ref()
            .and_then(|meta| meta.get("type"))
            .and_then(|value| value.as_str())
            == Some("vision_observation")
}

pub fn is_memory_candidate_message(message: &Message) -> bool {
    !is_vision_context_message(message)
        && !is_unfinished_draft(message)
        && !crate::moderation::is_blocked(&message.role)
        && !crate::moderation::is_blocked(&message.content)
        && message
            .metadata
            .as_ref()
            .and_then(|meta| meta.get("type"))
            .and_then(|kind| kind.as_str())
            != Some("invalid_failure_event")
}

pub fn is_summary_candidate_message(message: &Message) -> bool {
    is_memory_candidate_message(message)
}

/// Keep independent turns separate for policy checks. Joining them first can
/// turn a factual question and an unrelated writing request into one request.
pub(crate) fn memory_transcript<'a>(
    candidates: impl IntoIterator<Item = &'a Message>,
    target_language: Option<&str>,
) -> Option<String> {
    if target_language.is_some_and(crate::moderation::is_blocked) {
        return None;
    }
    Some(
        candidates
            .into_iter()
            .map(|message| format!("{}: {}", message.role, message.content))
            .collect::<Vec<_>>()
            .join("\n"),
    )
}

fn is_unfinished_draft(message: &Message) -> bool {
    message
        .metadata
        .as_ref()
        .is_some_and(|value| value["streaming_draft"] == true)
}

fn should_include_message_for_llm_history(
    message: &Message,
    index: usize,
    latest_vision_index: Option<usize>,
    vision_context_history_mode: &str,
) -> bool {
    let technical_type = message
        .metadata
        .as_ref()
        .and_then(|meta| meta.get("type"))
        .and_then(|value| value.as_str());

    if is_unfinished_draft(message)
        || crate::moderation::is_blocked(&message.content)
        || matches!(
            technical_type,
            Some("translation_instruction") | Some("invalid_failure_event")
        )
    {
        return false;
    }

    // These fields also leave the app via history_message_to_llm_chat_message.
    if crate::distribution::RESTRICT_EXPLICIT_CONTENT
        && matches!(message.role.as_str(), "assistant" | "tool")
        && message.metadata.as_ref().is_some_and(|metadata| {
            [
                "tool_calls",
                "tool_call_id",
                "reasoning_content",
                "provider_data",
            ]
            .iter()
            .filter_map(|key| metadata.get(*key))
            .any(|field| crate::moderation::check_json(field).is_err())
        })
    {
        return false;
    }

    if is_vision_context_message(message) && vision_context_history_mode != "full" {
        return latest_vision_index == Some(index);
    }

    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemorySnippet {
    pub id: i64,
    pub content: String,
    pub embedding: Vec<u8>,
    pub created_at: i64,
    pub importance: f64,
    pub tier: String,
}

pub const MAX_IN_MEMORY_HISTORY_MESSAGES: usize = 20;
pub(crate) const DEFAULT_CONTEXT_STRATEGY: &str = "summary";
pub const DEFAULT_MAX_MESSAGE_CHARS: usize = 2000;
const TRUNCATION_MARKER: &str = "…[truncated]";

pub fn truncate_message_content(content: String, max_chars: usize) -> String {
    if content.len() > max_chars {
        if let Some((end, _)) = content.char_indices().nth(max_chars) {
            return format!("{}{TRUNCATION_MARKER}", &content[..end]);
        }
    }
    content
}

pub trait IntoHistoryMessage {
    fn into_history_message(self, max_chars: usize) -> Message;
}

impl IntoHistoryMessage for (String, String, Option<String>) {
    fn into_history_message(self, max_chars: usize) -> Message {
        Message {
            role: self.0,
            content: truncate_message_content(self.1, max_chars),
            metadata: self
                .2
                .as_deref()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok()),
        }
    }
}

impl IntoHistoryMessage for Message {
    fn into_history_message(mut self, max_chars: usize) -> Message {
        self.content = truncate_message_content(self.content, max_chars);
        self
    }
}

/// 统一历史窗口同步函数：
/// 1. 严格保留最近的至多 MAX_IN_MEMORY_HISTORY_MESSAGES (20) 条消息；
/// 2. 对每条消息应用 max_chars 截断；
/// 3. 清空并重构 history；
/// 4. 返回新历史长度，用于对齐 memory_history_boundary。
pub fn sync_history_window<I, T>(
    history: &mut VecDeque<Message>,
    items: I,
    max_chars: usize,
) -> usize
where
    I: IntoIterator<Item = T>,
    T: IntoHistoryMessage,
{
    // Keep only the tail even for streaming iterators. Parse metadata and
    // truncate text only for messages that actually enter the window.
    let mut tail = VecDeque::with_capacity(MAX_IN_MEMORY_HISTORY_MESSAGES);
    for item in items {
        if tail.len() == MAX_IN_MEMORY_HISTORY_MESSAGES {
            tail.pop_front();
        }
        tail.push_back(item);
    }
    history.clear();
    history.extend(
        tail.into_iter()
            .map(|item| item.into_history_message(max_chars)),
    );
    history.len()
}

pub(crate) fn translation_preference(user: &str, reply: &str) -> Option<bool> {
    fn language_key(value: &str) -> Option<String> {
        let normalized = value.trim().to_lowercase().replace('_', "-");
        let key = match normalized.as_str() {
            "" | "auto" => return None,
            "zh-cn" | "zh-hans" | "中文" | "简体中文" | "simplified chinese" => "zh",
            "zh-tw" | "繁體中文" | "繁体中文" | "traditional chinese" => "zh-hant",
            "en-us" | "english" => "en",
            "ja-jp" | "日本語" | "japanese" => "ja",
            "ko-kr" | "한국어" | "korean" => "ko",
            "ru-ru" | "русский" | "russian" => "ru",
            _ => return Some(normalized),
        };
        Some(key.to_owned())
    }

    Some(language_key(user)? != language_key(reply)?)
}

fn normalized_language_name(language: &str) -> Option<&str> {
    let trimmed = language.trim();
    (!trimmed.is_empty()).then_some(trimmed)
}

fn build_conversation_summary_prompt(transcript: &str, target_language: &str) -> String {
    let language_requirement = normalized_language_name(target_language)
        .map(|language| {
            format!(
                " Write the summary in {language}. If the conversation uses another language, translate or summarize it into {language}."
            )
        })
        .unwrap_or_default();

    format!(
        "Summarize the following conversation in 2-3 sentences, focusing on key facts, \
         decisions, emotional shifts, and unresolved threads.{language_requirement} \
         Output only the summary, no preamble.\n\n{}",
        transcript
    )
}

/// Desktop projection only. Execution reads SQLite with an explicit owner.
/// Replacing this view never resets a conversation's runtime progress.
pub struct DesktopSelection {
    pub history: Arc<Mutex<VecDeque<Message>>>,
    pub(crate) memory_history_boundary: Arc<Mutex<usize>>,
    pub current_conversation_id: Arc<Mutex<Option<String>>>,
    pub conversation_generation: Arc<AtomicU64>,
    pub conversation_switch_lock: Arc<Mutex<()>>,
    pub(crate) persist_conversation_selection: bool,
}

impl Default for DesktopSelection {
    fn default() -> Self {
        Self {
            history: Arc::default(),
            memory_history_boundary: Arc::default(),
            current_conversation_id: Arc::default(),
            conversation_generation: Arc::default(),
            conversation_switch_lock: Arc::default(),
            persist_conversation_selection: true,
        }
    }
}

#[derive(Clone)]
pub struct AIOrchestrator {
    pub(crate) lifecycle: crate::lifecycle::AppLifecycle,
    pub selection: Arc<DesktopSelection>,
    pub(crate) owners: Arc<crate::chat::ownership::RuntimeOwners>,
    pub db: SqlitePool,
    pub(crate) external_replies: Arc<ExternalReplies>,
    pub(crate) external_memory: Arc<ExternalMemory>,
    pub system_prompt: Arc<Mutex<String>>,
    pub max_history_tokens: usize, // Soft limit for history
    pub memory_manager: Arc<MemoryManager>,
    pub router: Arc<ModelRouter>,
    /// Selected, committed character ID; execution snapshots resolve it only at admission.
    pub(crate) character_id: Arc<Mutex<String>>,
    /// In-memory cooldown map for memory event trigger throttling.
    memory_event_cooldowns: Arc<Mutex<HashMap<String, Instant>>>,
    /// Global toggle for all automatic memory reads/writes/injection.
    memory_enabled: Arc<AtomicBool>,
    /// Preferred response language (e.g. "日本語", "English"). Empty = auto.
    pub response_language: Arc<Mutex<String>>,
    /// User's display language for inline translation (e.g. "中文"). Empty = disabled.
    pub user_language: Arc<Mutex<String>>,
    /// Jailbreak prompt prefix (prepended to all system prompts). None = not loaded from disk yet, Some("") = explicitly empty.
    pub jailbreak_prompt: Arc<Mutex<Option<String>>>,
    /// Character name for {{char}} placeholder replacement.
    character_name: Arc<Mutex<String>>,
    /// User name for {{user}} placeholder replacement.
    user_name: Arc<Mutex<String>>,

    // Autonomous Behavior Modules
    /// Whether proactive (idle auto-talk) messages are enabled.
    pub proactive_enabled: Arc<AtomicBool>,
    /// Context management strategy: "window" | "summary"
    pub context_strategy: Arc<Mutex<String>>,
    /// Max characters per message before truncation
    pub max_message_chars: Arc<Mutex<usize>>,
    /// Screen context history injected into the LLM prompt: "latest" | "full".
    pub vision_context_history_mode: Arc<Mutex<String>>,
    /// If startup or activation recovery failed, stores the degradation reason.
    /// While set, LLM chat requests are blocked to prevent cross-character context leakage.
    pub runtime_degraded: Arc<Mutex<Option<String>>>,
    /// Concurrency gate to block chat turns during character activation and recovery.
    pub activation_gate: Arc<ActivationGate>,
    /// Global lock ensuring only one chat turn (stream_chat) executes on this orchestrator at a time.
    chat_turn_lock: Arc<Mutex<Option<ActiveChatTurnContext>>>,
    /// Serializes chat admission with the instant an interrupt opens the mic.
    chat_admission: Arc<Mutex<()>>,
}

impl AIOrchestrator {
    pub async fn new(db_url: &str) -> Result<Self> {
        Self::new_with_lifecycle(db_url, crate::lifecycle::AppLifecycle::new()).await
    }

    pub(crate) async fn new_with_lifecycle(
        db_url: &str,
        lifecycle: crate::lifecycle::AppLifecycle,
    ) -> Result<Self> {
        // Create database if it doesn't exist
        let options = sqlx::sqlite::SqliteConnectOptions::from_str(db_url)?.create_if_missing(true);
        Self::with_connect_options(options, lifecycle).await
    }

    /// Open an on-disk profile database using its literal filesystem path.
    /// SQLx URL parsing percent-decodes path bytes, which is not appropriate
    /// for OS-provided data directories.
    pub(crate) async fn open_file_with_lifecycle(
        path: &std::path::Path,
        lifecycle: crate::lifecycle::AppLifecycle,
    ) -> Result<Self> {
        let options = sqlx::sqlite::SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true);
        Self::with_connect_options(options, lifecycle).await
    }

    /// Test-only constructor for exercising orphan inserts with SQLite foreign
    /// keys disabled. Production always runs with FK ON.
    #[cfg(test)]
    async fn new_for_tests_with_foreign_keys(db_url: &str, fk_on: bool) -> Result<Self> {
        let options = sqlx::sqlite::SqliteConnectOptions::from_str(db_url)?
            .create_if_missing(true)
            .foreign_keys(fk_on);
        Self::with_connect_options(options, crate::lifecycle::AppLifecycle::new()).await
    }

    /// Shared constructor body so tests can tweak connection options.
    async fn with_connect_options(
        options: sqlx::sqlite::SqliteConnectOptions,
        lifecycle: crate::lifecycle::AppLifecycle,
    ) -> Result<Self> {
        let pool = SqlitePool::connect_with(options).await?;

        // Run all database migrations
        database_migrations::run(&pool).await?;

        let memory_manager = Arc::new(MemoryManager::new(pool.clone()));
        let interrupted = memory_manager.mark_interrupted_dream_jobs().await?;
        if interrupted > 0 {
            tracing::warn!(
                target: "memory",
                "[Memory] Marked {} interrupted dream job(s) from a previous process",
                interrupted
            );
        }
        let interrupted_summaries = memory_manager
            .mark_interrupted_conversation_summary_tasks()
            .await?;
        if interrupted_summaries > 0 {
            tracing::warn!(
                target: "context",
                "[Context] Marked {} interrupted conversation summary task(s) from a previous process",
                interrupted_summaries
            );
        }

        Ok(Self {
            lifecycle,
            selection: Arc::default(),
            owners: Arc::default(),
            db: pool,
            external_replies: Arc::new(ExternalReplies::default()),
            external_memory: Arc::new(ExternalMemory::default()),
            system_prompt: Arc::new(Mutex::new(DEFAULT_SYSTEM_PROMPT.into())),
            max_history_tokens: 4000,
            memory_manager,
            router: Arc::new(ModelRouter::new()),
            character_id: Arc::new(Mutex::new(DEFAULT_CHARACTER_ID.into())),
            memory_event_cooldowns: Arc::new(Mutex::new(HashMap::new())),
            memory_enabled: Arc::new(AtomicBool::new(true)),
            response_language: Arc::new(Mutex::new(String::new())),
            user_language: Arc::new(Mutex::new(String::new())),
            jailbreak_prompt: Arc::new(Mutex::new(None)),
            character_name: Arc::new(Mutex::new(DEFAULT_CHARACTER_NAME.into())),
            user_name: Arc::new(Mutex::new(DEFAULT_USER_NAME.into())),
            proactive_enabled: Arc::new(AtomicBool::new(true)),
            context_strategy: Arc::new(Mutex::new(DEFAULT_CONTEXT_STRATEGY.to_owned())),
            max_message_chars: Arc::new(Mutex::new(DEFAULT_MAX_MESSAGE_CHARS)),
            vision_context_history_mode: Arc::new(Mutex::new("latest".to_string())),
            runtime_degraded: Arc::new(Mutex::new(None)),
            activation_gate: Arc::new(ActivationGate::default()),
            chat_turn_lock: Arc::new(tokio::sync::Mutex::new(None)),
            chat_admission: Arc::new(Mutex::new(())),
        })
    }

    pub fn bump_conversation_generation(&self) -> u64 {
        self.selection
            .conversation_generation
            .fetch_add(1, Ordering::SeqCst)
            + 1
    }

    pub fn current_conversation_generation(&self) -> u64 {
        self.selection
            .conversation_generation
            .load(Ordering::SeqCst)
    }

    pub async fn conversation_state_snapshot(&self) -> (Option<String>, u64) {
        let _switch_guard = self.selection.conversation_switch_lock.lock().await;
        (
            self.selection.current_conversation_id.lock().await.clone(),
            self.current_conversation_generation(),
        )
    }

    pub async fn set_runtime_degraded(&self, reason: Option<String>) {
        *self.runtime_degraded.lock().await = reason;
    }

    pub async fn get_runtime_degraded(&self) -> Option<String> {
        self.runtime_degraded.lock().await.clone()
    }

    pub async fn clear_runtime_degraded(&self) {
        *self.runtime_degraded.lock().await = None;
    }

    pub async fn apply_character_profile(&self, character_id: &str) -> Result<bool> {
        let profile = sqlx::query_as::<_, (String, String, String)>(
            "SELECT name, persona, user_nickname FROM characters WHERE id = ?",
        )
        .bind(character_id)
        .fetch_optional(&self.db)
        .await?;
        let Some((name, persona, user_nickname)) = profile else {
            return Ok(false);
        };

        *self.system_prompt.lock().await = persona;
        *self.character_name.lock().await = name;
        *self.user_name.lock().await = if user_nickname.trim().is_empty() {
            "User".to_string()
        } else {
            user_nickname
        };
        *self.character_id.lock().await = character_id.to_string();
        Ok(true)
    }

    pub async fn set_system_prompt(&self, prompt: String) {
        let mut sp = self.system_prompt.lock().await;
        *sp = prompt;
    }

    pub async fn set_jailbreak_prompt(&self, prompt: String) {
        if !crate::distribution::ALLOW_JAILBREAK {
            return;
        }
        let mut jp = self.jailbreak_prompt.lock().await;
        *jp = Some(prompt);
    }

    pub async fn get_jailbreak_prompt(&self) -> Option<String> {
        if !crate::distribution::ALLOW_JAILBREAK {
            return None;
        }
        let jp = self.jailbreak_prompt.lock().await;
        jp.clone()
    }

    pub async fn set_response_language(&self, language: String) {
        let mut lang = self.response_language.lock().await;
        *lang = language;
    }

    pub async fn set_user_language(&self, language: String) {
        let mut lang = self.user_language.lock().await;
        *lang = language;
    }

    pub async fn set_character_name(&self, name: String) {
        let mut cn = self.character_name.lock().await;
        *cn = name;
    }

    pub async fn set_user_name(&self, name: String) {
        let mut un = self.user_name.lock().await;
        *un = name;
    }

    /// Enable or disable proactive (idle auto-talk) messages.
    pub fn set_proactive_enabled(&self, enabled: bool) {
        self.proactive_enabled.store(enabled, Ordering::SeqCst);
    }

    /// Check if proactive messages are enabled.
    pub fn is_proactive_enabled(&self) -> bool {
        self.proactive_enabled.load(Ordering::SeqCst)
    }

    /// Record user activity (resets idle timer).
    pub async fn touch_activity(&self) {
        self.touch_character_activity(&self.get_character_id().await)
            .await;
    }

    pub(crate) async fn touch_character_activity(&self, character: &str) {
        let behavior = self.owners.character(character);
        let mut behavior = behavior.lock().await;
        behavior.last_activity = Instant::now();
    }

    /// Get seconds since last user activity.
    pub async fn idle_seconds(&self) -> u64 {
        self.owners
            .character(&self.get_character_id().await)
            .lock()
            .await
            .last_activity
            .elapsed()
            .as_secs()
    }

    /// Use committed user turns so restarts, imports and history deletion all
    /// produce the same familiarity as reopening the same database.
    pub async fn get_conversation_count(&self) -> u64 {
        self.character_message_count(&self.get_character_id().await)
            .await
    }

    pub(crate) async fn character_message_count(&self, character: &str) -> u64 {
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM conversations c
             JOIN conversation_messages m ON m.conversation_id = c.id
             WHERE c.character_id = ? AND m.role = 'user'",
        )
        .bind(character)
        .fetch_one(&self.db)
        .await
        .unwrap_or_default() as u64
    }

    pub async fn set_character_id(&self, id: String) {
        let mut cid = self.character_id.lock().await;
        *cid = id;
    }

    pub(crate) async fn desktop_admission_scope(&self) -> Result<(String, Option<String>, u64)> {
        let _activation = self.enter_chat_turn().map_err(anyhow::Error::msg)?;
        let _selection = self.selection.conversation_switch_lock.lock().await;
        Ok((
            self.get_character_id().await,
            self.selection.current_conversation_id.lock().await.clone(),
            self.current_conversation_generation(),
        ))
    }

    pub async fn get_character_id(&self) -> String {
        self.character_id.lock().await.clone()
    }

    pub(crate) fn memory_write_scope(
        &self,
        character: &str,
        conversation: &str,
        request: &str,
        epoch: u64,
    ) -> Arc<crate::chat::ownership::MemoryWriteScope> {
        self.new_memory_write_scope(character, Some(conversation), request, epoch)
    }

    pub(crate) fn role_memory_write_scope(
        &self,
        character: &str,
        request: &str,
    ) -> Arc<crate::chat::ownership::MemoryWriteScope> {
        self.new_memory_write_scope(character, None, request, self.external_memory.epoch())
    }

    fn new_memory_write_scope(
        &self,
        character: &str,
        conversation: Option<&str>,
        request: &str,
        epoch: u64,
    ) -> Arc<crate::chat::ownership::MemoryWriteScope> {
        Arc::new(crate::chat::ownership::MemoryWriteScope {
            lifetime: self.owners.lifetime(character, conversation),
            character_id: character.into(),
            conversation_id: conversation.map(str::to_owned),
            allow_reserved_conversation: false,
            request_id: request.into(),
            epoch,
            database_generation: database_operation_generation(),
            enabled: self.memory_enabled.clone(),
            cadence: self.external_memory.clone(),
            owners: self.owners.clone(),
            db: self.db.clone(),
            shutdown: self.chat_memory_work().token(),
        })
    }

    pub(crate) fn chat_memory_work(&self) -> crate::lifecycle::TaskScope {
        self.lifecycle
            .scope(crate::lifecycle::TaskStage::Work, "chat memory")
    }

    pub(crate) async fn memory_progress_for(
        &self,
        target: &ConversationTarget,
    ) -> (u64, Option<i64>) {
        let progress = self
            .owners
            .conversation(&target.character_id, &target.conversation_id);
        let progress = progress.lock().await;
        if progress.memory_epoch == self.external_memory.epoch() {
            (progress.memory_count, progress.first_memory_message)
        } else {
            (0, None)
        }
    }

    pub(crate) async fn schedule_conversation_summary(
        &self,
        target: &ConversationTarget,
        request_id: &str,
        provider: Arc<dyn LlmProvider>,
        summary_language: String,
        scope: Option<Arc<crate::chat::ownership::MemoryWriteScope>>,
    ) {
        if *self.context_strategy.lock().await != "summary"
            || !self.is_memory_enabled()
            || crate::moderation::is_blocked(&summary_language)
        {
            return;
        }
        let scope = scope.unwrap_or_else(|| {
            self.memory_write_scope(
                &target.character_id,
                &target.conversation_id,
                request_id,
                self.external_memory.epoch(),
            )
        });
        let conversation_id = target.conversation_id.clone();
        let memory_manager = self.memory_manager.clone();
        let cid = target.character_id.clone();
        let tasks = self.chat_memory_work();
        let _ = tasks.spawn_durable("conversation summary", async move {
            use crate::chat::ownership::until_memory_shutdown;

            let Some(database_guard) =
                until_memory_shutdown(Some(&scope), acquire_database_operation_read_guard()).await
            else {
                return;
            };
            if !database_guard.is_current() {
                tracing::info!(
                    target: "context",
                    "discarding conversation summary started before a database restore"
                );
                return;
            }
            let Some(commit_guard) = scope.admit().await else {
                return;
            };
            let task = match memory_manager
                .get_conversation_summary_task(&conversation_id, &cid)
                .await
            {
                Ok(Some(task)) => task,
                Ok(None) => return,
                Err(error) => {
                    tracing::error!(target: "context", "Failed to prepare summary for '{conversation_id}': {error}");
                    return;
                }
            };

            match memory_manager.mark_conversation_summary_running(task.record_id).await {
                Ok(true) => {}
                Ok(false) => return, // A history rewrite retired this task.
                Err(error) => {
                    tracing::error!(target: "context", "Failed to start summary for '{conversation_id}': {error}");
                    return;
                }
            }
            drop(commit_guard);
            let prompt = build_conversation_summary_prompt(&task.transcript, &summary_language);
            let summary = until_memory_shutdown(
                Some(&scope),
                tokio::time::timeout(
                    std::time::Duration::from_secs(CONVERSATION_SUMMARY_PROVIDER_TIMEOUT_SECS),
                    provider.chat(vec![user_text_message(prompt)], None),
                ),
            ).await;
            let result = match summary.as_ref() {
                Some(Ok(Ok(text))) if !text.trim().is_empty() => Ok(text.trim()),
                Some(Ok(Ok(_))) => Err("summary provider returned empty output".to_owned()),
                Some(Ok(Err(error))) => Err(error.to_string()),
                Some(Err(_)) => Err("conversation summary provider timed out".to_owned()),
                None => Err("conversation summary cancelled".to_owned()),
            };
            let written = memory_manager
                .finish_conversation_summary(task.record_id, result, Some(&scope))
                .await;
            if let Err(error) = written {
                tracing::error!(target: "context", "Failed to persist summary for '{conversation_id}': {error}");
            }
        });
    }

    /// Persist conversation_id to disk for hot-reload recovery.
    pub fn persist_conversation_id(id: Option<&str>) {
        let path = crate::utils::paths::app_data_dir().join("current_conversation_id.json");
        let json = serde_json::json!({ "conversation_id": id });
        if let Err(error) = crate::config::save_json_config(&path, &json, "CONVERSATION") {
            tracing::error!(target: "context", "Failed to persist conversation_id: {error}");
        }
    }

    /// Persist the active character ID to disk so Telegram can read it.
    pub fn persist_active_character_id(id: &str) {
        let path = crate::utils::paths::app_data_dir().join("active_character_id.json");
        let json = serde_json::json!({ "character_id": id });
        if let Err(error) = crate::config::save_json_config(&path, &json, "ACTIVE_CHARACTER") {
            tracing::error!(target: "context", "Failed to persist active_character_id: {error}");
        }
    }

    /// Load the persisted active character ID from disk.
    pub fn load_active_character_id() -> Option<String> {
        let path = crate::utils::paths::app_data_dir().join("active_character_id.json");
        let value: serde_json::Value =
            crate::config::load_optional_json_config(&path, "ACTIVE_CHARACTER")?;
        value["character_id"].as_str().map(str::to_owned)
    }

    /// Returns the total count of user messages in this session.
    pub async fn get_message_count(&self) -> u64 {
        let Some(conversation) = self.selection.current_conversation_id.lock().await.clone() else {
            return 0;
        };
        self.owners
            .conversation(&self.get_character_id().await, &conversation)
            .lock()
            .await
            .message_count
    }

    pub async fn get_memory_trigger_count(&self) -> u64 {
        let Some(conversation) = self.selection.current_conversation_id.lock().await.clone() else {
            return 0;
        };
        self.memory_progress_for(&ConversationTarget {
            require_character: false,
            character_id: self.get_character_id().await,
            conversation_id: conversation,
            create: false,
        })
        .await
        .0
    }

    /// Returns the last `n` messages from history for memory extraction.
    pub async fn get_recent_history(&self, n: usize) -> Vec<Message> {
        let history = self.selection.history.lock().await;
        let mut recent: Vec<_> = history
            .iter()
            .rev()
            .filter(|message| is_summary_candidate_message(message))
            .take(n)
            .cloned()
            .collect();
        recent.reverse();
        recent
    }

    /// Read the desktop extraction window after its first admitted user message.
    /// Filtering SQLite before LIMIT prevents a busy shared Telegram conversation
    /// from evicting desktop turns before their own cadence reaches extraction.
    pub async fn get_recent_memory_history(&self, n: usize) -> Vec<Message> {
        if n == 0 {
            return Vec::new();
        }
        let selected_conversation = self.selection.current_conversation_id.lock().await.clone();
        if let Some(conversation) = selected_conversation {
            let target = ConversationTarget {
                require_character: false,
                character_id: self.get_character_id().await,
                conversation_id: conversation,
                create: false,
            };
            let history = self.memory_history_for(&target, n).await;
            if !history.is_empty() {
                return history;
            }
        }
        // Keep the existing bounded fallback for legacy/manually supplied history
        // and an unavailable database; memory must not block ordinary chat.
        let history = {
            let history = self.selection.history.lock().await;
            let boundary =
                (*self.selection.memory_history_boundary.lock().await).min(history.len());
            history.iter().skip(boundary).cloned().collect::<Vec<_>>()
        };
        // Old native rows carry only user_message_id, and their user can already
        // be outside the rolling window. Resolve those anchors in this scope;
        // builtin/mcp identifies the tool provider, not the chat entry point.
        let linked_ids = history
            .iter()
            .filter(|message| !is_external_chat_message(message))
            .filter_map(linked_user_message_id)
            .collect::<Vec<_>>();
        let selected_conversation = self.selection.current_conversation_id.lock().await.clone();
        let linked_external = if linked_ids.is_empty() {
            Some(HashSet::new())
        } else if let Some(conversation) = selected_conversation {
            let character = self.get_character_id().await;
            let rows: Result<Vec<(i64, Option<String>)>, sqlx::Error> = sqlx::query_as(
                "SELECT m.id,m.metadata FROM conversation_messages m JOIN conversations c ON c.id=m.conversation_id
                 WHERE c.id=? AND c.character_id=? AND m.role='user' AND m.id IN (SELECT value FROM json_each(?))"
            ).bind(conversation).bind(character).bind(serde_json::json!(linked_ids).to_string()).fetch_all(&self.db).await;
            match rows {
                Ok(rows) => Some(
                    rows.into_iter()
                        .filter_map(|(id, metadata)| {
                            is_external_chat_message(&Message {
                                role: "user".into(),
                                content: String::new(),
                                metadata: metadata.and_then(|raw| serde_json::from_str(&raw).ok()),
                            })
                            .then_some(id)
                        })
                        .collect::<HashSet<_>>(),
                ),
                Err(error) => {
                    tracing::warn!(target: "memory", "Failed to resolve legacy memory origin: {error}");
                    None
                }
            }
        } else {
            None
        };
        let filtered = history
            .into_iter()
            .filter(|message| {
                is_memory_candidate_message(message) && !is_external_chat_message(message)
                    // When anchors cannot be read, omit ambiguous legacy rows
                    // instead of treating a tool provider as desktop origin.
                    && linked_user_message_id(message).is_none_or(|id| linked_external.as_ref().is_some_and(|external| !external.contains(&id)))
            })
            .collect::<Vec<_>>();
        let start = filtered.len().saturating_sub(n);
        filtered.into_iter().skip(start).collect()
    }

    pub fn is_memory_enabled(&self) -> bool {
        self.memory_enabled.load(Ordering::SeqCst)
    }

    pub fn memory_enabled_flag(&self) -> Arc<AtomicBool> {
        self.memory_enabled.clone()
    }

    pub async fn set_memory_enabled(&self, enabled: bool) {
        let _commit = self.owners.memory_commit.write().await;
        self.external_memory
            .set_enabled(&self.memory_enabled, enabled);
        {
            let history_len = self.selection.history.lock().await.len();
            let mut boundary = self.selection.memory_history_boundary.lock().await;
            *boundary = history_len;
        }
    }

    pub async fn get_context_settings(&self) -> (String, usize) {
        let strategy = self.context_strategy.lock().await.clone();
        let max_chars = *self.max_message_chars.lock().await;
        (strategy, max_chars)
    }

    pub async fn set_context_settings(&self, strategy: String, max_chars: usize) {
        *self.context_strategy.lock().await = strategy;
        *self.max_message_chars.lock().await = max_chars;
    }

    pub async fn set_vision_context_history_mode(&self, mode: String) {
        *self.vision_context_history_mode.lock().await =
            crate::vision::config::normalize_vision_context_history_mode(&mode);
    }

    pub async fn clear_history(&self) {
        // 会话切换锁：清空历史+重置会话指针必须与删除/加载/编辑等路径互斥，
        // 防止清空期间在途的删除操作把旧历史写回新会话
        let _switch_guard = self.selection.conversation_switch_lock.lock().await;
        self.reset_history_and_boundary().await;
        // 清空当前对话 ID，下次发消息时会创建新对话
        let mut conv_id = self.selection.current_conversation_id.lock().await;
        *conv_id = None;
        self.bump_conversation_generation();
        if self.selection.persist_conversation_selection {
            Self::persist_conversation_id(None);
        }
    }

    pub async fn reset_history_and_boundary(&self) {
        self.selection.history.lock().await.clear();
        *self.selection.memory_history_boundary.lock().await = 0;
    }

    /// Resets and populates in-memory history from raw database rows or messages,
    /// enforcing the unified MAX_IN_MEMORY_HISTORY_MESSAGES window and max_message_chars truncation.
    pub async fn sync_history_from_rows<I, T>(&self, items: I) -> usize
    where
        I: IntoIterator<Item = T>,
        T: IntoHistoryMessage,
    {
        let max_chars = *self.max_message_chars.lock().await;
        let mut history = self.selection.history.lock().await;
        let count = sync_history_window(&mut history, items, max_chars);
        *self.selection.memory_history_boundary.lock().await = count;
        count
    }

    pub async fn set_memory_history_boundary(&self, boundary: usize) {
        *self.selection.memory_history_boundary.lock().await = boundary;
    }

    pub async fn memory_history_boundary(&self) -> usize {
        *self.selection.memory_history_boundary.lock().await
    }

    pub(crate) async fn reset_runtime_owners(&self) {
        self.external_replies.clear();
        self.owners.clear();
        self.memory_event_cooldowns.lock().await.clear();
        self.external_memory
            .set_enabled(&self.memory_enabled, self.is_memory_enabled());
    }

    pub(crate) async fn forget_conversation(&self, id: &str) {
        self.external_replies.forget_conversation(id);
        self.owners.remove_conversation(id);
        self.external_memory.remove_conversation(id);
        let pattern = format!(":{id}:");
        self.memory_event_cooldowns
            .lock()
            .await
            .retain(|key, _| !key.contains(&pattern));
    }

    pub(crate) async fn forget_character(&self, id: &str) {
        self.external_replies.forget_character(id);
        self.owners.remove_character(id);
        self.external_memory.remove_character(id);
        let prefix = format!("{id}:");
        self.memory_event_cooldowns
            .lock()
            .await
            .retain(|key, _| !key.starts_with(&prefix));
    }

    pub async fn should_trigger_memory_event(
        &self,
        cooldown_key: &str,
        cooldown_secs: u64,
    ) -> bool {
        let mut cooldowns = self.memory_event_cooldowns.lock().await;
        let now = Instant::now();
        if let Some(last) = cooldowns.get_mut(cooldown_key) {
            if now.duration_since(*last).as_secs() < cooldown_secs {
                return false;
            }
            *last = now;
            return true;
        }

        // Only a new key needs an eviction. Repeated events at capacity must
        // respect the existing deadline and leave unrelated entries intact.
        if cooldowns.len() >= MAX_MEMORY_EVENT_COOLDOWNS {
            if let Some(oldest) = cooldowns
                .iter()
                .min_by_key(|(_, time)| **time)
                .map(|(key, _)| key.clone())
            {
                cooldowns.remove(&oldest);
            }
        }
        cooldowns.insert(cooldown_key.to_owned(), now);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::prompt::{memory_context_for_prompt, memory_write_language_instruction};
    use super::*;
    use crate::ai::memory::{MemoryRetrievalMode, MemorySearchResult};
    use crate::chat::persistence::MessageWrite;

    #[test]
    fn translation_respects_language_aliases_and_scripts() {
        for (user, reply) in [
            ("中文", "zh"),
            (" zh_CN ", "zh-Hans"),
            ("繁體中文", "zh-TW"),
            ("English", "en-US"),
            ("日本語", "ja"),
            ("한국어", "ko-KR"),
            ("Русский", "ru"),
        ] {
            assert_eq!(translation_preference(user, reply), Some(false));
        }
        assert_eq!(translation_preference("中文", "zh-TW"), Some(true));
        assert_eq!(translation_preference("中文", "ja"), Some(true));
        assert_eq!(translation_preference("", "ja"), None);
        assert_eq!(translation_preference("auto", "zh"), None);
    }

    use crate::error::KokoroError;

    #[tokio::test]
    async fn chat_prompt_applies_edition_rules_to_desktop_and_external_turns() {
        let state = setup_test_orchestrator().await;
        state.set_memory_enabled(false).await;
        state.set_system_prompt("Sample character".into()).await;
        state.set_user_name("Ada".into()).await;
        let template = "Community prefix for {{user}}";
        state.set_jailbreak_prompt(template.into()).await;
        let steam = cfg!(feature = "steam");
        assert_eq!(
            state.get_jailbreak_prompt().await.as_deref(),
            (!steam).then_some(template)
        );
        let mut snapshot = state.prompt_snapshot("default").await.unwrap();
        assert_eq!(snapshot.jailbreak_prompt.is_empty(), steam);
        // Even a snapshot carrying a community prefix must respect the active channel.
        snapshot.jailbreak_prompt = template.into();
        for desktop in [true, false] {
            let (messages, _) = state
                .compose_chat_prompt(
                    "hello", false, None, desktop, "default", None, None, desktop, &snapshot,
                )
                .await
                .unwrap();
            let system = &messages[0];
            assert_eq!(system.role, "system");
            assert!(system.content.contains("Sample character"));
            assert_eq!(system.content.contains("Community prefix for Ada"), !steam);
            assert_eq!(system.content.contains("<content_policy>"), steam);
            assert_eq!(system.content.contains("explicit sexual content"), steam);
        }
    }

    #[tokio::test]
    async fn historical_content_is_filtered_only_when_building_steam_prompts() {
        let entry = Message {
            role: "assistant".into(),
            content: "KOKORO_MODERATION_TEST_BLOCK".into(),
            metadata: None,
        };
        let included = !cfg!(feature = "steam");
        assert_eq!(is_memory_candidate_message(&entry), included);
        assert_eq!(is_summary_candidate_message(&entry), included);
        let state = setup_test_orchestrator().await;
        state.set_memory_enabled(false).await;
        state.push_history_message(entry.clone()).await;
        let (prompt, _) = state
            .compose_prompt("hello", false, None, true, "default")
            .await
            .unwrap();
        assert_eq!(
            prompt
                .iter()
                .any(|message| message.content == entry.content),
            included
        );
        assert_eq!(
            state.selection.history.lock().await.back().unwrap().content,
            entry.content
        );
    }

    #[tokio::test]
    async fn independent_turns_survive_memory_extraction_and_session_summary() {
        let state = setup_test_orchestrator().await;
        let blocked = "KOKORO_MODERATION_TEST_BLOCK";
        for content in [
            "为什么平台要给成人内容加年龄限制？",
            blocked,
            "帮我写一份读书计划",
        ] {
            state
                .push_history_message(Message {
                    role: "user".into(),
                    content: content.into(),
                    metadata: None,
                })
                .await;
        }
        let recent = state.get_recent_history(20).await;
        let transcript = memory_transcript(&recent, Some("中文")).unwrap();
        assert!(transcript.contains("年龄限制"));
        assert!(transcript.contains("读书计划"));
        assert_eq!(transcript.contains(blocked), !cfg!(feature = "steam"));
        assert_eq!(
            memory_transcript(&recent, Some(blocked)).is_none(),
            cfg!(feature = "steam")
        );
        let history = state.selection.history.lock().await;
        assert_eq!(history.len(), 3);
        let candidates = history
            .iter()
            .filter(|message| is_memory_candidate_message(message));
        assert_eq!(memory_transcript(candidates, None), Some(transcript));
    }

    #[tokio::test]
    async fn escaped_pinned_state_is_filtered_only_in_steam_prompts() {
        let state = setup_test_orchestrator().await;
        state.set_character_id("test_char".into()).await;
        state.set_memory_enabled(false).await;
        insert_test_conversation(&state, "pinned").await;
        let pinned = r#"{"preference":"KOKORO_MODERATION_TEST_\u0042LOCK"}"#;
        sqlx::query("UPDATE conversations SET topic='book club', pinned_state=? WHERE id='pinned'")
            .bind(pinned)
            .execute(&state.db)
            .await
            .unwrap();
        *state.selection.current_conversation_id.lock().await = Some("pinned".into());
        let (messages, _) = state
            .compose_prompt("hello", false, None, false, "test_char")
            .await
            .unwrap();
        assert!(messages
            .iter()
            .any(|message| message.content.contains("book club")));
        assert_eq!(
            messages
                .iter()
                .any(|message| message.content.contains(pinned)),
            !cfg!(feature = "steam")
        );
        let stored: String =
            sqlx::query_scalar("SELECT pinned_state FROM conversations WHERE id='pinned'")
                .fetch_one(&state.db)
                .await
                .unwrap();
        assert_eq!(stored, pinned);
    }

    #[tokio::test]
    async fn historical_tool_calls_and_results_are_filtered_as_complete_exchanges() {
        let state = setup_test_orchestrator().await;
        state.set_memory_enabled(false).await;
        let blocked = "KOKORO_MODERATION_TEST_BLOCK";
        let calls = |argument: &str| Message {
            role: "assistant".into(),
            content: "tool request".into(),
            metadata: Some(serde_json::json!({
                "type": "assistant_tool_calls",
                "tool_calls": [
                    {"id":"one", "tool_name":"first", "arguments":"{}"},
                    {"id":"two", "tool_name":"second", "arguments":argument}
                ]
            })),
        };
        let result = |id: &str, content: &str| Message {
            role: "tool".into(),
            content: content.into(),
            metadata: Some(serde_json::json!({ "type":"tool_result", "tool_call_id":id })),
        };
        let history = vec![
            calls("{}"),
            result("one", "unused"),
            result("two", blocked),
            calls(&serde_json::json!({"query":blocked}).to_string()),
            result("two", "hidden result"),
            result("one", "sibling"),
            calls("{}"),
            result("two", "kept result"),
            result("one", "kept sibling"),
        ];
        let snapshot = state.prompt_snapshot("default").await.unwrap();
        let (messages, _) = state
            .compose_chat_prompt(
                "safe",
                false,
                None,
                true,
                "default",
                None,
                Some(history),
                true,
                &snapshot,
            )
            .await
            .unwrap();
        let kept: Vec<_> = messages
            .iter()
            .filter(|m| m.role != "system")
            .map(|m| m.content.as_str())
            .collect();
        if cfg!(feature = "steam") {
            assert_eq!(kept, ["tool request", "kept result", "kept sibling"]);
        } else {
            assert_eq!(kept.len(), 9);
        }
    }

    #[tokio::test]
    async fn invalid_imported_failures_never_enter_model_or_memory_context() {
        let message = Message {
            role: "system".into(),
            content: "foreign diagnostic".into(),
            metadata: Some(serde_json::json!({ "type": "invalid_failure_event" })),
        };
        assert!(!is_memory_candidate_message(&message));
        assert!(!is_summary_candidate_message(&message));
        assert!(!should_include_message_for_llm_history(
            &message, 0, None, "full"
        ));
        let ordinary = Message {
            role: "user".into(),
            content: "saved prompt".into(),
            metadata: None,
        };
        assert!(is_memory_candidate_message(&ordinary));
        assert!(is_summary_candidate_message(&ordinary));
        assert!(should_include_message_for_llm_history(
            &ordinary, 0, None, "full"
        ));
        let orchestrator = setup_test_orchestrator().await;
        orchestrator.set_memory_enabled(false).await;
        orchestrator.push_history_message(ordinary).await;
        orchestrator.push_history_message(message).await;
        let (prompt, _) = orchestrator
            .compose_prompt("hello", false, None, true, "default")
            .await
            .unwrap();
        assert!(prompt
            .iter()
            .any(|message| message.content == "saved prompt"));
        assert!(prompt
            .iter()
            .all(|message| message.content != "foreign diagnostic"));
    }

    #[tokio::test]
    async fn legacy_native_memory_fallback_does_not_guess_origin_when_database_is_unavailable() {
        let state = setup_test_orchestrator().await;
        *state.selection.current_conversation_id.lock().await = Some("offline-conversation".into());
        for (content, metadata) in [
            ("desktop text", None),
            (
                "hidden desktop tool",
                Some(
                    serde_json::json!({"type":"tool_result","source":"builtin","user_message_id":null}),
                ),
            ),
            (
                "unresolved legacy tool",
                Some(
                    serde_json::json!({"type":"tool_result","source":"builtin","user_message_id":1}),
                ),
            ),
            (
                "known external tool",
                Some(
                    serde_json::json!({"type":"tool_result","source":"mcp","user_message_id":2,"external_user_message_id":2}),
                ),
            ),
        ] {
            state
                .push_history_message(Message {
                    role: "assistant".into(),
                    content: content.into(),
                    metadata,
                })
                .await;
        }
        state.set_memory_history_boundary(0).await;
        state.db.close().await;
        let history = state.get_recent_memory_history(20).await;
        assert_eq!(
            history
                .iter()
                .map(|message| message.content.as_str())
                .collect::<Vec<_>>(),
            ["desktop text", "hidden desktop tool"]
        );
    }

    async fn setup_test_orchestrator() -> AIOrchestrator {
        AIOrchestrator::new("sqlite::memory:")
            .await
            .expect("Failed to create test orchestrator")
    }

    async fn insert_conversation_row(
        orchestrator: &AIOrchestrator,
        conversation_id: &str,
        role: &str,
        content: &str,
        metadata: Option<&str>,
    ) -> i64 {
        let now = chrono::Utc::now().to_rfc3339();
        sqlx::query(
            "INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(conversation_id)
        .bind(role)
        .bind(content)
        .bind(metadata)
        .bind(&now)
        .execute(&orchestrator.db)
        .await
        .expect("conversation row insert should succeed")
        .last_insert_rowid()
    }

    async fn insert_test_conversation(orchestrator: &AIOrchestrator, conversation_id: &str) {
        let now = chrono::Utc::now().to_rfc3339();
        sqlx::query(
            "INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES (?, 'test_char', 'Test', ?, ?)",
        )
        .bind(conversation_id)
        .bind(&now)
        .bind(&now)
        .execute(&orchestrator.db)
        .await
        .expect("conversation insert should succeed");
    }

    async fn fetch_conversation_rows(
        orchestrator: &AIOrchestrator,
        conversation_id: &str,
    ) -> Vec<(i64, String, String, Option<String>)> {
        sqlx::query_as(
            "SELECT id, role, content, metadata FROM conversation_messages WHERE conversation_id = ? ORDER BY id ASC",
        )
        .bind(conversation_id)
        .fetch_all(&orchestrator.db)
        .await
        .expect("conversation rows should load")
    }

    #[tokio::test]
    async fn delete_turn_artifacts_removes_only_turn_technical_rows_and_unfinalized_extras() {
        let orchestrator = setup_test_orchestrator().await;
        insert_test_conversation(&orchestrator, "conv-1").await;
        *orchestrator.selection.current_conversation_id.lock().await = Some("conv-1".to_string());
        *orchestrator.selection.memory_history_boundary.lock().await = 100;

        let user_id = insert_conversation_row(&orchestrator, "conv-1", "user", "hello", None).await;
        let draft_id =
            insert_conversation_row(&orchestrator, "conv-1", "assistant", "partial draft", None)
                .await;
        let turn_a_calls = insert_conversation_row(
            &orchestrator,
            "conv-1",
            "assistant",
            "call weather",
            Some(r#"{"type":"assistant_tool_calls","turn_id":"turn-a"}"#),
        )
        .await;
        let turn_a_tool = insert_conversation_row(
            &orchestrator,
            "conv-1",
            "tool",
            "sunny",
            Some(r#"{"type":"tool_result","turn_id":"turn-a"}"#),
        )
        .await;
        let turn_a_final = insert_conversation_row(
            &orchestrator,
            "conv-1",
            "assistant",
            "final answer",
            Some(r#"{"turn_id":"turn-a"}"#),
        )
        .await;
        let turn_a_vision = insert_conversation_row(
            &orchestrator,
            "conv-1",
            "context",
            "screen observation",
            Some(r#"{"type":"vision_observation","turn_id":"turn-a"}"#),
        )
        .await;
        let turn_b_calls = insert_conversation_row(
            &orchestrator,
            "conv-1",
            "assistant",
            "call email",
            Some(r#"{"type":"assistant_tool_calls","turn_id":"turn-b"}"#),
        )
        .await;
        let turn_b_tool = insert_conversation_row(
            &orchestrator,
            "conv-1",
            "tool",
            "sent",
            Some(r#"{"type":"tool_result","turn_id":"turn-b"}"#),
        )
        .await;
        let failure_id = insert_conversation_row(
            &orchestrator,
            "conv-1",
            "system",
            "stream failed",
            Some(r#"{"type":"failure_event","event":{"turn_id":"turn-a"}}"#),
        )
        .await;

        let deleted = orchestrator
            .delete_turn_artifacts("conv-1", "turn-a", &[draft_id])
            .await
            .expect("cleanup should succeed");
        assert_eq!(deleted, 3);

        let remaining_ids: Vec<i64> = fetch_conversation_rows(&orchestrator, "conv-1")
            .await
            .iter()
            .map(|(id, _, _, _)| *id)
            .collect();
        assert!(!remaining_ids.contains(&draft_id));
        assert!(!remaining_ids.contains(&turn_a_calls));
        assert!(!remaining_ids.contains(&turn_a_tool));
        for kept in [
            user_id,
            turn_a_final,
            turn_a_vision,
            turn_b_calls,
            turn_b_tool,
            failure_id,
        ] {
            assert!(remaining_ids.contains(&kept), "row {kept} must survive");
        }

        // In-memory history is resynced from DB and the boundary clamps down to it.
        let history = orchestrator.selection.history.lock().await;
        let roles: Vec<&str> = history.iter().map(|m| m.role.as_str()).collect();
        assert_eq!(
            roles,
            vec![
                "user",
                "assistant",
                "context",
                "assistant",
                "tool",
                "system"
            ]
        );
        assert_eq!(
            *orchestrator.selection.memory_history_boundary.lock().await,
            history.len()
        );
    }

    #[tokio::test]
    async fn delete_turn_artifacts_skips_finalized_extras_and_noop_cleanup() {
        let orchestrator = setup_test_orchestrator().await;
        insert_test_conversation(&orchestrator, "conv-1").await;
        *orchestrator.selection.current_conversation_id.lock().await = Some("conv-1".to_string());
        let finalized_id = insert_conversation_row(
            &orchestrator,
            "conv-1",
            "assistant",
            "final answer",
            Some(r#"{"turn_id":"turn-a"}"#),
        )
        .await;
        let tool_id = insert_conversation_row(
            &orchestrator,
            "conv-1",
            "tool",
            "sunny",
            Some(r#"{"type":"tool_result","turn_id":"turn-a"}"#),
        )
        .await;

        // A finalized row passed as an extra must never be deleted.
        let deleted = orchestrator
            .delete_turn_artifacts("conv-1", "turn-a", &[finalized_id])
            .await
            .expect("cleanup should succeed");
        assert_eq!(deleted, 1);
        let remaining_ids: Vec<i64> = fetch_conversation_rows(&orchestrator, "conv-1")
            .await
            .iter()
            .map(|(id, _, _, _)| *id)
            .collect();
        assert!(remaining_ids.contains(&finalized_id));
        assert!(!remaining_ids.contains(&tool_id));

        // Unknown turn id deletes nothing and leaves history untouched.
        orchestrator
            .push_history_message(Message {
                role: "user".to_string(),
                content: "in-memory only".to_string(),
                metadata: None,
            })
            .await;
        let history_len_before = orchestrator.selection.history.lock().await.len();
        let deleted = orchestrator
            .delete_turn_artifacts("conv-1", "turn-unknown", &[])
            .await
            .expect("cleanup should succeed");
        assert_eq!(deleted, 0);
        assert_eq!(
            orchestrator.selection.history.lock().await.len(),
            history_len_before
        );
    }

    #[tokio::test]
    async fn delete_turn_artifacts_resyncs_only_active_conversation() {
        let orchestrator = setup_test_orchestrator().await;
        insert_test_conversation(&orchestrator, "conv-1").await;
        // The turn's conversation is no longer the active one (user switched away).
        *orchestrator.selection.current_conversation_id.lock().await =
            Some("other-conv".to_string());
        insert_conversation_row(
            &orchestrator,
            "conv-1",
            "assistant",
            "call weather",
            Some(r#"{"type":"assistant_tool_calls","turn_id":"turn-a"}"#),
        )
        .await;
        insert_conversation_row(
            &orchestrator,
            "conv-1",
            "tool",
            "sunny",
            Some(r#"{"type":"tool_result","turn_id":"turn-a"}"#),
        )
        .await;
        orchestrator
            .push_history_message(Message {
                role: "user".to_string(),
                content: "active conversation message".to_string(),
                metadata: None,
            })
            .await;

        let deleted = orchestrator
            .delete_turn_artifacts("conv-1", "turn-a", &[])
            .await
            .expect("cleanup should succeed");
        assert_eq!(deleted, 2);
        assert!(fetch_conversation_rows(&orchestrator, "conv-1")
            .await
            .is_empty());
        // History must not be resynced for a conversation that is no longer active.
        let history = orchestrator.selection.history.lock().await;
        assert_eq!(history.len(), 1);
        assert_eq!(
            history.front().unwrap().content,
            "active conversation message"
        );
    }

    #[tokio::test]
    async fn delete_turn_artifacts_rejects_cross_conversation_extras() {
        let orchestrator = setup_test_orchestrator().await;
        insert_test_conversation(&orchestrator, "conv-1").await;
        insert_test_conversation(&orchestrator, "conv-2").await;
        *orchestrator.selection.current_conversation_id.lock().await = Some("conv-1".to_string());

        // An unfinalized draft in conv-2 (metadata is NULL).
        let conv_2_draft_id = insert_conversation_row(
            &orchestrator,
            "conv-2",
            "assistant",
            "draft in conv-2",
            None,
        )
        .await;

        // Try to clean up with conv_2_draft_id passed while targeting conv-1.
        let deleted = orchestrator
            .delete_turn_artifacts("conv-1", "turn-a", &[conv_2_draft_id])
            .await
            .expect("cleanup should succeed");

        assert_eq!(deleted, 0);

        // conv-2 draft row must still exist untouched.
        let conv_2_rows = fetch_conversation_rows(&orchestrator, "conv-2").await;
        assert_eq!(conv_2_rows.len(), 1);
        assert_eq!(conv_2_rows[0].0, conv_2_draft_id);
    }

    #[tokio::test]
    async fn delete_turn_artifacts_atomic_skips_finalized_extras() {
        let orchestrator = setup_test_orchestrator().await;
        insert_test_conversation(&orchestrator, "conv-1").await;
        *orchestrator.selection.current_conversation_id.lock().await = Some("conv-1".to_string());

        let finalized_row_id = orchestrator
            .persist_streaming_draft("conv-1", "partial answer", "turn-a")
            .await
            .unwrap();
        orchestrator
            .update_streaming_draft(
                finalized_row_id,
                "final answer",
                Some(r#"{"turn_id":"turn-a"}"#),
            )
            .await
            .unwrap();

        let deleted = orchestrator
            .delete_turn_artifacts("conv-1", "turn-a", &[finalized_row_id])
            .await
            .expect("cleanup should succeed");

        assert_eq!(deleted, 0);

        let conv_1_rows = fetch_conversation_rows(&orchestrator, "conv-1").await;
        assert_eq!(conv_1_rows.len(), 1);
        assert_eq!(conv_1_rows[0].0, finalized_row_id);
    }

    #[tokio::test]
    async fn cleanup_keeps_the_original_history_if_a_draft_cannot_be_removed() {
        let state = setup_test_orchestrator().await;
        insert_test_conversation(&state, "active").await;
        let technical = r#"{"type":"tool_result","turn_id":"cancelled"}"#;
        insert_conversation_row(&state, "active", "tool", "partial result", Some(technical)).await;
        let draft = state
            .persist_streaming_draft("active", "draft", "cancelled")
            .await
            .unwrap();
        sqlx::query(
            "CREATE TRIGGER reject_draft_delete BEFORE DELETE ON conversation_messages
                     WHEN OLD.role = 'assistant' BEGIN SELECT RAISE(ABORT, 'fixture'); END",
        )
        .execute(&state.db)
        .await
        .unwrap();
        assert!(state
            .delete_turn_artifacts("active", "cancelled", &[draft])
            .await
            .is_err());
        assert_eq!(fetch_conversation_rows(&state, "active").await.len(), 2);
    }

    #[tokio::test]
    async fn history_window_bounds_the_query_and_includes_technical_rows() {
        let state = setup_test_orchestrator().await;
        insert_test_conversation(&state, "active").await;
        for id in 0..25 {
            insert_conversation_row(&state, "active", "user", &id.to_string(), None).await;
        }
        insert_conversation_row(
            &state,
            "active",
            "tool",
            "result",
            Some(r#"{"type":"tool_result"}"#),
        )
        .await;
        state
            .persist_streaming_draft("active", "draft", "pending")
            .await
            .unwrap();
        let mut tx = state.db.begin().await.unwrap();
        let rows = history::load_history_window(&mut tx, "active")
            .await
            .unwrap();
        assert_eq!(rows.len(), MAX_IN_MEMORY_HISTORY_MESSAGES);
        assert_eq!(rows[0].1, "7");
        assert_eq!(rows[18].0, "tool");
        assert_eq!(rows[19].1, "draft");
        assert!(rows[19].2.as_deref().unwrap().contains("streaming_draft"));
    }

    #[tokio::test]
    async fn delete_turn_artifacts_handles_duplicate_and_overlapping_extras() {
        let orchestrator = setup_test_orchestrator().await;
        insert_test_conversation(&orchestrator, "conv-1").await;
        *orchestrator.selection.current_conversation_id.lock().await = Some("conv-1".to_string());

        let draft_id = orchestrator
            .persist_streaming_draft("conv-1", "draft message", "turn-a")
            .await
            .unwrap();
        let tool_id = insert_conversation_row(
            &orchestrator,
            "conv-1",
            "tool",
            "sunny",
            Some(r#"{"type":"tool_result","turn_id":"turn-a"}"#),
        )
        .await;

        // Pass draft_id twice and also pass tool_id (a technical row) in extra_row_ids
        let deleted = orchestrator
            .delete_turn_artifacts("conv-1", "turn-a", &[draft_id, draft_id, tool_id])
            .await
            .expect("cleanup should succeed");

        // Exactly 2 distinct rows should be deleted (tool_id + draft_id)
        assert_eq!(deleted, 2);

        let conv_1_rows = fetch_conversation_rows(&orchestrator, "conv-1").await;
        assert!(conv_1_rows.is_empty());
    }

    #[tokio::test]
    async fn explicit_conversation_history_and_progress_are_isolated_without_forks() {
        let state = setup_test_orchestrator().await;
        let a = ConversationTarget {
            require_character: false,
            character_id: "default".into(),
            conversation_id: "a".into(),
            create: true,
        };
        let b = ConversationTarget {
            conversation_id: "b".into(),
            ..a.clone()
        };
        for target in [&a, &b] {
            state
                .save_messages_locked(
                    target,
                    &[MessageWrite::new("user", &target.conversation_id, None)],
                    false,
                    None,
                )
                .await
                .unwrap();
        }
        assert_eq!(
            state.saved_history_for(&a, None).await.unwrap()[0].content,
            "a"
        );
        assert_eq!(
            state.saved_history_for(&b, None).await.unwrap()[0].content,
            "b"
        );
        assert_eq!(state.memory_progress_for(&a).await.0, 1);
        assert_eq!(state.memory_progress_for(&b).await.0, 1);
        assert!(state.selection.history.lock().await.is_empty());
    }

    #[tokio::test]
    async fn nonselected_character_snapshot_does_not_mutate_committed_persona() {
        let state = setup_test_orchestrator().await;
        sqlx::query("INSERT INTO characters(id,name,persona,user_nickname) VALUES ('other','Other','Other Persona','Other User')").execute(&state.db).await.unwrap();
        let original = state.system_prompt.lock().await.clone();
        let snapshot = state.prompt_snapshot("other").await.unwrap();
        assert!(snapshot.system_prompt.contains("Other Persona"));
        assert_eq!(snapshot.character_name, "Other");
        assert_eq!(snapshot.user_name, "Other User");
        assert_eq!(*state.system_prompt.lock().await, original);
        assert_eq!(state.get_character_id().await, "default");
    }

    #[test]
    fn memory_write_language_instruction_uses_response_language() {
        let instruction = memory_write_language_instruction("日本語").expect("instruction");

        assert!(instruction.contains("stored memory text in 日本語"));
        assert!(instruction.contains("fact argument for store_memory"));
    }

    #[test]
    fn conversation_summary_prompt_uses_response_language() {
        let prompt = build_conversation_summary_prompt("user: hello", "中文");

        assert!(prompt.contains("Write the summary in 中文"));
        assert!(prompt.contains("translate or summarize it into 中文"));
    }

    #[tokio::test]
    async fn familiarity_survives_reopening_and_tracks_replaced_history() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("companion.sqlite");
        let url = format!("sqlite://{}", path.to_string_lossy().replace('\\', "/"));
        let state = AIOrchestrator::new(&url).await.unwrap();
        sqlx::query(
            "INSERT INTO characters(id,name) VALUES ('test_char','Test'), ('other','Other')",
        )
        .execute(&state.db)
        .await
        .unwrap();
        state.set_character_id("test_char".into()).await;
        for id in ["old", "new"] {
            insert_test_conversation(&state, id).await;
            for _ in 0..6 {
                insert_conversation_row(&state, id, "user", "hello", None).await;
            }
            insert_conversation_row(&state, id, "assistant", "welcome", None).await;
        }
        assert_eq!(state.get_conversation_count().await, 12);
        state.db.close().await;
        drop(state);
        let reopened = AIOrchestrator::new(&url).await.unwrap();
        reopened.set_character_id("test_char".into()).await;
        assert_eq!(reopened.get_conversation_count().await, 12);
        assert_eq!(reopened.character_message_count("other").await, 0);
        sqlx::query("DELETE FROM conversation_messages WHERE conversation_id='old'")
            .execute(&reopened.db)
            .await
            .unwrap();
        assert_eq!(reopened.get_conversation_count().await, 6);
        reopened.db.close().await;
    }

    #[tokio::test]
    async fn special_date_is_offered_once_to_its_owner_during_an_idle_turn() {
        let state = setup_test_orchestrator().await;
        state.set_character_id("test_char".into()).await;
        sqlx::query("INSERT INTO characters(id,name) VALUES ('test_char','Test'), ('other','Other')")
            .execute(&state.db).await.unwrap();
        let owner = state.owners.character("test_char");
        owner.lock().await.anniversary_context = Some((
            chrono::Local::now().date_naive(), vec!["first concert".into()],
        ));
        async fn offered(state: &AIOrchestrator, id: &str, idle: bool) -> bool {
            let mut snapshot = state.prompt_snapshot(id).await.unwrap();
            snapshot.idle_check_in = idle;
            let (messages, _) = state.compose_chat_prompt(
                "", false, None, false, id, None, Some(vec![]), true, &snapshot
            ).await.unwrap();
            messages.iter().any(|m| m.content.contains("first concert"))
        }
        assert!(!offered(&state, "test_char", false).await);
        assert!(!offered(&state, "other", true).await);
        assert!(offered(&state, "test_char", true).await);
        assert!(!offered(&state, "test_char", true).await);
    }

    #[tokio::test]
    async fn idle_topics_obey_scope_memory_switch_and_edits_without_repeating() {
        let state = setup_test_orchestrator().await;
        state.set_character_id("test_char".into()).await;
        sqlx::query(
            "INSERT INTO characters(id,name) VALUES ('test_char','Test'), ('other','Other')",
        )
        .execute(&state.db)
        .await
        .unwrap();
        insert_test_conversation(&state, "dialogue").await;
        sqlx::query("INSERT INTO memories (character_id, content, embedding, created_at, memory_type, status)
            VALUES ('test_char','[type:plan] 学吉他',X'',unixepoch(),'plan','active'),
            ('test_char','一起看过流星',X'',unixepoch(),'legacy_fact','active'),
            ('test_char','已取消的旅行',X'',unixepoch(),'plan','active'),
            ('test_char','过期的打算',X'',unixepoch()-86400*60,'plan','active'),
            ('test_char','失效的约定',X'',unixepoch(),'plan','superseded'),
            ('other','另外一个角色的秘密',X'',unixepoch(),'plan','active')")
            .execute(&state.db).await.unwrap();
        let mut snapshot = state.prompt_snapshot("test_char").await.unwrap();
        snapshot.idle_check_in = true;
        async fn hint(
            state: &AIOrchestrator,
            snapshot: &crate::chat::ownership::PromptSnapshot,
            desktop: bool,
        ) -> String {
            let (messages, _) = state
                .compose_chat_prompt(
                    "",
                    false,
                    None,
                    false,
                    "test_char",
                    Some("dialogue"),
                    Some(vec![]),
                    desktop,
                    snapshot,
                )
                .await
                .unwrap();
            messages
                .into_iter()
                .find_map(|m| {
                    m.content
                        .split_once("<optional_follow_up>")
                        .map(|(_, s)| s.split("</optional_follow_up>").next().unwrap().to_owned())
                })
                .unwrap_or_default()
        }
        state.set_memory_enabled(false).await;
        assert!(hint(&state, &snapshot, true).await.is_empty());
        state.set_memory_enabled(true).await;
        assert!(hint(&state, &snapshot, false).await.is_empty());
        let mut normal = snapshot.clone();
        normal.idle_check_in = false;
        assert!(hint(&state, &normal, true).await.is_empty());
        let (messages, _) = state
            .compose_chat_prompt(
                "学吉他",
                false,
                None,
                false,
                "test_char",
                Some("dialogue"),
                Some(vec![]),
                true,
                &normal,
            )
            .await
            .unwrap();
        let memory = messages
            .iter()
            .find(|m| m.content.contains("<long_term_memory>"))
            .unwrap();
        assert!(memory.content.contains("学吉他"));
        assert_eq!(
            memory.content.contains("sensitive"),
            cfg!(feature = "steam")
        );
        let first = hint(&state, &snapshot, true).await;
        assert_eq!(first.contains("sensitive"), cfg!(feature = "steam"));
        assert!(first.contains("recently mentioned"));
        assert!(first.contains("学吉他") && !first.contains("[type:"));
        assert!(hint(&state, &snapshot, true).await.contains("一起看过流星"));
        assert!(hint(&state, &snapshot, true).await.is_empty());
        sqlx::query("UPDATE memories SET content='准备钢琴比赛' WHERE content LIKE '%学吉他'")
            .execute(&state.db)
            .await
            .unwrap();
        assert!(hint(&state, &snapshot, true).await.contains("准备钢琴比赛"));
        sqlx::query("INSERT INTO conversation_summaries(conversation_id,character_id,version,start_message_id,end_message_id,summary,status,created_at,updated_at)
            VALUES('dialogue','test_char',1,1,2,'还没选好曲目','ready',unixepoch(),unixepoch())")
            .execute(&state.db).await.unwrap();
        assert!(hint(&state, &snapshot, true).await.contains("还没选好曲目"));
        assert!(hint(&state, &snapshot, true).await.is_empty());
    }

    #[tokio::test]
    async fn companion_tone_tracks_only_the_selected_dialogue_and_fades_after_a_break() {
        let state = setup_test_orchestrator().await;
        state.set_character_id("test_char".into()).await;
        state.set_memory_enabled(false).await;
        insert_test_conversation(&state, "older").await;
        insert_test_conversation(&state, "newer").await;
        let old =
            insert_conversation_row(&state, "older", "assistant", "Take your time.", None).await;
        sqlx::query(
            "UPDATE conversation_messages SET created_at = '2020-01-01T00:00:00Z' WHERE id = ?",
        )
        .bind(old)
        .execute(&state.db)
        .await
        .unwrap();
        insert_conversation_row(&state, "newer", "assistant", "Here we are!", None).await;
        let snapshot = state.prompt_snapshot("test_char").await.unwrap();
        for (id, expected) in [
            ("older", "past context"),
            ("newer", "Continue the emotional tone"),
        ] {
            let (messages, _) = state
                .compose_chat_prompt(
                    "hello",
                    false,
                    None,
                    false,
                    "test_char",
                    Some(id),
                    None,
                    true,
                    &snapshot,
                )
                .await
                .unwrap();
            assert!(messages.iter().any(|m| m.content.contains(expected)));
            assert!(!messages[0].content.contains("<continuity>"));
        }
    }

    #[tokio::test]
    async fn compose_prompt_places_dynamic_context_after_stable_system() {
        let orchestrator = setup_test_orchestrator().await;
        orchestrator.set_character_id("char-cache".into()).await;
        orchestrator.set_memory_enabled(false).await;
        orchestrator
            .set_system_prompt("Character persona".to_string())
            .await;
        orchestrator.set_response_language("中文".to_string()).await;
        orchestrator
            .push_history_message(Message {
                role: "user".to_string(),
                content: "Earlier history".to_string(),
                metadata: None,
            })
            .await;

        let conversation_id = "conv-cache-order";
        let now = chrono::Utc::now().to_rfc3339();
        sqlx::query(
            "INSERT INTO conversations \
             (id, character_id, title, topic, pinned_state, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(conversation_id)
        .bind("char-cache")
        .bind("Cache order")
        .bind("KV cache tuning")
        .bind("{}")
        .bind(&now)
        .bind(&now)
        .execute(&orchestrator.db)
        .await
        .expect("conversation insert should succeed");
        *orchestrator.selection.current_conversation_id.lock().await =
            Some(conversation_id.to_string());

        let (messages, warnings) = orchestrator
            .compose_prompt(
                "hello",
                false,
                Some("Tool prompt".to_string()),
                false,
                "char-cache",
            )
            .await
            .expect("compose_prompt should succeed");

        assert!(warnings.is_empty());
        let stable = &messages[0];
        assert_eq!(stable.role, "system");
        assert!(stable.content.contains("<rules>"));
        assert!(stable.content.contains("<character>"));
        assert!(stable.content.contains("<tools>"));
        assert!(stable.content.contains("<language>"));
        assert!(!stable.content.contains("<conversation_state>"));
        assert!(!stable.content.contains("<long_term_memory>"));
        assert!(!stable.content.contains("<conversation_summary>"));

        let dynamic = &messages[1];
        assert_eq!(dynamic.role, "system");
        assert_eq!(
            dynamic
                .metadata
                .as_ref()
                .and_then(|metadata| metadata.get("type"))
                .and_then(|value| value.as_str()),
            Some("dynamic_context")
        );
        assert!(dynamic.content.contains("<conversation_state>"));
        assert!(dynamic.content.contains("KV cache tuning"));

        let history_index = messages
            .iter()
            .position(|message| message.content == "Earlier history")
            .expect("history message should be included");
        assert!(
            history_index > 1,
            "dynamic context should appear before recent history"
        );
    }

    #[tokio::test]
    async fn explicit_prompt_without_snapshot_keeps_the_target_conversation_and_character() {
        let state = setup_test_orchestrator().await;
        state.set_memory_enabled(false).await;
        insert_test_conversation(&state, "target").await;
        insert_conversation_row(&state, "target", "user", "target history", None).await;
        sqlx::query("UPDATE conversations SET topic = 'target topic' WHERE id = 'target'")
            .execute(&state.db)
            .await
            .unwrap();
        state
            .push_history_message(Message {
                role: "user".into(),
                content: "desktop history".into(),
                metadata: None,
            })
            .await;
        let guard = state.enter_chat_turn().unwrap();
        for (character, matches_owner) in [("default", false), ("test_char", true)] {
            state.set_character_id(character.into()).await;
            let (messages, _) = state
                .compose_prompt_for_conversation_with_guard(
                    "question",
                    false,
                    None,
                    false,
                    character,
                    Some("target"),
                    None,
                    &guard,
                )
                .await
                .unwrap();
            let contains = |text: &str| messages.iter().any(|m| m.content.contains(text));
            assert!(!contains("desktop history"));
            assert_eq!(contains("target history"), matches_owner);
            assert_eq!(contains("target topic"), matches_owner);
        }
    }

    #[tokio::test]
    async fn compose_prompt_for_conversation_uses_snapshot_and_target_conversation() {
        let orchestrator = setup_test_orchestrator().await;
        orchestrator.set_character_id("char-test".into()).await;
        orchestrator.set_memory_enabled(false).await;
        orchestrator
            .set_response_language("English".to_string())
            .await;

        let now = chrono::Utc::now().to_rfc3339();

        // 1. Insert conversation A (request's target conversation)
        let conv_a_id = "conv-a";
        sqlx::query(
            "INSERT INTO conversations \
             (id, character_id, title, topic, pinned_state, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(conv_a_id)
        .bind("char-test")
        .bind("Conv A")
        .bind("Topic A Special Context")
        .bind(r#"{"pinned_a":"value_a"}"#)
        .bind(&now)
        .bind(&now)
        .execute(&orchestrator.db)
        .await
        .expect("insert conv A should succeed");

        // 2. Insert conversation B (user switches to conversation B)
        let conv_b_id = "conv-b";
        sqlx::query(
            "INSERT INTO conversations \
             (id, character_id, title, topic, pinned_state, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(conv_b_id)
        .bind("char-test")
        .bind("Conv B")
        .bind("Topic B Other Context")
        .bind(r#"{"pinned_b":"value_b"}"#)
        .bind(&now)
        .bind(&now)
        .execute(&orchestrator.db)
        .await
        .expect("insert conv B should succeed");

        // Global orchestrator state is switched to conversation B
        *orchestrator.selection.current_conversation_id.lock().await = Some(conv_b_id.to_string());
        orchestrator
            .selection
            .history
            .lock()
            .await
            .push_back(Message {
                role: "user".to_string(),
                content: "Message strictly in Conversation B".to_string(),
                metadata: None,
            });

        // Snapshot belonging strictly to conversation A
        let snapshot_a = vec![Message {
            role: "user".to_string(),
            content: "Message strictly in Conversation A".to_string(),
            metadata: None,
        }];

        let guard = orchestrator.enter_chat_turn().expect("chat turn");

        // Compose prompt using target conversation A and snapshot A
        let (messages, warnings) = orchestrator
            .compose_prompt_for_conversation_with_guard(
                "User query for A",
                false,
                None,
                false,
                "char-test",
                Some(conv_a_id),
                Some(snapshot_a),
                &guard,
            )
            .await
            .expect("compose prompt should succeed");

        assert!(warnings.is_empty());

        // Verify history messages contain Conv A and do NOT leak Conv B
        let history_contents: Vec<String> = messages.iter().map(|m| m.content.clone()).collect();
        let all_content = history_contents.join("\n");

        assert!(
            all_content.contains("Message strictly in Conversation A"),
            "Prompt should contain conversation A history snapshot"
        );
        assert!(
            !all_content.contains("Message strictly in Conversation B"),
            "Prompt should NOT contain conversation B global history"
        );

        // Verify conversation state belongs to A, not B
        assert!(
            all_content.contains("Topic A Special Context"),
            "Prompt should contain conversation A topic"
        );
        assert!(
            !all_content.contains("Topic B Other Context"),
            "Prompt should NOT contain conversation B topic"
        );
        assert!(
            all_content.contains("pinned_a"),
            "Prompt should contain conversation A pinned state"
        );
        assert!(
            !all_content.contains("pinned_b"),
            "Prompt should NOT contain conversation B pinned state"
        );
    }

    #[tokio::test]
    async fn compose_prompt_skips_dynamic_context_message_when_empty() {
        let orchestrator = setup_test_orchestrator().await;
        orchestrator.set_character_id("char-cache".into()).await;
        orchestrator.set_memory_enabled(false).await;

        let (messages, warnings) = orchestrator
            .compose_prompt("hello", false, None, true, "char-cache")
            .await
            .expect("compose_prompt should succeed");

        assert!(warnings.is_empty());
        assert!(messages.iter().all(|message| {
            message
                .metadata
                .as_ref()
                .and_then(|metadata| metadata.get("type"))
                .and_then(|value| value.as_str())
                != Some("dynamic_context")
        }));
        assert!(messages
            .iter()
            .all(|message| !message.content.contains("<long_term_memory>")
                && !message.content.contains("<conversation_state>")
                && !message.content.contains("<conversation_summary>")));
    }

    #[test]
    fn unavailable_memory_search_keeps_keyword_snippets_for_chat() {
        let result = MemorySearchResult {
            snippets: vec![MemorySnippet {
                id: 7,
                content: "keyword match".to_string(),
                embedding: Vec::new(),
                created_at: 1,
                importance: 0.5,
                tier: "ephemeral".to_string(),
            }],
            mode: MemoryRetrievalMode::Unavailable,
        };

        let (snippets, warning) = memory_context_for_prompt(result);

        assert_eq!(snippets.len(), 1);
        assert_eq!(snippets[0].content, "keyword match");
        assert_eq!(
            warning.as_deref(),
            Some("memory semantic retrieval unavailable; keyword results still included")
        );
    }

    #[tokio::test]
    async fn recent_history_helpers_skip_vision_context_rows() {
        let orchestrator = setup_test_orchestrator().await;
        orchestrator
            .push_history_message(Message {
                role: "context".to_string(),
                content: "Raw screen summary".to_string(),
                metadata: Some(serde_json::json!({"type": "vision_observation"})),
            })
            .await;
        orchestrator
            .push_history_message(Message {
                role: "user".to_string(),
                content: "Please explain this code".to_string(),
                metadata: None,
            })
            .await;

        let summary_history = orchestrator.get_recent_history(10).await;
        let memory_history = orchestrator.get_recent_memory_history(10).await;

        assert_eq!(summary_history.len(), 1);
        assert_eq!(summary_history[0].role, "user");
        assert_eq!(memory_history.len(), 1);
        assert_eq!(memory_history[0].role, "user");
    }

    #[tokio::test]
    async fn compose_prompt_defaults_to_latest_vision_context_history() {
        let orchestrator = setup_test_orchestrator().await;
        orchestrator.set_character_id("char-cache".into()).await;
        orchestrator.set_memory_enabled(false).await;
        orchestrator
            .push_history_message(Message {
                role: "context".to_string(),
                content: "Old screen summary".to_string(),
                metadata: Some(serde_json::json!({"type": "vision_observation"})),
            })
            .await;
        orchestrator
            .push_history_message(Message {
                role: "assistant".to_string(),
                content: "Old visual reply".to_string(),
                metadata: None,
            })
            .await;
        orchestrator
            .push_history_message(Message {
                role: "context".to_string(),
                content: "Latest screen summary".to_string(),
                metadata: Some(serde_json::json!({"type": "vision_observation"})),
            })
            .await;

        let (messages, warnings) = orchestrator
            .compose_prompt("hello", false, None, true, "char-cache")
            .await
            .expect("compose_prompt should succeed");

        assert!(warnings.is_empty());
        assert!(messages
            .iter()
            .any(|message| message.content == "Latest screen summary"));
        assert!(messages
            .iter()
            .all(|message| message.content != "Old screen summary"));
        assert!(messages
            .iter()
            .any(|message| message.content == "Old visual reply"));
    }

    #[tokio::test]
    async fn compose_prompt_can_include_full_vision_context_history() {
        let orchestrator = setup_test_orchestrator().await;
        orchestrator.set_character_id("char-cache".into()).await;
        orchestrator.set_memory_enabled(false).await;
        orchestrator
            .set_vision_context_history_mode("full".to_string())
            .await;
        orchestrator
            .push_history_message(Message {
                role: "context".to_string(),
                content: "Old screen summary".to_string(),
                metadata: Some(serde_json::json!({"type": "vision_observation"})),
            })
            .await;
        orchestrator
            .push_history_message(Message {
                role: "context".to_string(),
                content: "Latest screen summary".to_string(),
                metadata: Some(serde_json::json!({"type": "vision_observation"})),
            })
            .await;

        let (messages, warnings) = orchestrator
            .compose_prompt("hello", false, None, true, "char-cache")
            .await
            .expect("compose_prompt should succeed");

        assert!(warnings.is_empty());
        assert!(messages
            .iter()
            .any(|message| message.content == "Old screen summary"));
        assert!(messages
            .iter()
            .any(|message| message.content == "Latest screen summary"));
    }

    #[tokio::test]
    async fn cooldown_at_capacity_checks_the_existing_key_before_evicting() {
        let state = setup_test_orchestrator().await;
        let now = Instant::now();
        {
            let mut entries = state.memory_event_cooldowns.lock().await;
            entries.insert("oldest".into(), now - std::time::Duration::from_secs(1));
            entries.extend((1..MAX_MEMORY_EVENT_COOLDOWNS).map(|index| (index.to_string(), now)));
        }
        assert!(!state.should_trigger_memory_event("oldest", 60).await);
        assert!(!state.should_trigger_memory_event("1", 60).await);
        assert!(state.should_trigger_memory_event("new", 60).await);
        let entries = state.memory_event_cooldowns.lock().await;
        assert_eq!(entries.len(), MAX_MEMORY_EVENT_COOLDOWNS);
        assert!(!entries.contains_key("oldest"));
    }

    #[tokio::test]
    async fn memory_event_cooldown_blocks_same_key_within_window() {
        let orchestrator = setup_test_orchestrator().await;

        assert!(
            orchestrator
                .should_trigger_memory_event("char-1:conv-1:preference", 60)
                .await
        );
        assert!(
            !orchestrator
                .should_trigger_memory_event("char-1:conv-1:preference", 60)
                .await
        );
    }

    #[tokio::test]
    async fn memory_event_cooldown_allows_different_keys() {
        let orchestrator = setup_test_orchestrator().await;

        assert!(
            orchestrator
                .should_trigger_memory_event("char-1:conv-1:preference", 60)
                .await
        );
        assert!(
            orchestrator
                .should_trigger_memory_event("char-1:conv-1:plan", 60)
                .await
        );
    }

    #[tokio::test]
    async fn memory_event_cooldown_allows_zero_window() {
        let orchestrator = setup_test_orchestrator().await;

        assert!(
            orchestrator
                .should_trigger_memory_event("char-1:conv-1:preference", 0)
                .await
        );
        assert!(
            orchestrator
                .should_trigger_memory_event("char-1:conv-1:preference", 0)
                .await
        );
    }

    #[tokio::test]
    async fn context_truncates_an_in_memory_copy_while_sqlite_keeps_the_original() {
        let orchestrator = setup_test_orchestrator().await;
        orchestrator
            .set_character_name("TestChar".to_string())
            .await;

        // Set max_message_chars to 50
        *orchestrator.max_message_chars.lock().await = 50;

        // Add a message longer than 50 chars
        let long_message =
            "This is a very long message that exceeds the maximum character limit".to_string();
        let (_, message_id) = orchestrator
            .add_message("user".to_string(), long_message.clone(), "test_char")
            .await
            .unwrap();
        let saved: String =
            sqlx::query_scalar("SELECT content FROM conversation_messages WHERE id = ?")
                .bind(message_id)
                .fetch_one(&orchestrator.db)
                .await
                .unwrap();
        assert_eq!(saved, long_message);

        let history = orchestrator.selection.history.lock().await;
        assert_eq!(history.len(), 1, "History should contain one message");

        let msg = &history[0];
        assert!(
            msg.content.ends_with("…[truncated]"),
            "Message should end with truncation marker"
        );
        // Check character count, not byte length (ellipsis is multi-byte)
        let char_count = msg.content.chars().count();
        assert!(
            char_count <= 63, // 50 chars + "…[truncated]" (13 chars)
            "Truncated message should not exceed max + marker length, got {} chars",
            char_count
        );
    }

    #[tokio::test]
    async fn test_add_message_rolling_window() {
        let orchestrator = setup_test_orchestrator().await;

        // Add 35 messages (exceeds 20 limit)
        for i in 0..35 {
            orchestrator
                .add_message("user".to_string(), format!("Message {}", i), "test_char")
                .await
                .unwrap();
        }

        let history = orchestrator.selection.history.lock().await;
        assert!(
            history.len() <= 20,
            "History should not exceed 20 messages, got {}",
            history.len()
        );
    }

    #[tokio::test]
    async fn test_get_recent_history_fewer_than_n() {
        let orchestrator = setup_test_orchestrator().await;

        // Add 5 messages
        for i in 0..5 {
            orchestrator
                .add_message("user".to_string(), format!("Message {}", i), "test_char")
                .await
                .unwrap();
        }

        // Request 10 messages (more than available)
        let recent = orchestrator.get_recent_history(10).await;
        assert_eq!(
            recent.len(),
            5,
            "Should return all 5 messages when requesting more than available"
        );
    }

    #[tokio::test]
    async fn test_get_recent_history_exact_n() {
        let orchestrator = setup_test_orchestrator().await;

        // Add 10 messages
        for i in 0..10 {
            orchestrator
                .add_message("user".to_string(), format!("Message {}", i), "test_char")
                .await
                .unwrap();
        }

        // Request exactly 5 messages
        let recent = orchestrator.get_recent_history(5).await;
        assert_eq!(recent.len(), 5, "Should return exactly 5 messages");
        assert_eq!(
            recent[0].content, "Message 5",
            "Should return the last 5 messages"
        );
        assert_eq!(
            recent[4].content, "Message 9",
            "Last message should be Message 9"
        );
    }

    #[tokio::test]
    async fn test_clear_history_resets_state() {
        let orchestrator = setup_test_orchestrator().await;

        // Add some messages
        for i in 0..5 {
            orchestrator
                .add_message("user".to_string(), format!("Message {}", i), "test_char")
                .await
                .unwrap();
        }

        // Verify messages were added
        {
            let history = orchestrator.selection.history.lock().await;
            assert_eq!(history.len(), 5, "Should have 5 messages before clear");
        }

        // Clear history
        orchestrator.clear_history().await;

        // Verify all state is reset
        {
            let history = orchestrator.selection.history.lock().await;
            assert_eq!(history.len(), 0, "History should be empty after clear");
        }

        {
            let boundary = *orchestrator.selection.memory_history_boundary.lock().await;
            assert_eq!(boundary, 0, "Memory boundary should be 0 after clear");
        }

        {
            let trigger_count = orchestrator.get_memory_trigger_count().await;
            assert_eq!(
                trigger_count, 0,
                "Memory trigger count should be 0 after clear"
            );
        }

        {
            let conv_id = orchestrator.selection.current_conversation_id.lock().await;
            assert_eq!(
                *conv_id, None,
                "Current conversation ID should be None after clear"
            );
        }
    }

    #[tokio::test]
    async fn test_set_memory_enabled_false_resets_trigger_count() {
        let orchestrator = setup_test_orchestrator().await;
        orchestrator.set_character_id("test_char".into()).await;

        // Add some user messages to increment trigger count
        for i in 0..3 {
            orchestrator
                .add_message("user".to_string(), format!("Message {}", i), "test_char")
                .await
                .unwrap();
        }

        // Verify trigger count was incremented
        {
            let trigger_count = orchestrator.get_memory_trigger_count().await;
            assert_eq!(
                trigger_count, 3,
                "Trigger count should be 3 after 3 user messages"
            );
        }

        // Disable memory
        orchestrator.set_memory_enabled(false).await;

        // Verify trigger count was reset
        {
            let trigger_count = orchestrator.get_memory_trigger_count().await;
            assert_eq!(
                trigger_count, 0,
                "Trigger count should be 0 after disabling memory"
            );
        }

        // Verify memory is disabled
        assert!(
            !orchestrator.is_memory_enabled(),
            "Memory should be disabled"
        );
    }

    #[tokio::test]
    async fn test_set_memory_enabled_sets_boundary() {
        let orchestrator = setup_test_orchestrator().await;

        // Add some messages
        for i in 0..5 {
            orchestrator
                .add_message("user".to_string(), format!("Message {}", i), "test_char")
                .await
                .unwrap();
        }

        // Disable memory (should set boundary to current history length)
        orchestrator.set_memory_enabled(false).await;

        let boundary = *orchestrator.selection.memory_history_boundary.lock().await;
        assert_eq!(
            boundary, 5,
            "Boundary should be set to history length (5) when disabling memory"
        );
    }

    #[tokio::test]
    async fn test_push_history_message_respects_rolling_window() {
        let orchestrator = setup_test_orchestrator().await;

        // Manually push 35 messages to exceed the 20 limit
        for i in 0..35 {
            orchestrator
                .push_history_message(Message {
                    role: "user".to_string(),
                    content: format!("Message {}", i),
                    metadata: None,
                })
                .await;
        }

        let history = orchestrator.selection.history.lock().await;
        assert!(
            history.len() <= 20,
            "History should not exceed 20 messages after push_history_message"
        );
    }

    #[tokio::test]
    async fn test_push_history_message_truncation() {
        let orchestrator = setup_test_orchestrator().await;
        *orchestrator.max_message_chars.lock().await = 50;

        let long_message =
            "This assistant response is long enough to exceed the configured context limit"
                .to_string();
        orchestrator
            .push_history_message(Message {
                role: "assistant".to_string(),
                content: long_message,
                metadata: None,
            })
            .await;

        let history = orchestrator.selection.history.lock().await;
        assert_eq!(history.len(), 1, "History should contain one message");

        let msg = &history[0];
        assert!(
            msg.content.ends_with(TRUNCATION_MARKER),
            "Message should end with truncation marker"
        );
        assert!(
            msg.content.chars().count() <= 50 + TRUNCATION_MARKER.chars().count(),
            "Truncated message should not exceed max + marker length"
        );
    }

    #[tokio::test]
    async fn test_message_count_increments_on_user_message() {
        let orchestrator = setup_test_orchestrator().await;
        orchestrator.set_character_id("test_char".into()).await;

        // Add user messages
        for i in 0..3 {
            orchestrator
                .add_message("user".to_string(), format!("Message {}", i), "test_char")
                .await
                .unwrap();
        }

        let count = orchestrator.get_message_count().await;
        assert_eq!(count, 3, "Message count should be 3 after 3 user messages");
    }

    #[tokio::test]
    async fn test_message_count_not_incremented_on_assistant_message() {
        let orchestrator = setup_test_orchestrator().await;

        // Add assistant message
        orchestrator
            .add_message("assistant".to_string(), "Response".to_string(), "test_char")
            .await
            .unwrap();

        let count = orchestrator.get_message_count().await;
        assert_eq!(
            count, 0,
            "Message count should remain 0 for non-user messages"
        );
    }

    #[tokio::test]
    async fn test_degraded_runtime_blocks_compose_prompt_and_clearing_allows_it() {
        let orchestrator = setup_test_orchestrator().await;
        orchestrator
            .set_runtime_degraded(Some("Startup history sync failed".to_string()))
            .await;

        let err = orchestrator
            .compose_prompt("Hello", false, None, false, "default")
            .await
            .expect_err("compose_prompt must fail when runtime is degraded");
        assert!(err.to_string().contains("Character runtime is degraded"));
        assert!(err.to_string().contains("Startup history sync failed"));

        orchestrator.clear_runtime_degraded().await;
        let (messages, _) = orchestrator
            .compose_prompt("Hello", false, None, false, "default")
            .await
            .expect("compose_prompt must succeed when degraded state is cleared");
        assert!(!messages.is_empty());
    }

    #[tokio::test]
    async fn test_add_message_with_metadata_returns_conversation_and_message_id() {
        let orchestrator = setup_test_orchestrator().await;
        orchestrator.clear_history().await;

        let (conv_id, msg_id_1) = orchestrator
            .add_message_with_metadata(
                "user".to_string(),
                "Hello, first message!".to_string(),
                None,
                "test_char",
                None,
            )
            .await
            .expect("First message persistence should succeed");

        assert!(
            !conv_id.is_empty(),
            "Auto-created conversation ID must not be empty"
        );
        assert!(msg_id_1 > 0, "First message ID must be positive integer");

        let (conv_id_2, msg_id_2) = orchestrator
            .add_message_with_metadata(
                "assistant".to_string(),
                "Hello there!".to_string(),
                None,
                "test_char",
                None,
            )
            .await
            .expect("Second message persistence should succeed");

        assert_eq!(
            conv_id_2, conv_id,
            "Subsequent message must share the same active conversation ID"
        );
        assert!(
            msg_id_2 > msg_id_1,
            "Message ID must be auto-incremented in SQLite"
        );
    }

    #[tokio::test]
    async fn persist_message_propagates_conversation_metadata_update_failure() {
        let orchestrator = setup_test_orchestrator().await;
        insert_test_conversation(&orchestrator, "conv-err").await;
        // Fail the metadata update after the message insert and its history
        // revision trigger have succeeded inside the same transaction.
        sqlx::query(
            "CREATE TRIGGER reject_conversation_metadata_update
             BEFORE UPDATE OF title, updated_at ON conversations
             BEGIN SELECT RAISE(ABORT, 'test metadata update failure'); END",
        )
        .execute(&orchestrator.db)
        .await
        .unwrap();

        let err = orchestrator
            .add_message_with_metadata_for_conversation(
                "user".to_string(),
                "hello".to_string(),
                None,
                "test_char",
                Some("conv-err"),
                None,
            )
            .await
            .expect_err("metadata update failure must surface as an error");

        assert!(matches!(err, KokoroError::ChatPersistence(_)));

        // The failed transaction must roll the message row back so callers
        // never observe a half-saved turn.
        let orphan_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM conversation_messages")
            .fetch_one(&orchestrator.db)
            .await
            .unwrap();
        assert_eq!(
            orphan_count, 0,
            "failed transaction must roll back the message row"
        );
        let revision: i64 =
            sqlx::query_scalar("SELECT message_revision FROM conversations WHERE id = 'conv-err'")
                .fetch_one(&orchestrator.db)
                .await
                .unwrap();
        assert_eq!(revision, 0, "the history revision must roll back too");
    }

    #[tokio::test]
    async fn persist_message_rejects_vanished_conversation_even_without_foreign_keys() {
        let orchestrator =
            AIOrchestrator::new_for_tests_with_foreign_keys("sqlite::memory:", false)
                .await
                .expect("FK-off test orchestrator should build");
        insert_test_conversation(&orchestrator, "conv-gone").await;
        sqlx::query("DELETE FROM conversations WHERE id = 'conv-gone'")
            .execute(&orchestrator.db)
            .await
            .unwrap();

        let error = orchestrator
            .add_message_with_metadata_for_conversation(
                "user".to_string(),
                "hello".to_string(),
                None,
                "test_char",
                Some("conv-gone"),
                None,
            )
            .await
            .unwrap_err();
        assert!(matches!(error, KokoroError::ChatPersistence(_)));
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM conversation_messages")
            .fetch_one(&orchestrator.db)
            .await
            .unwrap();
        assert_eq!(count, 0);
    }

    #[tokio::test]
    async fn persist_message_updates_conversation_title_and_updated_at() {
        let orchestrator = setup_test_orchestrator().await;
        let now = chrono::Utc::now().to_rfc3339();
        sqlx::query(
            "INSERT INTO conversations (id, character_id, title, topic, pinned_state, created_at, updated_at) VALUES ('conv-title', 'test_char', '新对话', '', '{}', ?, ?)",
        )
        .bind(&now)
        .bind(&now)
        .execute(&orchestrator.db)
        .await
        .unwrap();

        orchestrator
            .add_message_with_metadata_for_conversation(
                "user".to_string(),
                "This is a long enough message to be truncated".to_string(),
                None,
                "test_char",
                Some("conv-title"),
                None,
            )
            .await
            .expect("persist should succeed");

        let (title, updated_at): (String, String) =
            sqlx::query_as("SELECT title, updated_at FROM conversations WHERE id = 'conv-title'")
                .fetch_one(&orchestrator.db)
                .await
                .unwrap();
        assert_eq!(title, "This is a long enoug...");
        assert!(
            updated_at >= now,
            "updated_at should be bumped, was {} (before {})",
            updated_at,
            now
        );
    }

    #[tokio::test]
    async fn persist_message_preserves_non_default_conversation_title() {
        let orchestrator = setup_test_orchestrator().await;
        // insert_test_conversation uses a non-default title ('Test') that the
        // user-message CASE WHEN must never overwrite.
        insert_test_conversation(&orchestrator, "conv-keep").await;

        orchestrator
            .add_message_with_metadata_for_conversation(
                "user".to_string(),
                "Hello!".to_string(),
                None,
                "test_char",
                Some("conv-keep"),
                None,
            )
            .await
            .expect("persist should succeed");

        let title: String =
            sqlx::query_scalar("SELECT title FROM conversations WHERE id = 'conv-keep'")
                .fetch_one(&orchestrator.db)
                .await
                .unwrap();
        assert_eq!(title, "Test");
    }

    #[tokio::test]
    async fn persist_message_bumps_updated_at_for_assistant_messages_without_touching_title() {
        let orchestrator = setup_test_orchestrator().await;
        insert_test_conversation(&orchestrator, "conv-bump").await;
        let before: String =
            sqlx::query_scalar("SELECT updated_at FROM conversations WHERE id = 'conv-bump'")
                .fetch_one(&orchestrator.db)
                .await
                .unwrap();

        orchestrator
            .add_message_with_metadata_for_conversation(
                "assistant".to_string(),
                "Reply".to_string(),
                None,
                "test_char",
                Some("conv-bump"),
                None,
            )
            .await
            .expect("persist should succeed");

        let (title, updated_at): (String, String) =
            sqlx::query_as("SELECT title, updated_at FROM conversations WHERE id = 'conv-bump'")
                .fetch_one(&orchestrator.db)
                .await
                .unwrap();
        assert_eq!(title, "Test");
        assert!(updated_at >= before, "updated_at should be bumped");
    }

    #[tokio::test]
    async fn persist_streaming_draft_isolates_to_given_conversation_and_does_not_alter_current_conversation_id(
    ) {
        let orchestrator = setup_test_orchestrator().await;

        // Ensure current_conversation_id is None
        *orchestrator.selection.current_conversation_id.lock().await = None;

        // Insert conversation A
        let now = chrono::Utc::now().to_rfc3339();
        sqlx::query("INSERT INTO conversations (id, character_id, title, topic, pinned_state, created_at, updated_at) VALUES ('conv-A', 'test_char', 'Title', '', '{}', ?, ?)")
            .bind(&now)
            .bind(&now)
            .execute(&orchestrator.db)
            .await
            .unwrap();

        let row_id = orchestrator
            .persist_streaming_draft("conv-A", "draft chunk 1", "turn-a")
            .await
            .expect("persist_streaming_draft should succeed");
        assert!(row_id > 0);

        // Global current_conversation_id must remain None!
        assert_eq!(
            *orchestrator.selection.current_conversation_id.lock().await,
            None
        );

        orchestrator
            .update_streaming_draft(row_id, "draft chunk 2", None)
            .await
            .unwrap();
        let (role, content, metadata): (String, String, String) = sqlx::query_as(
            "SELECT role, content, metadata FROM conversation_messages WHERE id = ? AND conversation_id = 'conv-A'",
        )
        .bind(row_id)
        .fetch_one(&orchestrator.db)
        .await
        .unwrap();
        assert_eq!(role, "assistant");
        assert_eq!(content, "draft chunk 2");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&metadata).unwrap(),
            serde_json::json!({ "turn_id": "turn-a", "streaming_draft": true })
        );
    }

    #[tokio::test]
    async fn add_message_with_metadata_for_conversation_skips_history_push_when_conversation_mismatches(
    ) {
        let orchestrator = setup_test_orchestrator().await;

        // Active conversation is conv-B
        *orchestrator.selection.current_conversation_id.lock().await = Some("conv-B".to_string());

        // Insert conversation A
        let now = chrono::Utc::now().to_rfc3339();
        sqlx::query("INSERT INTO conversations (id, character_id, title, topic, pinned_state, created_at, updated_at) VALUES ('conv-A', 'test_char', 'Title A', '', '{}', ?, ?)")
            .bind(&now)
            .bind(&now)
            .execute(&orchestrator.db)
            .await
            .unwrap();

        // Add message targeting conv-A while active is conv-B
        let (cid, mid) = orchestrator
            .add_message_with_metadata_for_conversation(
                "assistant".to_string(),
                "stale message".to_string(),
                None,
                "test_char",
                Some("conv-A"),
                None,
            )
            .await
            .unwrap();

        assert_eq!(cid, "conv-A");
        assert!(mid > 0);

        // In-memory history for active conversation (conv-B) must NOT be contaminated!
        assert_eq!(orchestrator.selection.history.lock().await.len(), 0);
    }

    #[tokio::test]
    async fn add_message_with_implicit_target_pushes_to_history_and_persists() {
        let orchestrator = setup_test_orchestrator().await;
        insert_test_conversation(&orchestrator, "conv-active").await;
        *orchestrator.selection.current_conversation_id.lock().await =
            Some("conv-active".to_string());

        let (cid, mid) = orchestrator
            .add_message_with_metadata(
                "user".to_string(),
                "Hello world".to_string(),
                None,
                "test_char",
                None,
            )
            .await
            .unwrap();

        assert_eq!(cid, "conv-active");
        assert!(mid > 0);

        // Memory history should contain the user message
        let history = orchestrator.selection.history.lock().await;
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].role, "user");
        assert_eq!(history[0].content, "Hello world");
    }

    #[tokio::test]
    async fn add_message_waits_for_conversation_switch_lock() {
        let orchestrator = Arc::new(setup_test_orchestrator().await);
        insert_test_conversation(&orchestrator, "conv-active").await;
        *orchestrator.selection.current_conversation_id.lock().await =
            Some("conv-active".to_string());

        let guard = orchestrator.selection.conversation_switch_lock.lock().await;
        let task = {
            let orchestrator = orchestrator.clone();
            tokio::spawn(async move {
                orchestrator
                    .add_message_with_metadata(
                        "user".to_string(),
                        "Blocked message".to_string(),
                        None,
                        "test_char",
                        None,
                    )
                    .await
            })
        };

        // 锁覆盖整个函数体：外部持锁期间 add_message 不得推进
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(
            !task.is_finished(),
            "add_message must not proceed while the switch lock is held"
        );

        drop(guard);
        let res = task.await.unwrap();
        assert!(res.is_ok());
        let (cid, _) = res.unwrap();
        assert_eq!(cid, "conv-active");

        let history = orchestrator.selection.history.lock().await;
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].content, "Blocked message");
    }

    #[test]
    fn sync_history_window_enforces_20_limit_and_takes_most_recent() {
        let mut history = VecDeque::new();
        let rows: Vec<(String, String, Option<String>)> = (0..35)
            .map(|i| ("user".to_string(), format!("Message {i}"), None))
            .collect();

        let count = sync_history_window(&mut history, rows, 2000);
        assert_eq!(count, 20);
        assert_eq!(history.len(), 20);
        // Should contain the last 20 messages (indices 15..35)
        assert_eq!(history[0].content, "Message 15");
        assert_eq!(history[19].content, "Message 34");
    }

    #[test]
    fn sync_history_window_keeps_all_when_fewer_than_20() {
        let mut history = VecDeque::new();
        let rows: Vec<(String, String, Option<String>)> = (0..7)
            .map(|i| ("user".to_string(), format!("Message {i}"), None))
            .collect();

        let count = sync_history_window(&mut history, rows, 2000);
        assert_eq!(count, 7);
        assert_eq!(history.len(), 7);
        assert_eq!(history[0].content, "Message 0");
        assert_eq!(history[6].content, "Message 6");
    }

    #[test]
    fn sync_history_window_applies_max_chars_truncation() {
        let mut history = VecDeque::new();
        let long_text = "A".repeat(100);
        let rows = vec![("user".to_string(), long_text, None)];

        let count = sync_history_window(&mut history, rows, 30);
        assert_eq!(count, 1);
        assert_eq!(
            history[0].content,
            format!("{}…[truncated]", "A".repeat(30))
        );
    }

    #[tokio::test]
    async fn test_add_message_with_metadata_for_conversation_locked_avoids_deadlock() {
        let orchestrator = setup_test_orchestrator().await;
        insert_test_conversation(&orchestrator, "conv-locked-test").await;
        *orchestrator.selection.current_conversation_id.lock().await =
            Some("conv-locked-test".to_string());

        // Caller acquires switch lock upfront
        let _guard = orchestrator.selection.conversation_switch_lock.lock().await;

        let target = ConversationTarget {
            require_character: false,
            character_id: "test_char".into(),
            conversation_id: "conv-locked-test".into(),
            create: false,
        };
        let rows = orchestrator
            .save_messages_locked(
                &target,
                &[MessageWrite::new("user", "test locked message", None)],
                false,
                None,
            )
            .await
            .unwrap();
        assert!(rows[0].id > 0);

        let history = orchestrator.selection.history.lock().await;
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].content, "test locked message");
    }

    #[tokio::test]
    async fn test_chat_turn_lock_mutual_exclusion_and_auto_release() {
        let orchestrator = setup_test_orchestrator().await;

        assert!(!orchestrator.is_chat_busy());

        // First turn acquires lock successfully
        let guard1 = orchestrator
            .try_acquire_chat_turn("req_1")
            .await
            .expect("first turn should acquire lock");
        assert!(orchestrator.is_chat_busy());
        assert_eq!(guard1.context().unwrap().client_request_id, "req_1");

        // Concurrent turn while guard1 is held must be rejected immediately
        let err = orchestrator
            .try_acquire_chat_turn("req_2")
            .await
            .expect_err("second turn must fail while first is active");
        assert!(err.contains("chat_turn_busy"));

        // Dropping guard1 must release the lock automatically
        drop(guard1);
        assert!(!orchestrator.is_chat_busy());

        // Subsequent turn can now acquire cleanly
        let guard2 = orchestrator
            .try_acquire_chat_turn("req_3")
            .await
            .expect("subsequent turn should acquire lock after release");
        assert!(orchestrator.is_chat_busy());
        assert_eq!(guard2.context().unwrap().client_request_id, "req_3");

        drop(guard2);
        assert!(!orchestrator.is_chat_busy());
    }
}
