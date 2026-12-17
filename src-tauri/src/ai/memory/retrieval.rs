//! Hybrid search with reciprocal rank fusion of semantic and FTS5 candidates.

use super::{
    build_periodic_retrieval_observation, cosine_similarity, decay_factor, escape_fts5_query,
    memory_upgrade_config_path, now_ts, MemoryManager, MemoryRetrievalMode, MemorySearchResult,
    RetrievalCandidateStats, RetrievalEvalMetrics,
};
use crate::ai::context::MemorySnippet;
use crate::ai::curiosity::{topic_kind, CuriosityItem};
use anyhow::Result;
use futures::TryStreamExt;
use sqlx::{sqlite::SqliteRow, Row};
use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
};

/// Minimum RRF score to be included in search results.
/// Prevents injecting completely irrelevant memories into the prompt.
/// At k=60, rank-1 score ≈ 0.0164, rank-60 ≈ 0.0083.
/// 0.008 filters out memories that appear only at the very bottom of one list.
const MIN_RRF_SCORE: f32 = 0.008;

/// Minimum cosine similarity (after time decay) for semantic search candidates.
/// Prevents semantically unrelated memories from entering the RRF pool at all.
const MIN_COSINE_SIMILARITY: f32 = 0.30;

pub(super) fn compare_scored_memory(
    left_score: f32,
    left: &MemorySnippet,
    right_score: f32,
    right: &MemorySnippet,
) -> Ordering {
    right_score
        .partial_cmp(&left_score)
        .unwrap_or(Ordering::Equal)
        .then_with(|| {
            right
                .importance
                .partial_cmp(&left.importance)
                .unwrap_or(Ordering::Equal)
        })
        .then_with(|| right.created_at.cmp(&left.created_at))
        .then_with(|| left.id.cmp(&right.id))
}

fn read_snippet(row: SqliteRow) -> sqlx::Result<MemorySnippet> {
    Ok(MemorySnippet {
        id: row.try_get("id")?,
        content: row.try_get("content")?,
        embedding: row.try_get("embedding")?,
        created_at: row.try_get("created_at")?,
        importance: row.try_get("importance")?,
        tier: row.try_get("tier")?,
    })
}

fn fuse_candidates(
    semantic: Vec<MemorySnippet>,
    keywords: Vec<MemorySnippet>,
    limit: usize,
    evaluate: bool,
) -> (Vec<MemorySnippet>, RetrievalCandidateStats) {
    let semantic_candidates = semantic.len();
    let bm25_candidates = keywords.len();
    let mut scores = HashMap::with_capacity(semantic_candidates + bm25_candidates);
    // Each source ranks from zero. A shared ID keeps the semantic row and gains both scores.
    for source in [semantic, keywords] {
        for (rank, snippet) in source.into_iter().enumerate() {
            let score = 1.0 / (60.0_f32 + rank as f32 + 1.0);
            scores.entry(snippet.id).or_insert((0.0, snippet)).0 += score;
        }
    }

    let mut fused: Vec<_> = scores.into_values().collect();
    let fused_candidates = fused.len();
    // Apply the policy to the bounded, deduplicated candidate set, not every
    // historical row. The memory browser still lists the original data.
    fused.retain(|(score, memory)| {
        *score >= MIN_RRF_SCORE && !crate::moderation::is_blocked(&memory.content)
    });
    fused.sort_by(|a, b| compare_scored_memory(a.0, &a.1, b.0, &b.1));
    let mut seen = HashSet::new();
    let snippets: Vec<_> = fused
        .into_iter()
        .filter(|(_, snippet)| {
            let text = snippet
                .content
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            !text.is_empty() && seen.insert(text)
        })
        .take(limit)
        .map(|(_, snippet)| snippet)
        .collect();
    let injected_count = snippets.len();
    let eval_metrics = evaluate.then(|| {
        // The memory primary key and the FTS rowid each appear once per result list.
        let overlap_count = semantic_candidates + bm25_candidates - fused_candidates;
        RetrievalEvalMetrics {
            overlap_count,
            semantic_only_count: semantic_candidates - overlap_count,
            bm25_only_count: bm25_candidates - overlap_count,
            filtered_out_count: fused_candidates - injected_count,
        }
    });
    (
        snippets,
        RetrievalCandidateStats {
            semantic_candidates,
            bm25_candidates,
            fused_candidates,
            injected_count,
            eval_metrics,
        },
    )
}

