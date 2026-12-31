//! Character-owned memory storage, embedding and shared record types.

mod dreaming;
mod observability;
mod proposals;
mod retrieval;
mod summaries;

use anyhow::Result;
#[cfg(not(test))]
use fastembed::TextEmbedding;
use serde::{Deserialize, Serialize};
use sqlx::{Row, Sqlite, SqlitePool};
#[cfg(not(test))]
use tokio::sync::Mutex;

use crate::ai::context::{
    acquire_database_operation_read_guard, DatabaseOperationReadGuard, MemorySnippet,
};
#[cfg(not(test))]
use crate::ai::memory_embedding_model;

pub use crate::ai::memory_embedding_model::{
    download_memory_embedding_model, memory_embedding_model_status,
    MemoryEmbeddingModelAvailability, MemoryEmbeddingModelDownloadProgress,
    MemoryEmbeddingModelStatus,
};

#[cfg(test)]
struct EmbeddingPause {
    text: String,
    entered: std::sync::Arc<tokio::sync::Notify>,
    release: std::sync::Arc<tokio::sync::Notify>,
}

pub struct MemoryManager {
    #[cfg(not(test))]
    embedder: tokio::sync::OnceCell<Mutex<TextEmbedding>>,
    db: SqlitePool,
    #[cfg(test)]
    embedding_pause: std::sync::Mutex<Option<EmbeddingPause>>,
}

/// Half-life in days for memory decay (memories lose 50% relevance every N days).
const MEMORY_HALF_LIFE_DAYS: f64 = 30.0;

/// Cosine similarity threshold above which a new memory is considered a duplicate.
/// 0.95+ = near-identical wording; 0.85 was too aggressive and collapsed distinct memories
/// about the same topic/person into false duplicates.
const DEDUP_THRESHOLD: f32 = 0.95;

/// Similarity band where memories are topically related but not duplicates —
/// potential contradictions (new fact vs old fact about same topic) live here.
/// CONTRADICTION_BAND_HIGH equals DEDUP_THRESHOLD; the range is exclusive at the
/// high end, so sim=0.95 falls in neither band — this is intentional.
const CONTRADICTION_BAND_LOW: f32 = 0.70;
const CONTRADICTION_BAND_HIGH: f32 = DEDUP_THRESHOLD;
const DREAM_CONFIDENCE_AUTO_APPLY: f64 = 0.88;

fn decay_factor(now: i64, created_at: i64) -> f64 {
    let age_days = now.saturating_sub(created_at) as f64 / 86400.0;
    (0.5_f64).powf(age_days / MEMORY_HALF_LIFE_DAYS)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct MemoryMetadata {
    memory_type: String,
    entity_key: Option<String>,
    canonical_content: Option<String>,
}

struct NewMemoryCandidate<'a> {
    content: &'a str,
    character_id: &'a str,
    importance: f64,
    embedding_bytes: &'a [u8],
    metadata: &'a MemoryMetadata,
    canonical_hash: &'a str,
    now: i64,
}

struct MemoryOperationRecord<'a> {
    character_id: &'a str,
    operation_type: &'a str,
    actor: &'a str,
    memory_id: Option<i64>,
    proposal_id: Option<i64>,
    before_json: Option<String>,
    after_json: Option<String>,
}

struct DreamProposalInsert<'a> {
    character_id: &'a str,
    proposal_type: &'a str,
    status: &'a str,
    confidence: f64,
    title: &'a str,
    rationale: &'a str,
    source_memory_ids: &'a [i64],
    target_memory_id: Option<i64>,
    proposed_content: Option<&'a str>,
    proposed_memory_type: Option<&'a str>,
    proposed_entity_key: Option<&'a str>,
    impact: &'a str,
}

