//! Hybrid search with reciprocal rank fusion of semantic and FTS5 candidates.

use super::{
    build_periodic_retrieval_observation, cosine_similarity, decay_factor, escape_fts5_query,
    memory_upgrade_config_path, now_ts, MemoryManager, MemoryRetrievalMode, MemorySearchResult,
    RetrievalCandidateStats, RetrievalEvalMetrics,
};
use crate::ai::context::MemorySnippet;
use anyhow::Result;
use futures::TryStreamExt;
use sqlx::{sqlite::SqliteRow, Row};
use std::{cmp::Ordering, collections::HashMap};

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
    let snippets: Vec<_> = fused
        .into_iter()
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

impl MemoryManager {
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

        Ok(sqlx::query(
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
        .await?)
    }
}