// SQLite's default tokenizer treats an uninterrupted Chinese sentence as one
// word. Use distinct adjacent Han pairs only when the FTS index has no hit.
fn han_pairs(text: &str) -> HashSet<(char, char)> {
    let mut pairs = HashSet::new();
    let mut previous = None;
    for c in text.chars().take(512) {
        if !matches!(c, '㐀'..='䶿' | '一'..='鿿') {
            previous = None;
            continue;
        }
        if let Some(p) = previous {
            if !matches!(
                (p, c),
                ('记', '得')
                    | ('記', '得')
                    | ('还', '记')
                    | ('還', '記')
                    | ('什', '么')
                    | ('什', '麼')
                    | ('我', '的')
                    | ('你', '的')
                    | ('我', '们')
                    | ('我', '們')
                    | ('那', '个')
                    | ('这', '个')
                    | ('上', '次')
                    | ('之', '前')
            ) {
                pairs.insert((p, c));
            }
        }
        previous = Some(c);
    }
    pairs
}

impl MemoryManager {
    pub(crate) async fn follow_up_topics(
        &self,
        character: &str,
    ) -> sqlx::Result<Vec<CuriosityItem>> {
        let rows = sqlx::query_as::<_, (String, String, f64, i64)>(
            "SELECT content, memory_type, coalesce(importance, 0.5), max(last_seen_at, updated_at, created_at) AS seen_at
             FROM memories WHERE character_id = ? AND status = 'active' AND tier != 'invalidated'
             AND memory_type IN ('plan','commitment','promise','experience','episode','event','fact','legacy_fact')
             ORDER BY seen_at DESC, id DESC LIMIT 48"
        ).bind(character).fetch_all(&self.db).await?;
        let now = chrono::Utc::now().timestamp();
        let mut candidates = Vec::new();
        for (raw, kind, importance, timestamp) in rows {
            let text = super::strip_structured_memory_prefix(&raw);
            if text.is_empty() || text.chars().count() > 240 || crate::moderation::is_blocked(&raw)
            {
                continue;
            }
            let Some(source) = topic_kind(&kind, text) else {
                continue;
            };
            let days = now.saturating_sub(timestamp).max(0) / 86400;
            // A stale relative date like "tomorrow" must not become a new reminder.
            if source == "plan" && timestamp > 0 && days > 45 {
                continue;
            }
            let base = if source == "plan" { 0.65 } else { 0.5 };
            let recent = if timestamp > 0 && days <= 7 {
                0.12
            } else {
                0.0
            };
            candidates.push(CuriosityItem {
                topic: text.split_whitespace().collect::<Vec<_>>().join(" "),
                relevance: base + recent + 0.2 * importance.clamp(0.0, 1.0) as f32,
                source: source.into(),
                created_at: timestamp.max(0) as u64,
            });
        }
        candidates.sort_by(|a, b| b.relevance.total_cmp(&a.relevance));
        Ok(candidates)
    }

    pub async fn search_memories(
        &self,
        query: &str,
        limit: usize,
        character_id: &str,
    ) -> Result<Vec<MemorySnippet>> {
        Ok(self
            .search_memories_with_status(query, limit, character_id)
            .await?
            .snippets)
    }

    pub async fn search_memories_with_status(
        &self,
        query: &str,
        limit: usize,
        character_id: &str,
    ) -> Result<MemorySearchResult> {
        crate::moderation::check_text(query)?;
        let candidate_limit = limit.saturating_mul(2);
        let (semantic, mode) = match self
            .semantic_search(query, candidate_limit, character_id)
            .await
        {
            Ok(results) => (results, MemoryRetrievalMode::Ready),
            Err(error) => {
                tracing::debug!(target: "memory", "[Memory] Semantic retrieval unavailable; continuing with keyword search: {}", error);
                (Vec::new(), MemoryRetrievalMode::Unavailable)
            }
        };
        let keywords = self
            .bm25_search(query, character_id, candidate_limit)
            .await
            .unwrap_or_default();
        let config = crate::config::load_memory_upgrade_config(&memory_upgrade_config_path());
        let (snippets, stats) =
            fuse_candidates(semantic, keywords, limit, config.retrieval_eval_enabled);
        if config.observability_enabled && !query.trim().is_empty() {
            let observation =
                build_periodic_retrieval_observation(character_id.trim(), query.trim(), &stats);
            if let Err(error) = self.record_memory_retrieval_observation(observation).await {
                tracing::debug!(target: "memory", "[Memory] Failed to record retrieval metrics: {error}");
            }
        }
        Ok(MemorySearchResult { snippets, mode })
    }

    /// Pure semantic (embedding) search with time decay, respecting tier.
    async fn semantic_search(
        &self,
        query: &str,
        limit: usize,
        character_id: &str,
    ) -> Result<Vec<MemorySnippet>> {
        let query_embedding = self.embed(query).await?;
        let mut rows = sqlx::query(
            "SELECT id, content, embedding, created_at, importance, tier
             FROM memories WHERE character_id = ? AND tier != 'invalidated' AND status = 'active'",
        )
        .bind(character_id)
        .try_map(read_snippet)
        .fetch(&self.db);

        let now = now_ts();
        let mut scored = Vec::new();
        while let Some(memory) = rows.try_next().await? {
            // A malformed or obsolete vector should not disable valid matches in the same library.
            let Ok(embedding) = bincode::deserialize::<Vec<f32>>(&memory.embedding) else {
                continue;
            };
            if embedding.len() != query_embedding.len() {
                continue;
            }
            let similarity = cosine_similarity(&query_embedding, &embedding);
            let decay = if memory.tier == "core" {
                1.0
            } else {
                decay_factor(now, memory.created_at) as f32
            };
            let score = similarity * decay;
            if score.is_finite() && score >= MIN_COSINE_SIMILARITY {
                scored.push((score, memory));
            }
        }
        scored.sort_by(|a, b| compare_scored_memory(a.0, &a.1, b.0, &b.1));
        Ok(scored
            .into_iter()
            .take(limit)
            .map(|(_, memory)| memory)
            .collect())
    }