fn normalize_memory_text(content: &str) -> String {
    content
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn stable_hash64(input: &str) -> String {
    const FNV_OFFSET: u64 = 0xcbf29ce484222325;
    const FNV_PRIME: u64 = 0x100000001b3;
    let mut hash = FNV_OFFSET;
    for byte in input.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    format!("{hash:016x}")
}

/// Exact bytes distinguish old records that share the same normalized text.
pub(crate) fn original_content_hash(content: &str) -> Vec<u8> {
    use sha2::{Digest, Sha256};
    Sha256::digest(content.as_bytes()).to_vec()
}

fn canonical_hash(content: &str) -> String {
    stable_hash64(&normalize_memory_text(content))
}

fn strip_structured_memory_prefix(content: &str) -> &str {
    let trimmed = content.trim();
    if trimmed.starts_with('[') {
        if let Some(end) = trimmed.find("] ") {
            return trimmed[(end + 2)..].trim();
        }
    }
    trimmed
}

fn parse_structured_memory_metadata(content: &str) -> (Option<String>, Option<String>) {
    let trimmed = content.trim();
    if !trimmed.starts_with('[') {
        return (None, None);
    }
    let Some(end) = trimmed.find(']') else {
        return (None, None);
    };
    let tags = &trimmed[1..end];
    let mut memory_type = None;
    let mut entity_key = None;
    for tag in tags.split('|') {
        let Some((key, value)) = tag.split_once(':') else {
            continue;
        };
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        match key.trim() {
            "type" => memory_type = Some(value.to_string()),
            "key" => entity_key = Some(value.to_string()),
            _ => {}
        }
    }
    (memory_type, entity_key)
}

fn short_key_fragment(value: &str) -> String {
    normalize_memory_text(value)
        .chars()
        .filter(|ch| ch.is_alphanumeric() || *ch == '_' || *ch == '-' || *ch == '.')
        .take(48)
        .collect::<String>()
}

fn infer_memory_metadata(content: &str) -> MemoryMetadata {
    let (structured_type, structured_key) = parse_structured_memory_metadata(content);
    let plain = strip_structured_memory_prefix(content);
    let normalized = normalize_memory_text(plain);

    if let Some(memory_type) = structured_type {
        return MemoryMetadata {
            memory_type,
            entity_key: structured_key,
            canonical_content: None,
        };
    }

    if normalized.contains("用户的名字")
        || normalized.contains("用户名字")
        || normalized.contains("user's name")
        || normalized.contains("user name")
        || normalized.contains("my name is")
        || normalized.contains("call me")
    {
        return MemoryMetadata {
            memory_type: "profile".to_string(),
            entity_key: Some("user.name".to_string()),
            canonical_content: None,
        };
    }

    if normalized.contains("喜欢")
        || normalized.contains("不喜欢")
        || normalized.contains("更喜欢")
        || normalized.contains("讨厌")
        || normalized.contains("prefer")
        || normalized.contains("i like")
        || normalized.contains("i dislike")
    {
        return MemoryMetadata {
            memory_type: "preference".to_string(),
            entity_key: Some(format!("preference.{}", short_key_fragment(plain))),
            canonical_content: None,
        };
    }

    if normalized.contains("计划")
        || normalized.contains("打算")
        || normalized.contains("明天")
        || normalized.contains("下周")
        || normalized.contains("plan to")
        || normalized.contains("i will")
    {
        return MemoryMetadata {
            memory_type: "plan".to_string(),
            entity_key: None,
            canonical_content: None,
        };
    }

    MemoryMetadata {
        memory_type: "fact".to_string(),
        entity_key: None,
        canonical_content: None,
    }
}

fn proposal_ids_json(ids: &[i64]) -> Result<String> {
    Ok(serde_json::to_string(ids)?)
}

fn parse_proposal_ids(raw: &str) -> Vec<i64> {
    serde_json::from_str(raw).unwrap_or_default()
}

fn now_ts() -> i64 {
    chrono::Utc::now().timestamp()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConversationSummaryStatus {
    Pending,
    Running,
    Ready,
    Failed,
    CircuitOpen,
}

impl ConversationSummaryStatus {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Ready => "ready",
            Self::Failed => "failed",
            Self::CircuitOpen => "circuit_open",
        }
    }

    fn from_db(value: &str) -> Self {
        match value {
            "pending" => Self::Pending,
            "running" => Self::Running,
            "ready" => Self::Ready,
            "failed" => Self::Failed,
            "circuit_open" => Self::CircuitOpen,
            _ => Self::Failed,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ConversationSummaryTask {
    pub record_id: i64,
    pub conversation_id: String,
    pub character_id: String,
    pub version: i64,
    pub start_message_id: i64,
    pub end_message_id: i64,
    pub transcript: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationSummaryRecord {
    pub conversation_id: String,
    pub version: i64,
    pub start_message_id: i64,
    pub end_message_id: i64,
    pub summary: String,
    pub status: ConversationSummaryStatus,
    pub failure_count: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MemoryWriteObservation {
    pub character_id: String,
    pub source: String,
    pub trigger: String,
    pub extracted_count: i64,
    pub stored_count: i64,
    pub deduplicated_count: i64,
    pub invalidated_count: i64,
    pub duration_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RetrievalEvalMetrics {
    pub overlap_count: usize,
    pub semantic_only_count: usize,
    pub bm25_only_count: usize,
    pub filtered_out_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MemoryRetrievalObservation {
    pub character_id: String,
    pub query: String,
    pub semantic_candidates: i64,
    pub bm25_candidates: i64,
    pub fused_candidates: i64,
    pub injected_count: i64,
    pub overlap_count: Option<i64>,
    pub semantic_only_count: Option<i64>,
    pub bm25_only_count: Option<i64>,
    pub filtered_out_count: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, sqlx::FromRow, specta::Type)]
pub struct MemoryRetrievalLogRecord {
    pub query: String,
    pub semantic_candidates: i64,
    pub bm25_candidates: i64,
    pub fused_candidates: i64,
    pub injected_count: i64,
    #[serde(default)]
    pub overlap_count: Option<i64>,
    #[serde(default)]
    pub semantic_only_count: Option<i64>,
    #[serde(default)]
    pub bm25_only_count: Option<i64>,
    #[serde(default)]
    pub filtered_out_count: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, specta::Type)]
pub struct MemoryRetrievalEvalSummary {
    pub retrieval_eval_enabled: bool,
    pub query_length: i64,
    pub candidate_efficiency_pct: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, specta::Type)]
pub struct MemoryObservabilitySummary {
    pub write_event_count: i64,
    pub retrieval_log_count: i64,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RetrievalCandidateStats {
    pub semantic_candidates: usize,
    pub bm25_candidates: usize,
    pub fused_candidates: usize,
    pub injected_count: usize,
    pub eval_metrics: Option<RetrievalEvalMetrics>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemoryRetrievalMode {
    Ready,
    Unavailable,
}

pub fn memory_retrieval_mode(
    availability: MemoryEmbeddingModelAvailability,
) -> MemoryRetrievalMode {
    match availability {
        MemoryEmbeddingModelAvailability::Ready => MemoryRetrievalMode::Ready,
        MemoryEmbeddingModelAvailability::Unavailable => MemoryRetrievalMode::Unavailable,
    }
}

#[derive(Debug, Clone)]
pub struct MemorySearchResult {
    pub snippets: Vec<MemorySnippet>,
    pub mode: MemoryRetrievalMode,
}

#[derive(Debug, Clone, serde::Serialize, sqlx::FromRow, specta::Type)]
pub struct MemoryWriteEventRecord {
    pub source: String,
    pub trigger: String,
    pub extracted_count: i64,
    pub stored_count: i64,
    pub deduplicated_count: i64,
    pub invalidated_count: i64,
    pub duration_ms: i64,
}

#[derive(Debug, Clone, serde::Serialize, sqlx::FromRow, specta::Type)]
pub struct MemoryDreamJobRecord {
    pub id: i64,
    pub character_id: String,
    pub phase: String,
    pub status: String,
    pub trigger: String,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    pub auto_applied_count: i64,
    pub proposal_count: i64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, sqlx::FromRow, specta::Type)]
pub struct MemoryDreamSourceRecord {
    pub id: i64,
    pub content: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub importance: f64,
    pub tier: String,
    pub memory_type: String,
    pub entity_key: Option<String>,
    pub status: String,
}

#[derive(Debug, Clone, serde::Serialize, specta::Type)]
pub struct MemoryDreamProposalRecord {
    pub id: i64,
    pub character_id: String,
    pub proposal_type: String,
    pub status: String,
    pub confidence: f64,
    pub title: String,
    pub rationale: String,
    pub source_memory_ids: String,
    pub source_memories: Vec<MemoryDreamSourceRecord>,
    pub target_memory_id: Option<i64>,
    pub proposed_content: Option<String>,
    pub proposed_memory_type: Option<String>,
    pub proposed_entity_key: Option<String>,
    pub impact: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub applied_at: Option<i64>,
}

#[derive(Debug, Clone, serde::Serialize, specta::Type)]
pub struct MemoryDreamingSummary {
    pub latest_job: Option<MemoryDreamJobRecord>,
    pub pending_proposal_count: i64,
    pub auto_applied_proposal_count: i64,
}

#[derive(Debug, Clone, serde::Serialize, specta::Type)]
pub struct MemoryDreamRunResult {
    pub job: MemoryDreamJobRecord,
    pub auto_applied_count: i64,
    pub proposal_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DreamMemoryVersion {
    updated_at: i64,
    content_hash: String,
}

pub fn memory_upgrade_config_path() -> std::path::PathBuf {
    crate::utils::paths::app_data_dir().join("memory_upgrade_config.json")
}

pub fn build_periodic_memory_write_observation(
    character_id: &str,
    source: &str,
    trigger: &str,
    duration_ms: i64,
) -> MemoryWriteObservation {
    MemoryWriteObservation {
        character_id: character_id.to_string(),
        source: source.to_string(),
        trigger: trigger.to_string(),
        extracted_count: 0,
        stored_count: 0,
        deduplicated_count: 0,
        invalidated_count: 0,
        duration_ms,
    }
}

pub fn build_periodic_retrieval_observation(
    character_id: &str,
    query: &str,
    stats: &RetrievalCandidateStats,
) -> MemoryRetrievalObservation {
    let eval_metrics = stats.eval_metrics.as_ref();
    MemoryRetrievalObservation {
        character_id: character_id.to_string(),
        query: query.to_string(),
        semantic_candidates: stats.semantic_candidates as i64,
        bm25_candidates: stats.bm25_candidates as i64,
        fused_candidates: stats.fused_candidates as i64,
        injected_count: stats.injected_count as i64,
        overlap_count: eval_metrics.map(|metrics| metrics.overlap_count as i64),
        semantic_only_count: eval_metrics.map(|metrics| metrics.semantic_only_count as i64),
        bm25_only_count: eval_metrics.map(|metrics| metrics.bm25_only_count as i64),
        filtered_out_count: eval_metrics.map(|metrics| metrics.filtered_out_count as i64),
    }
}

/// Run model inference before acquiring a write permit or a SQL transaction.
async fn review_memory_text(
    text: &str,
    scope: Option<&crate::chat::ownership::MemoryWriteScope>,
) -> Result<()> {
    crate::chat::ownership::until_memory_shutdown(scope, crate::moderation::review_text(text))
        .await
        .ok_or_else(|| anyhow::anyhow!("Chat memory task stopped during shutdown"))??;
    Ok(())
}

async fn memory_scope_guard(
    scope: Option<&crate::chat::ownership::MemoryWriteScope>,
) -> Result<Option<tokio::sync::OwnedRwLockReadGuard<()>>> {
    match scope {
        Some(scope) => {
            Ok(Some(scope.admit().await.ok_or_else(|| {
                anyhow::anyhow!("Chat memory task was revoked")
            })?))
        }
        None => Ok(None),
    }
}

impl MemoryManager {
    /// Creates a new MemoryManager without downloading any models.
    /// The embedding model is lazy-loaded on first use.
    pub fn new(db: SqlitePool) -> Self {
        Self {
            #[cfg(not(test))]
            embedder: tokio::sync::OnceCell::new(),
            #[cfg(test)]
            embedding_pause: std::sync::Mutex::new(None),
            db,
        }
    }

    fn ensure_database_operation_current(guard: &DatabaseOperationReadGuard) -> Result<()> {
        if !guard.is_current() {
            anyhow::bail!("memory operation superseded by database restore");
        }
        Ok(())
    }

    /// Lazily initializes the embedding model on first call from local files.
    /// Initialization never downloads or contacts a remote model host; explicit
    /// settings actions own any download work so a normal chat turn is non-blocking.
    #[cfg(not(test))]
    async fn get_embedder(&self) -> Result<&Mutex<TextEmbedding>> {
        self.embedder
            .get_or_try_init(|| async {
                // Model initialization is intentionally local-only. Explicit download
                // commands own network work so a normal chat turn never waits on it.
                crate::ort_runtime::ensure_available()?;
                if let Some(model) = memory_embedding_model::try_load_local_embedding_model() {
                    return Ok(Mutex::new(model));
                }

                Err(anyhow::anyhow!(
                    "memory embedding model unavailable; download it from settings"
                ))
            })
            .await
    }

    #[cfg(not(test))]
    pub async fn embed(&self, text: &str) -> Result<Vec<f32>> {
        let embedder = self.get_embedder().await?;
        let mut guard = embedder.lock().await;
        let text_owned = text.to_owned();
        // ORT 内部使用 std::sync::Mutex，若初始化时曾发生 panic 则 mutex 被污染
        // 后续调用会以 panic 形式传播，必须用 catch_unwind 捕获转为 Err
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            guard.embed(vec![text_owned.as_str()], None)
        }));
        let embeddings = result
            .map_err(|_| anyhow::anyhow!("ORT embedding panicked — local embedding unavailable"))?
            .map_err(|e| anyhow::anyhow!("ORT embed error: {e}"))?;
        embeddings
            .into_iter()
            .next()
            .ok_or_else(|| anyhow::anyhow!("Empty embedding result"))
    }

    #[cfg(test)]
    pub(crate) fn pause_embedding_for(
        &self,
        text: &str,
    ) -> (
        std::sync::Arc<tokio::sync::Notify>,
        std::sync::Arc<tokio::sync::Notify>,
    ) {
        let entered = std::sync::Arc::new(tokio::sync::Notify::new());
        let release = std::sync::Arc::new(tokio::sync::Notify::new());
        *self.embedding_pause.lock().unwrap() = Some(EmbeddingPause {
            text: text.into(),
            entered: entered.clone(),
            release: release.clone(),
        });
        (entered, release)
    }

    #[cfg(test)]
    pub async fn embed(&self, text: &str) -> Result<Vec<f32>> {
        let pause = {
            let mut pause = self.embedding_pause.lock().unwrap();
            if pause
                .as_ref()
                .is_some_and(|pause| text.contains(&pause.text))
            {
                pause.take()
            } else {
                None
            }
        };
        if let Some(pause) = pause {
            pause.entered.notify_one();
            pause.release.notified().await;
        }
        Ok(test_embedding(text))
    }

    pub async fn add_memory(&self, content: &str, character_id: &str) -> Result<()> {
        self.add_memory_with_importance(content, character_id, 0.5)
            .await
    }

    /// Whether `character_id` names a character instance the database knows about.
    ///
    /// Memories are only reachable through their owner: the memory panel lists
    /// them per character, and retrieval filters by `character_id`. A chat request
    /// without a selected character falls back to a synthetic id, so every write
    /// path checks ownership first instead of creating a row no surface can show.
    pub(crate) async fn memory_owner_exists(&self, character_id: &str) -> Result<bool> {
        let character_id = character_id.trim();
        if character_id.is_empty() {
            return Ok(false);
        }
        let exists: i64 =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM characters WHERE id = ?)")
                .bind(character_id)
                .fetch_one(&self.db)
                .await?;
        Ok(exists == 1)
    }

    async fn insert_memory_candidate(
        transaction: &mut sqlx::Transaction<'_, Sqlite>,
        candidate: &NewMemoryCandidate<'_>,
    ) -> Result<Option<i64>> {
        // Recheck the owner as part of the first write. Deletion may have
        // completed while the embedder was running.
        let result = sqlx::query(
            "INSERT INTO memory_candidates \
             (character_id, content, memory_type, entity_key, importance, confidence, canonical_hash, source_kind, source_refs, decision, created_at) \
             SELECT id, ?, ?, ?, ?, ?, ?, 'extractor', '[]', 'pending', ? FROM characters WHERE id = ?",
        )
        .bind(candidate.content)
        .bind(&candidate.metadata.memory_type)
        .bind(candidate.metadata.entity_key.as_deref())
        .bind(candidate.importance)
        .bind(DREAM_CONFIDENCE_AUTO_APPLY)
        .bind(candidate.canonical_hash)
        .bind(candidate.now)
        .bind(candidate.character_id)
        .execute(&mut **transaction)
        .await?;
        Ok((result.rows_affected() == 1).then(|| result.last_insert_rowid()))
    }

    async fn insert_memory_operation(
        transaction: &mut sqlx::Transaction<'_, Sqlite>,
        operation: MemoryOperationRecord<'_>,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO memory_operations \
             (character_id, operation_type, actor, memory_id, proposal_id, before_json, after_json, created_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(operation.character_id)
        .bind(operation.operation_type)
        .bind(operation.actor)
        .bind(operation.memory_id)
        .bind(operation.proposal_id)
        .bind(operation.before_json)
        .bind(operation.after_json)
        .bind(now_ts())
        .execute(&mut **transaction)
        .await?;
        Ok(())
    }

    async fn refresh_exact_duplicate_by_hash(
        transaction: &mut sqlx::Transaction<'_, Sqlite>,
        candidate: &NewMemoryCandidate<'_>,
    ) -> Result<Option<i64>> {
        let row = sqlx::query(
            "SELECT id, importance, evidence_count FROM memories \
             WHERE character_id = ? AND canonical_hash = ? AND status = 'active' \
             ORDER BY importance DESC, updated_at DESC LIMIT 1",
        )
        .bind(candidate.character_id)
        .bind(candidate.canonical_hash)
        .fetch_optional(&mut **transaction)
        .await?;

        let Some(row) = row else {
            return Ok(None);
        };

        let id: i64 = row.get("id");
        let existing_importance: f64 = row.get("importance");
        let evidence_count: i64 = row.get("evidence_count");
        let best_importance = existing_importance.max(candidate.importance);
        let tier = if best_importance >= 0.8 {
            "core"
        } else {
            "ephemeral"
        };

        sqlx::query(
            "UPDATE memories \
             SET updated_at = ?, last_seen_at = ?, evidence_count = ?, importance = ?, tier = ? \
             WHERE id = ?",
        )
        .bind(candidate.now)
        .bind(candidate.now)
        .bind(evidence_count.saturating_add(1))
        .bind(best_importance)
        .bind(tier)
        .bind(id)
        .execute(&mut **transaction)
        .await?;

        Self::insert_memory_operation(transaction, MemoryOperationRecord {
            character_id: candidate.character_id,
            operation_type: "deduplicate_exact",
            actor: "memory_pipeline",
            memory_id: Some(id),
            proposal_id: None,
            before_json: None,
            after_json: Some(
                serde_json::json!({ "importance": best_importance, "evidence_count": evidence_count.saturating_add(1) })
                    .to_string(),
            ),
        })
        .await?;
        Ok(Some(id))
    }

    async fn upsert_entity_slot_memory(
        transaction: &mut sqlx::Transaction<'_, Sqlite>,
        candidate: &NewMemoryCandidate<'_>,
    ) -> Result<Option<i64>> {
        let Some(entity_key) = candidate.metadata.entity_key.as_deref() else {
            return Ok(None);
        };

        let row = sqlx::query(
            "SELECT id, content, importance, evidence_count, first_seen_at FROM memories \
             WHERE character_id = ? AND memory_type = ? AND entity_key = ? AND status = 'active' \
             ORDER BY importance DESC, updated_at DESC LIMIT 1",
        )
        .bind(candidate.character_id)
        .bind(&candidate.metadata.memory_type)
        .bind(entity_key)
        .fetch_optional(&mut **transaction)
        .await?;

        let Some(row) = row else {
            return Ok(None);
        };

        let id: i64 = row.get("id");
        let existing_content: String = row.get("content");
        // Never replace a filtered legacy entry or copy it into an audit record.
        crate::moderation::check_text(&existing_content)?;
        let existing_importance: f64 = row.get("importance");
        let evidence_count: i64 = row.get("evidence_count");
        let first_seen_at: i64 = row.get("first_seen_at");
        let best_importance = existing_importance.max(candidate.importance);
        let tier = if best_importance >= 0.8 {
            "core"
        } else {
            "ephemeral"
        };
        let merged_content = candidate
            .metadata
            .canonical_content
            .as_deref()
            .unwrap_or(candidate.content)
            .trim()
            .to_string();
        if merged_content != existing_content {
            sqlx::query(
                "UPDATE memories \
                 SET content = ?, embedding = ?, updated_at = ?, importance = ?, tier = ?, confidence = ?, \
                     last_seen_at = ?, evidence_count = ?, canonical_hash = ? \
                 WHERE id = ?",
            )
            .bind(&merged_content)
            .bind(candidate.embedding_bytes)
            .bind(candidate.now)
            .bind(best_importance)
            .bind(tier)
            .bind(DREAM_CONFIDENCE_AUTO_APPLY)
            .bind(candidate.now)
            .bind(evidence_count.saturating_add(1))
            .bind(candidate.canonical_hash)
            .bind(id)
            .execute(&mut **transaction)
            .await?;
        } else {
            sqlx::query(
                "UPDATE memories \
                 SET updated_at = ?, importance = ?, tier = ?, confidence = ?, last_seen_at = ?, evidence_count = ? \
                 WHERE id = ?",
            )
            .bind(candidate.now)
            .bind(best_importance)
            .bind(tier)
            .bind(DREAM_CONFIDENCE_AUTO_APPLY)
            .bind(candidate.now)
            .bind(evidence_count.saturating_add(1))
            .bind(id)
            .execute(&mut **transaction)
            .await?;
        }

        Self::insert_memory_operation(transaction, MemoryOperationRecord {
            character_id: candidate.character_id,
            operation_type: "entity_slot_upsert",
            actor: "memory_pipeline",
            memory_id: Some(id),
            proposal_id: None,
            before_json: Some(
                serde_json::json!({ "content": existing_content, "first_seen_at": first_seen_at })
                    .to_string(),
            ),
            after_json: Some(
                serde_json::json!({ "content": merged_content, "last_seen_at": candidate.now, "evidence_count": evidence_count.saturating_add(1) })
                    .to_string(),
            ),
        })
        .await?;
        Ok(Some(id))
    }

    async fn insert_active_memory(
        transaction: &mut sqlx::Transaction<'_, Sqlite>,
        candidate: &NewMemoryCandidate<'_>,
    ) -> Result<i64> {
        let tier = if candidate.importance >= 0.8 {
            "core"
        } else {
            "ephemeral"
        };
        let storage_content = candidate
            .metadata
            .canonical_content
            .as_deref()
            .unwrap_or(candidate.content)
            .trim()
            .to_string();

        let result = sqlx::query(
            "INSERT INTO memories \
             (content, embedding, created_at, updated_at, importance, character_id, tier, \
              memory_type, entity_key, status, confidence, first_seen_at, last_seen_at, evidence_count, \
              source_kind, source_refs, canonical_hash) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, 1, 'extractor', '[]', ?)",
        )
        .bind(&storage_content)
        .bind(candidate.embedding_bytes)
        .bind(candidate.now)
        .bind(candidate.now)
        .bind(candidate.importance)
        .bind(candidate.character_id)
        .bind(tier)
        .bind(&candidate.metadata.memory_type)
        .bind(candidate.metadata.entity_key.as_deref())
        .bind(DREAM_CONFIDENCE_AUTO_APPLY)
        .bind(candidate.now)
        .bind(candidate.now)
        .bind(candidate.canonical_hash)
        .execute(&mut **transaction)
        .await?;

        let id = result.last_insert_rowid();
        Self::insert_memory_operation(transaction, MemoryOperationRecord {
            character_id: candidate.character_id,
            operation_type: "insert_active",
            actor: "memory_pipeline",
            memory_id: Some(id),
            proposal_id: None,
            before_json: None,
            after_json: Some(
                serde_json::json!({ "content": storage_content, "memory_type": candidate.metadata.memory_type, "entity_key": candidate.metadata.entity_key })
                    .to_string(),
            ),
        })
        .await?;
        Ok(id)
    }

    /// Return all memory content strings for a given character (used for dedup in extraction).
    pub async fn get_all_memory_contents(&self, character_id: &str) -> Result<Vec<String>> {
        let rows = sqlx::query(
            "SELECT content FROM memories WHERE character_id = ? AND tier != 'invalidated' AND status = 'active' ORDER BY importance DESC LIMIT 50",
        )
        .bind(character_id)
        .fetch_all(&self.db)
        .await?;
        Ok(rows
            .iter()
            .map(|r| r.get::<String, _>("content"))
            .filter(|text| !crate::moderation::is_blocked(text))
            .collect())
    }

    // Compare embeddings outside the write transaction. Exact or keyed matches
    // take precedence and do not require loading a character's vector history.
    async fn find_semantic_duplicate(
        &self,
        candidate: &NewMemoryCandidate<'_>,
        embedding: &[f32],
    ) -> Result<Option<(i64, Vec<u8>)>> {
        let rows = sqlx::query_as::<_, (i64, Vec<u8>)>(
            "SELECT id, embedding FROM memories
             WHERE character_id = ? AND tier != 'invalidated' AND status = 'active'
             AND NOT EXISTS (
                 SELECT 1 FROM memories WHERE character_id = ? AND status = 'active'
                 AND (canonical_hash = ? OR (memory_type = ? AND entity_key = ?))
             )",
        )
        .bind(candidate.character_id)
        .bind(candidate.character_id)
        .bind(candidate.canonical_hash)
        .bind(&candidate.metadata.memory_type)
        .bind(candidate.metadata.entity_key.as_deref())
        .fetch_all(&self.db)
        .await?;

        Ok(rows.into_iter().find(|(_, bytes)| {
            bincode::deserialize::<Vec<f32>>(bytes).is_ok_and(|existing| {
                existing.len() == embedding.len()
                    && cosine_similarity(embedding, &existing) > DEDUP_THRESHOLD
            })
        }))
    }

    async fn upgrade_semantic_duplicate(
        transaction: &mut sqlx::Transaction<'_, Sqlite>,
        candidate: &NewMemoryCandidate<'_>,
        duplicate: Option<(i64, Vec<u8>)>,
    ) -> Result<bool> {
        let Some((id, embedding)) = duplicate else {
            return Ok(false);
        };
        // A manual edit or archive may have superseded the selected vector.
        let updated = sqlx::query(
            "UPDATE memories SET updated_at = ?, importance = MAX(COALESCE(importance, 0.5), ?),
             tier = CASE WHEN importance >= 0.8 OR ? >= 0.8 THEN 'core' ELSE 'ephemeral' END
             WHERE id = ? AND character_id = ? AND embedding = ?
             AND tier != 'invalidated' AND status = 'active'",
        )
        .bind(candidate.now)
        .bind(candidate.importance)
        .bind(candidate.importance)
        .bind(id)
        .bind(candidate.character_id)
        .bind(embedding)
        .execute(&mut **transaction)
        .await?;
        Ok(updated.rows_affected() == 1)
    }

    // ── Smart Memory Importance ────────────────────────────

    /// Add a memory with an explicit importance score (0.0-1.0).
    /// Higher importance memories decay slower during search.
    pub async fn add_memory_with_importance(
        &self,
        content: &str,
        character_id: &str,
        importance: f64,
    ) -> Result<()> {
        self.add_memory_with_importance_unlocked(content, character_id, importance)
            .await
    }

    pub(crate) async fn add_memory_with_importance_unlocked(
        &self,
        content: &str,
        character_id: &str,
        importance: f64,
    ) -> Result<()> {
        self.add_memory_with_scope(content, character_id, importance, None)
            .await
    }

    pub(crate) async fn add_memory_with_scope(
        &self,
        content: &str,
        character_id: &str,
        importance: f64,
        scope: Option<&crate::chat::ownership::MemoryWriteScope>,
    ) -> Result<()> {
        // Ownership is checked before embedding so an unknown character costs
        // nothing and cannot leave an invisible row behind.
        let character_id = character_id.trim();
        if !self.memory_owner_exists(character_id).await? {
            tracing::warn!(
                target: "memory",
                "[Memory] Skipping write for unknown character '{}'",
                character_id
            );
            return Ok(());
        }
        // All extraction formats and the manual remember tool converge here.
        // Screen the full payload, including structured tags, before embedding.
        review_memory_text(content, scope).await?;
        let metadata = infer_memory_metadata(content);
        let storage_probe = metadata.canonical_content.as_deref().unwrap_or(content);
        let hash = canonical_hash(storage_probe);
        let embedding =
            crate::chat::ownership::until_memory_shutdown(scope, self.embed(storage_probe))
                .await
                .ok_or_else(|| anyhow::anyhow!("Chat memory task stopped during shutdown"))??;
        let embedding_bytes: Vec<u8> = bincode::serialize(&embedding)?;
        let candidate = NewMemoryCandidate {
            content,
            character_id,
            importance: importance.clamp(0.0, 1.0),
            embedding_bytes: &embedding_bytes,
            metadata: &metadata,
            canonical_hash: &hash,
            now: now_ts(),
        };
        let duplicate = self.find_semantic_duplicate(&candidate, &embedding).await?;

        // Commit the candidate, its effect and its audit record together.
        let _scope_guard = memory_scope_guard(scope).await?;
        let mut transaction = self.db.begin().await?;
        let Some(candidate_id) =
            Self::insert_memory_candidate(&mut transaction, &candidate).await?
        else {
            return Ok(());
        };
        let (decision, applied_id) = if let Some(id) =
            Self::refresh_exact_duplicate_by_hash(&mut transaction, &candidate).await?
        {
            ("duplicate", Some(id))
        } else if let Some(id) =
            Self::upsert_entity_slot_memory(&mut transaction, &candidate).await?
        {
            ("updated", Some(id))
        } else if Self::upgrade_semantic_duplicate(&mut transaction, &candidate, duplicate).await? {
            ("semantic_duplicate", None)
        } else {
            let id = Self::insert_active_memory(&mut transaction, &candidate).await?;
            ("inserted", Some(id))
        };
        sqlx::query(
            "UPDATE memory_candidates SET decision = ?, applied_memory_id = ?, decided_at = ? WHERE id = ?",
        )
        .bind(decision)
        .bind(applied_id)
        .bind(now_ts())
        .bind(candidate_id)
        .execute(&mut *transaction)
        .await?;
        transaction.commit().await?;
        if decision != "inserted" {
            return Ok(());
        }

        // After inserting, check for contradiction with existing memories in the 0.70-0.95 band.
        // The v2 path records review proposals instead of hiding old memories immediately.
        let _ = self
            .check_and_invalidate_contradictions(content, &embedding, character_id)
            .await;

        Ok(())
    }

    /// After storing a new memory, scan existing memories in the CONTRADICTION_BAND
    /// (similarity 0.70–0.95) and create review proposals for likely contradictions.
    ///
    /// Uses a lightweight negation-keyword heuristic — no LLM call needed. Dream Memory v2
    /// keeps the old memory active until a proposal is reviewed.
    pub async fn check_and_invalidate_contradictions(
        &self,
        new_content: &str,
        new_embedding: &[f32],
        character_id: &str,
    ) -> Result<usize> {
        let rows = sqlx::query(
            "SELECT id, content, embedding FROM memories \
             WHERE character_id = ? AND tier != 'invalidated' AND status = 'active' \
             AND created_at >= ? \
             ORDER BY created_at DESC LIMIT 200",
        )
        .bind(character_id)
        .bind(chrono::Utc::now().timestamp() - 90 * 24 * 3600) // last 90 days
        .fetch_all(&self.db)
        .await?;

        let mut invalidated = 0usize;
        for row in rows {
            let bytes: Vec<u8> = row.get("embedding");
            let Ok(existing_emb): Result<Vec<f32>, _> = bincode::deserialize(&bytes) else {
                continue;
            };
            let sim = cosine_similarity(new_embedding, &existing_emb);

            if (CONTRADICTION_BAND_LOW..CONTRADICTION_BAND_HIGH).contains(&sim) {
                let existing_content: String = row.get("content");
                if !crate::moderation::is_blocked(&existing_content)
                    && is_likely_contradiction(new_content, &existing_content)
                {
                    let id: i64 = row.get("id");
                    self.create_dream_proposal(DreamProposalInsert {
                        character_id,
                        proposal_type: "conflict_review",
                        status: "pending",
                        confidence: f64::from(sim),
                        title: "Review possible memory conflict",
                        rationale: "A new memory appears to contradict an existing active memory.",
                        source_memory_ids: &[id],
                        target_memory_id: Some(id),
                        proposed_content: Some(new_content),
                        proposed_memory_type: None,
                        proposed_entity_key: None,
                        impact: "Manual review required before invalidating or replacing the older memory.",
                    }, None)
                    .await?;
                    invalidated += 1;
                    tracing::info!(
                        target: "memory",
                        "[Memory] Created conflict proposal for memory id={}", id
                    );
                }
            }
        }
        Ok(invalidated)
    }

    // ── Memory CRUD (for viewer/editor UI) ────────────────

    /// List all memories for a character, paginated, ordered by creation time desc.
    /// Keep the stored base importance separately from the decayed display importance.
    pub async fn list_memories(
        &self,
        character_id: &str,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<MemoryRecord>> {
        let mut rows = sqlx::query_as::<_, MemoryRecord>(
            "SELECT id, content, created_at, importance, importance AS base_importance, tier, memory_type, entity_key, status, confidence, first_seen_at, last_seen_at, evidence_count \
             FROM memories WHERE character_id = ? AND status = 'active' ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
        )
        .bind(character_id)
        .bind(limit)
        .bind(offset)
        .fetch_all(&self.db)
        .await?;
        let now = now_ts();
        for row in &mut rows {
            if row.tier != "core" {
                row.importance *= decay_factor(now, row.created_at);
            }
        }
        Ok(rows)
    }

    /// Count total memories for a character.
    pub async fn count_memories(&self, character_id: &str) -> Result<i64> {
        let row: (i64,) = sqlx::query_as(
            "SELECT COUNT(*) FROM memories WHERE character_id = ? AND status = 'active'",
        )
        .bind(character_id)
        .fetch_one(&self.db)
        .await?;
        Ok(row.0)
    }

    /// Update and re-embed a memory. An explicit importance also syncs its tier;
    /// a content-only edit preserves both stored values, including a manually set tier.
    pub async fn update_memory(
        &self,
        id: i64,
        character_id: &str,
        content: &str,
        importance: impl Into<Option<f64>>,
    ) -> Result<()> {
        let importance = importance.into();
        let database_operation_guard = acquire_database_operation_read_guard().await;
        Self::ensure_database_operation_current(&database_operation_guard)?;
        if character_id.trim().is_empty() {
            anyhow::bail!("character_id must not be empty");
        }
        crate::moderation::review_text(content).await?;
        let embedding = self.embed(content).await?;
        let embedding_bytes: Vec<u8> = bincode::serialize(&embedding)?;
        let clamped = importance.map(|value| value.clamp(0.0, 1.0));
        let tier = clamped.map(|value| if value >= 0.8 { "core" } else { "ephemeral" });
        let metadata = infer_memory_metadata(content);
        let hash = canonical_hash(metadata.canonical_content.as_deref().unwrap_or(content));
        let now = now_ts();

        // Older installations can already contain relocated rows without a
        // source key. Keep the original digest before the first manual edit.
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        let original = sqlx::query_scalar::<_, String>(
            "SELECT content FROM memories WHERE id = ? AND character_id = ?
             AND status = 'active' AND original_content_hash IS NULL",
        )
        .bind(id)
        .bind(character_id)
        .fetch_optional(&mut *tx)
        .await?;
        let result = sqlx::query(
            "UPDATE memories SET content = ?, embedding = ?, importance = COALESCE(?, importance),
             tier = COALESCE(?, tier), memory_type = ?,
             entity_key = ?, canonical_hash = ?, updated_at = ?, last_seen_at = ?,
             original_content_hash = COALESCE(original_content_hash, ?)
             WHERE rowid = ? AND character_id = ? AND status = 'active'",
        )
        .bind(content)
        .bind(embedding_bytes)
        .bind(clamped)
        .bind(tier)
        .bind(metadata.memory_type)
        .bind(metadata.entity_key)
        .bind(hash)
        .bind(now)
        .bind(now)
        .bind(original.as_deref().map(original_content_hash))
        .bind(id)
        .bind(character_id)
        .execute(&mut *tx)
        .await?;

        if result.rows_affected() != 1 {
            anyhow::bail!(
                "memory {id} does not belong to character {character_id} or is not active"
            );
        }

        tx.commit().await?;
        Ok(())
    }

    /// Delete a memory by ID.
    pub async fn delete_memory(&self, id: i64, character_id: &str) -> Result<()> {
        let database_operation_guard = acquire_database_operation_read_guard().await;
        Self::ensure_database_operation_current(&database_operation_guard)?;
        if character_id.trim().is_empty() {
            anyhow::bail!("character_id must not be empty");
        }
        let result = sqlx::query(
            "UPDATE memories SET status = 'archived', updated_at = ? WHERE rowid = ? AND character_id = ? AND status = 'active'",
        )
            .bind(now_ts())
            .bind(id)
            .bind(character_id)
            .execute(&self.db)
            .await?;
        if result.rows_affected() != 1 {
            anyhow::bail!(
                "memory {id} does not belong to character {character_id} or is not active"
            );
        }
        Ok(())
    }

    /// Update a memory's tier (e.g. "core" or "ephemeral").
    pub async fn update_memory_tier(&self, id: i64, character_id: &str, tier: &str) -> Result<()> {
        let database_operation_guard = acquire_database_operation_read_guard().await;
        Self::ensure_database_operation_current(&database_operation_guard)?;
        if character_id.trim().is_empty() {
            anyhow::bail!("character_id must not be empty");
        }
        let result = sqlx::query(
            "UPDATE memories SET tier = ?, updated_at = ? WHERE rowid = ? AND character_id = ? AND status = 'active'",
        )
            .bind(tier)
            .bind(now_ts())
            .bind(id)
            .bind(character_id)
            .execute(&self.db)
            .await?;
        if result.rows_affected() != 1 {
            anyhow::bail!(
                "memory {id} does not belong to character {character_id} or is not active"
            );
        }
        Ok(())
    }

    /// Archive ephemeral memories whose effective importance (original × decay) has fallen
    /// below `threshold`. Core memories are never pruned.
    /// Returns the number of archived rows.
    pub async fn prune_decayed_memories(&self, character_id: &str, threshold: f64) -> Result<u64> {
        let database_operation_guard = acquire_database_operation_read_guard().await;
        Self::ensure_database_operation_current(&database_operation_guard)?;
        let now = chrono::Utc::now().timestamp();
        // Even relatively recent memories can already be below the threshold:
        // the initial weight varies. Visit active ephemeral rows in bounded ID
        // order and use the exact decay calculation rather than a max-weight age cutoff.
        let mut deleted = 0u64;
        let mut start_id = i64::MIN;
        loop {
            let rows = sqlx::query(
                "SELECT id, content, created_at, updated_at, importance FROM memories \
                 WHERE character_id = ? AND tier = 'ephemeral' AND status = 'active' \
                   AND id >= ? ORDER BY id LIMIT 256",
            )
            .bind(character_id)
            .bind(start_id)
            .fetch_all(&self.db)
            .await?;
            let Some(last_id) = rows.last().map(|row| row.get::<i64, _>("id")) else {
                break;
            };
            for row in rows {
                let id: i64 = row.get("id");
                let content: String = row.get("content");
                let created_at: i64 = row.get("created_at");
                let updated_at: i64 = row.get("updated_at");
                let importance: f64 = row.get("importance");
                let decay = decay_factor(now, created_at);
                if importance * decay < threshold {
                    let result = sqlx::query(
                        "UPDATE memories SET status = 'archived', updated_at = ? \
                         WHERE id = ? AND character_id = ? AND tier = 'ephemeral' AND status = 'active' \
                           AND created_at = ? AND updated_at = ? AND importance = ? AND content = ?",
                    )
                        .bind(now)
                        .bind(id)
                        .bind(character_id)
                        .bind(created_at)
                        .bind(updated_at)
                        .bind(importance)
                        .bind(content)
                        .execute(&self.db)
                        .await?;
                    deleted += u64::from(result.rows_affected() == 1);
                }
            }
            let Some(next_id) = last_id.checked_add(1) else {
                break;
            };
            start_id = next_id;
        }

        if deleted > 0 {
            tracing::info!(
                target: "memory",
                "[Memory] Pruned {} decayed ephemeral memories for '{}'",
                deleted, character_id
            );
        }
        Ok(deleted)
    }
}

/// Public record type returned to frontend via Tauri commands.
#[derive(Debug, Clone, serde::Serialize, sqlx::FromRow, specta::Type)]
pub struct MemoryRecord {
    pub id: i64,
    pub content: String,
    pub created_at: i64,
    pub importance: f64,
    pub base_importance: f64,
    pub tier: String,
    pub memory_type: String,
    pub entity_key: Option<String>,
    pub status: String,
    pub confidence: f64,
    pub first_seen_at: i64,
    pub last_seen_at: i64,
    pub evidence_count: i64,
}

/// Escape user input for FTS5 MATCH syntax.
/// Wraps each word in double quotes and joins with OR.
pub(crate) fn escape_fts5_query(query: &str) -> String {
    let words: Vec<String> = query
        .split_whitespace()
        .filter(|w| !w.is_empty())
        .map(|w| {
            // Remove any double quotes from the word to prevent injection
            w.replace('"', "")
        })
        .filter(|w| !w.is_empty())
        .map(|clean| format!("\"{}\"", clean))
        .collect();
    words.join(" OR ")
}

pub(crate) fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    let dot_product: f32 = a.iter().zip(b).map(|(x, y)| x * y).sum();
    let norm_a: f32 = a.iter().map(|x| x * x).sum::<f32>().sqrt();
    let norm_b: f32 = b.iter().map(|x| x * x).sum::<f32>().sqrt();

    if norm_a == 0.0 || norm_b == 0.0 {
        0.0
    } else {
        dot_product / (norm_a * norm_b)
    }
}

/// Lightweight contradiction heuristic: checks if one statement has negation markers
/// the other lacks. Catches "likes cats" vs "doesn't like cats" without an LLM call.
/// False-positive rate is acceptable — only triggers inside the 0.70–0.95 similarity band.
fn is_likely_contradiction(a: &str, b: &str) -> bool {
    const NEGATIONS: &[&str] = &[
        "not",
        "no",
        "never",
        "don't",
        "dont",
        "doesn't",
        "doesnt",
        "won't",
        "wont",
        "can't",
        "cant",
        "hate",
        "dislike",
        "不",
        "没",
        "从不",
        "不喜欢",
        "讨厌",
        "不想",
        "不会",
        "没有",
    ];
    let a_lower = a.to_lowercase();
    let b_lower = b.to_lowercase();
    let a_neg = NEGATIONS.iter().any(|n| a_lower.contains(n));
    let b_neg = NEGATIONS.iter().any(|n| b_lower.contains(n));
    // Contradiction = exactly one side has a negation marker
    a_neg != b_neg
}

#[cfg(test)]
fn test_embedding(text: &str) -> Vec<f32> {
    const DIM: usize = 64;

    let normalized = text.to_lowercase();
    let tokens: Vec<&str> = normalized.split_whitespace().collect();
    let mut vector = vec![0.0_f32; DIM];

    if tokens.is_empty() {
        return vector;
    }

    for token in tokens {
        let mut hash = 0xcbf29ce484222325_u64;
        for byte in token.as_bytes() {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x100000001b3);
        }

        let bucket = (hash as usize) % DIM;
        vector[bucket] += 1.0;
    }

    let norm = vector.iter().map(|value| value * value).sum::<f32>().sqrt();
    if norm > 0.0 {
        for value in &mut vector {
            *value /= norm;
        }
    }

    vector
}

#[cfg(test)]
mod tests;