    /// Retrieve the ranked rows in one character-scoped query.
    async fn bm25_search(
        &self,
        query: &str,
        character_id: &str,
        limit: usize,
    ) -> Result<Vec<MemorySnippet>> {
        let fts_query = escape_fts5_query(query);
        if fts_query.is_empty() {
            return Ok(Vec::new());
        }

        let exact = sqlx::query(
            "SELECT m.id, m.content, m.embedding, m.created_at, m.importance, m.tier
             FROM memories_fts f JOIN memories m ON m.id = f.rowid
             WHERE memories_fts MATCH ? AND m.character_id = ?
               AND m.tier != 'invalidated' AND m.status = 'active'
             ORDER BY bm25(memories_fts), m.id
             LIMIT ?",
        )
        .bind(fts_query)
        .bind(character_id)
        .bind(i64::try_from(limit).unwrap_or(i64::MAX))
        .try_map(read_snippet)
        .fetch_all(&self.db)
        .await?;
        if !exact.is_empty() || limit == 0 {
            return Ok(exact);
        }
        let terms = han_pairs(query);
        if terms.is_empty() {
            return Ok(exact);
        }
        let mut matches = Vec::new();
        let mut rows = sqlx::query(
            "SELECT id, content, embedding, created_at, importance, tier FROM memories
             WHERE character_id = ? AND tier != 'invalidated' AND status = 'active'
             ORDER BY (tier = 'core') DESC, created_at DESC, id DESC LIMIT 256",
        )
        .bind(character_id)
        .fetch(&self.db);
        while let Some(row) = rows.try_next().await? {
            let text: &str = row.try_get("content")?;
            let pairs = han_pairs(text);
            let overlap = terms.intersection(&pairs).count();
            if overlap >= terms.len().min(2) {
                matches.push((overlap as f32, read_snippet(row)?));
            }
        }
        matches.sort_by(|a, b| compare_scored_memory(a.0, &a.1, b.0, &b.1));
        Ok(matches.into_iter().take(limit).map(|(_, m)| m).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn chinese_fallback_preserves_owner_and_filters_duplicate_or_retired_facts() {
        let db = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query("CREATE TABLE memories(id INTEGER PRIMARY KEY, content TEXT, character_id TEXT,
            status TEXT, tier TEXT, embedding BLOB DEFAULT X'', created_at INTEGER DEFAULT 1, importance REAL DEFAULT 1.0)")
            .execute(&db).await.unwrap();
        sqlx::query("CREATE VIRTUAL TABLE memories_fts USING fts5(content)")
            .execute(&db)
            .await
            .unwrap();
        for (owner, status, tier, text) in [
            ("a", "active", "core", "他在准备钢琴比赛"),
            ("a", "active", "core", " 他在准备钢琴比赛 "),
            ("a", "active", "core", "他喜欢钢琴比赛的氛围"),
            ("a", "active", "core", "上次我们散步"),
            ("a", "retired", "core", "钢琴比赛时间已取消"),
            ("a", "active", "invalidated", "钢琴比赛旧地址"),
            ("b", "active", "core", "别人的钢琴比赛"),
        ] {
            let id = sqlx::query(
                "INSERT INTO memories(character_id,status,tier,content) VALUES (?,?,?,?)",
            )
            .bind(owner)
            .bind(status)
            .bind(tier)
            .bind(text)
            .execute(&db)
            .await
            .unwrap()
            .last_insert_rowid();
            sqlx::query("INSERT INTO memories_fts(rowid, content) VALUES (?,?)")
                .bind(id)
                .bind(text)
                .execute(&db)
                .await
                .unwrap();
        }
        let manager = MemoryManager::new(db);
        let rows = manager
            .bm25_search("还记得上次的钢琴比赛吗？", "a", 10)
            .await
            .unwrap();
        let (selected, _) = fuse_candidates(Vec::new(), rows, 5, false);
        assert_eq!(
            selected.iter().map(|m| m.id).collect::<Vec<_>>(),
            vec![1, 3]
        );
        assert!(manager
            .bm25_search("你还记得什么？", "a", 10)
            .await
            .unwrap()
            .is_empty());
    }
}
