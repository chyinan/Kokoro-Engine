//! Consolidation, model-assisted discovery and the dream job lifecycle.

use super::{
    acquire_database_operation_read_guard, canonical_hash, cosine_similarity,
    infer_memory_metadata, memory_scope_guard, now_ts, proposal_ids_json, review_memory_text,
    strip_structured_memory_prefix, DreamMemoryVersion, DreamProposalInsert, MemoryDreamJobRecord,
    MemoryDreamRunResult, MemoryManager, MemoryOperationRecord, DREAM_CONFIDENCE_AUTO_APPLY,
};
use anyhow::Result;
use serde::Deserialize;
use sqlx::Row;
use std::collections::{HashMap, HashSet};

const DREAM_SEMANTIC_AUTO_MERGE_THRESHOLD: f32 = 0.97;
const DREAM_SEMANTIC_REVIEW_THRESHOLD: f32 = 0.90;
const DREAM_LLM_DISCOVERY_BATCH_SIZE: usize = 48;
const DREAM_LLM_DISCOVERY_BATCH_OVERLAP: usize = 8;
const DREAM_LLM_DISCOVERY_MIN_CONFIDENCE: f64 = 0.70;
const DREAM_LLM_DISCOVERY_MAX_PROPOSALS_PER_RUN: i64 = 24;

struct DreamAutoMergeRequest<'a> {
    character_id: &'a str,
    entries: &'a [&'a DreamCandidateEntry],
    proposal_type: &'a str,
    title: &'a str,
    rationale: &'a str,
    confidence: f64,
    proposed_content_override: Option<&'a str>,
    preferred_keeper_id: Option<i64>,
}

#[derive(Debug, Clone)]
pub(super) struct DreamCandidateEntry {
    id: i64,
    content: String,
    embedding: Vec<f32>,
    created_at: i64,
    updated_at: i64,
    importance: f64,
    tier: String,
    memory_type: String,
    entity_key: Option<String>,
    canonical_hash: Option<String>,
    evidence_count: i64,
}

#[derive(Debug, Clone, Deserialize)]
struct DreamPairAssessment {
    decision: String,
    confidence: f64,
    #[serde(default)]
    canonical_memory_id: Option<i64>,
    #[serde(default)]
    merged_memory: Option<String>,
    #[serde(default)]
    rationale: Option<String>,
    #[serde(default)]
    memory_type: Option<String>,
    #[serde(default)]
    entity_key: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct DreamDiscoveryProposal {
    #[serde(default)]
    source_memory_ids: Vec<i64>,
    #[serde(default)]
    decision: String,
    #[serde(default)]
    confidence: f64,
    #[serde(default)]
    canonical_memory_id: Option<i64>,
    #[serde(default)]
    proposed_content: Option<String>,
    #[serde(default)]
    memory_type: Option<String>,
    #[serde(default)]
    entity_key: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct DreamDiscoveryResponse {
    #[serde(default)]
    proposals: Vec<DreamDiscoveryProposal>,
}

fn strip_code_fences_for_memory_json(response: &str) -> &str {
    let trimmed = response.trim();
    if trimmed.starts_with("```") {
        let after_open = trimmed
            .strip_prefix("```json")
            .or_else(|| trimmed.strip_prefix("```"))
            .unwrap_or(trimmed)
            .trim_start_matches('\n')
            .trim_start();
        if let Some(end) = after_open.rfind("```") {
            return after_open[..end].trim();
        }
    }
    trimmed
}

fn interrupted_dream_sql(table: &str) -> String {
    format!(
        "UPDATE {table} \
         SET status = 'interrupted', finished_at = ?, error = ? \
         WHERE status = 'running'"
    )
}

impl MemoryManager {
    pub async fn mark_interrupted_dream_jobs(&self) -> Result<u64> {
        let sql = interrupted_dream_sql("main.memory_dream_jobs");
        let result = sqlx::query(&sql)
            .bind(now_ts())
            .bind("Dream job was interrupted before completion.")
            .execute(&self.db)
            .await?;
        Ok(result.rows_affected())
    }

    pub(crate) async fn recover_imported_dream_jobs(
        connection: &mut sqlx::SqliteConnection,
    ) -> Result<u64, sqlx::Error> {
        let sql = interrupted_dream_sql("import_db.memory_dream_jobs");
        let result = sqlx::query(&sql)
            .bind(now_ts())
            .bind("Dream job was interrupted before completion.")
            .execute(connection)
            .await?;
        Ok(result.rows_affected())
    }

    pub async fn has_dream_job_since(
        &self,
        character_id: &str,
        trigger: &str,
        since_ts: i64,
    ) -> Result<bool> {
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM memory_dream_jobs \
             WHERE character_id = ? AND trigger = ? AND started_at >= ?",
        )
        .bind(character_id)
        .bind(trigger)
        .bind(since_ts)
        .fetch_one(&self.db)
        .await?;
        Ok(count > 0)
    }

    pub(super) async fn load_dream_entries(
        &self,
        character_id: &str,
    ) -> Result<Vec<DreamCandidateEntry>> {
        let rows = sqlx::query(
            "SELECT id, content, embedding, created_at, updated_at, importance, tier, memory_type, \
                    entity_key, canonical_hash, evidence_count \
             FROM memories \
             WHERE character_id = ? AND tier != 'invalidated' AND status = 'active'",
        )
        .bind(character_id)
        .fetch_all(&self.db)
        .await?;

        let mut entries = Vec::new();
        for row in rows {
            let bytes: Vec<u8> = row.get("embedding");
            let Ok(embedding) = bincode::deserialize::<Vec<f32>>(&bytes) else {
                continue;
            };
            let content: String = row.get("content");
            let memory_type: String = row.get("memory_type");
            let entity_key: Option<String> = row.get("entity_key");
            // A legacy row can stay in the shared library without becoming a
            // prompt, proposal or automatic merge input in the current edition.
            if crate::moderation::is_blocked(&content)
                || crate::moderation::is_blocked(&memory_type)
                || entity_key
                    .as_deref()
                    .is_some_and(crate::moderation::is_blocked)
            {
                continue;
            }
            entries.push(DreamCandidateEntry {
                id: row.get("id"),
                content,
                embedding,
                created_at: row.get("created_at"),
                updated_at: row.get("updated_at"),
                importance: row.get("importance"),
                tier: row.get("tier"),
                memory_type,
                entity_key,
                canonical_hash: row.get("canonical_hash"),
                evidence_count: row.get("evidence_count"),
            });
        }
        Ok(entries)
    }

    fn choose_dream_keeper<'a>(
        &self,
        entries: &'a [&DreamCandidateEntry],
    ) -> &'a DreamCandidateEntry {
        entries
            .iter()
            .copied()
            .max_by(|a, b| {
                let a_core = if a.tier == "core" { 1 } else { 0 };
                let b_core = if b.tier == "core" { 1 } else { 0 };
                a_core
                    .cmp(&b_core)
                    .then_with(|| {
                        a.importance
                            .partial_cmp(&b.importance)
                            .unwrap_or(std::cmp::Ordering::Equal)
                    })
                    .then_with(|| a.evidence_count.cmp(&b.evidence_count))
                    .then_with(|| a.updated_at.cmp(&b.updated_at))
            })
            .expect("dream keeper requires non-empty entries")
    }

    fn choose_dream_keeper_with_preference<'a>(
        &self,
        entries: &'a [&DreamCandidateEntry],
        preferred_id: Option<i64>,
    ) -> &'a DreamCandidateEntry {
        if let Some(preferred_id) = preferred_id {
            if let Some(entry) = entries
                .iter()
                .copied()
                .find(|entry| entry.id == preferred_id)
            {
                return entry;
            }
        }
        self.choose_dream_keeper(entries)
    }

    async fn auto_merge_dream_group(
        &self,
        request: DreamAutoMergeRequest<'_>,
        scope: Option<&crate::chat::ownership::MemoryWriteScope>,
    ) -> Result<i64> {
        let DreamAutoMergeRequest {
            character_id,
            entries,
            proposal_type,
            title,
            rationale,
            confidence,
            proposed_content_override,
            preferred_keeper_id,
        } = request;

        if entries.len() < 2 {
            return Ok(0);
        }

        let keeper = self.choose_dream_keeper_with_preference(entries, preferred_keeper_id);
        let source_ids: Vec<i64> = entries.iter().map(|entry| entry.id).collect();
        let superseded_ids: Vec<i64> = source_ids
            .iter()
            .copied()
            .filter(|id| *id != keeper.id)
            .collect();
        if superseded_ids.is_empty() {
            return Ok(0);
        }

        let evidence_count: i64 = entries
            .iter()
            .map(|entry| entry.evidence_count.max(1))
            .sum();
        let max_importance = entries
            .iter()
            .map(|entry| entry.importance)
            .fold(0.0_f64, f64::max);
        let first_seen_at = entries
            .iter()
            .map(|entry| entry.created_at)
            .min()
            .unwrap_or(keeper.created_at);
        let last_seen_at = entries
            .iter()
            .map(|entry| entry.updated_at.max(entry.created_at))
            .max()
            .unwrap_or(keeper.updated_at);
        let tier = if entries.iter().any(|entry| entry.tier == "core") {
            "core"
        } else {
            "ephemeral"
        };
        let metadata = infer_memory_metadata(&keeper.content);
        let merged_content = proposed_content_override
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .or_else(|| metadata.canonical_content.clone())
            .unwrap_or_else(|| keeper.content.clone());
        crate::moderation::check_text(&merged_content)?;
        crate::moderation::check_text(rationale)?;

        // Capture revisions before the potentially slow embedding call so a
        // concurrent manual edit cannot be mistaken for the input snapshot.
        let source_memory_versions = self
            .capture_dream_memory_versions(&source_ids, Some(keeper.id))
            .await?;
        let expected_versions: HashMap<i64, DreamMemoryVersion> =
            serde_json::from_str(&source_memory_versions)?;

        // The keeper's content may be replaced by an LLM-produced merge. Keep
        // the semantic index and deduplication fingerprint in sync with that
        // final content before any row is promoted.
        let merged_embedding = self.embed(&merged_content).await?;
        let merged_embedding_bytes = bincode::serialize(&merged_embedding)?;
        let merged_hash = canonical_hash(&merged_content);
        let _scope = memory_scope_guard(scope).await?;
        let mut transaction = self.db.begin().await?;
        let now = now_ts();

        let keeper_result = sqlx::query(
            "UPDATE memories \
             SET content = ?, embedding = ?, canonical_hash = ?, importance = ?, tier = ?, confidence = ?, first_seen_at = ?, \
                 last_seen_at = ?, evidence_count = ?, updated_at = ?, supersedes = ? \
             WHERE id = ? AND character_id = ? AND status = 'active' AND updated_at = ? AND content = ?",
        )
        .bind(&merged_content)
        .bind(merged_embedding_bytes)
        .bind(merged_hash)
        .bind(max_importance)
        .bind(tier)
        .bind(confidence.clamp(0.0, 1.0))
        .bind(first_seen_at)
        .bind(last_seen_at)
        .bind(evidence_count)
        .bind(now)
        .bind(proposal_ids_json(&superseded_ids)?)
        .bind(keeper.id)
        .bind(character_id)
        .bind(expected_versions[&keeper.id].updated_at)
        .bind(&keeper.content)
        .execute(&mut *transaction)
        .await?;
        if keeper_result.rows_affected() != 1 {
            anyhow::bail!("dream merge keeper is no longer active for character {character_id}");
        }

        for superseded_id in &superseded_ids {
            let result = sqlx::query(
                "UPDATE memories SET status = 'superseded', updated_at = ?, supersedes = ? WHERE id = ? AND character_id = ? AND status = 'active' AND updated_at = ? AND content = ?",
            )
            .bind(now)
            .bind(proposal_ids_json(&[keeper.id])?)
            .bind(superseded_id)
            .bind(character_id)
            .bind(expected_versions[superseded_id].updated_at)
            .bind(
                entries
                    .iter()
                    .find(|entry| entry.id == *superseded_id)
                    .map(|entry| entry.content.as_str())
                    .unwrap_or_default(),
            )
            .execute(&mut *transaction)
            .await?;
            if result.rows_affected() != 1 {
                anyhow::bail!("dream merge source memory {superseded_id} is no longer active for character {character_id}");
            }
        }

        let proposal_id = Self::insert_dream_proposal(
            &mut transaction,
            DreamProposalInsert {
                character_id,
                proposal_type,
                status: "auto_applied",
                confidence,
                title,
                rationale,
                source_memory_ids: &source_ids,
                target_memory_id: Some(keeper.id),
                proposed_content: Some(&merged_content),
                proposed_memory_type: Some(&keeper.memory_type),
                proposed_entity_key: keeper.entity_key.as_deref(),
                impact:
                    "Auto-merged duplicate active memories; source rows were marked superseded.",
            },
            &source_memory_versions,
        )
        .await?;

        Self::insert_memory_operation(
            &mut transaction,
            MemoryOperationRecord {
                character_id,
                operation_type: proposal_type,
                actor: "dreaming",
                memory_id: Some(keeper.id),
                proposal_id: Some(proposal_id),
                before_json: Some(
                    serde_json::json!({ "source_memory_ids": source_ids }).to_string(),
                ),
                after_json: Some(
                    serde_json::json!({ "keeper_id": keeper.id, "superseded_ids": superseded_ids })
                        .to_string(),
                ),
            },
        )
        .await?;
        transaction.commit().await?;
        Ok(1)
    }

    async fn create_semantic_review_proposal(
        &self,
        character_id: &str,
        a: &DreamCandidateEntry,
        b: &DreamCandidateEntry,
        similarity: f32,
        scope: Option<&crate::chat::ownership::MemoryWriteScope>,
    ) -> Result<i64> {
        let pair_entries = [a, b];
        let keeper = self.choose_dream_keeper(&pair_entries);
        self.create_dream_proposal(DreamProposalInsert {
            character_id,
            proposal_type: "semantic_review",
            status: "pending",
            confidence: f64::from(similarity),
            title: "Review similar memories",
            rationale:
                "These memories are semantically similar but below the automatic merge threshold.",
            source_memory_ids: &[a.id, b.id],
            target_memory_id: Some(keeper.id),
            proposed_content: Some(&keeper.content),
            proposed_memory_type: Some(&keeper.memory_type),
            proposed_entity_key: keeper.entity_key.as_deref(),
            impact: "Manual review required before superseding either memory.",
        }, scope)
        .await
    }

    pub(super) fn build_llm_discovery_prompt(
        &self,
        entries: &[&DreamCandidateEntry],
        target_language: Option<&str>,
    ) -> String {
        let language_rule = target_language
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|language| {
                format!(
                    "Write proposed_content in {language}. Preserve proper nouns and exact user-provided identifiers."
                )
            })
            .unwrap_or_else(|| {
                "Write proposed_content in the same language as the relevant memories.".to_string()
            });

        let mut list = String::new();
        for entry in entries {
            let created = entry.created_at;
            let key = entry.entity_key.as_deref().unwrap_or("");
            let content = strip_structured_memory_prefix(&entry.content);
            list.push_str(&format!(
                "- id: {}\n  created_at: {}\n  type: {}\n  key: {}\n  importance: {:.2}\n  content: {}\n",
                entry.id, created, entry.memory_type, key, entry.importance, content
            ));
        }

        format!(
            "You are the Dream Discovery pass for a long-term memory system.\n\
             Your job is to discover non-obvious duplicate or mergeable memories that simple embeddings may miss.\n\
             Look for equivalent meaning across different wording, languages, abstraction levels, aliases, and time phrasing.\n\
             General preservation rule: when a group represents the same durable history, origin, identity, commitment, preference origin, relationship state, or other personally meaningful milestone, choose the earliest source as canonical_memory_id and treat later repeats as evidence. Use a newer source as canonical only when it is a correction or a clearly better updated fact.\n\
             Do not propose merges for memories that are merely about the same broad topic.\n\
             Do not delete or decide final state; only propose review groups.\n\
             {language_rule}\n\n\
             Return ONLY JSON in this schema:\n\
             {{\"proposals\":[{{\"source_memory_ids\":[1,2],\"canonical_memory_id\":1,\"decision\":\"duplicate|merge|conflict|update\",\"confidence\":0.0,\"proposed_content\":\"optional canonical memory\",\"memory_type\":\"optional\",\"entity_key\":\"optional\"}}]}}\n\n\
             Memory entries:\n{list}"
        )
    }

    async fn run_llm_discovery_batch(
        &self,
        character_id: &str,
        entries: &[&DreamCandidateEntry],
        provider: &std::sync::Arc<dyn crate::llm::provider::LlmProvider>,
        target_language: Option<&str>,
        scope: Option<&crate::chat::ownership::MemoryWriteScope>,
    ) -> Result<i64> {
        use crate::llm::messages::user_text_message;

        if entries.len() < 2 {
            return Ok(0);
        }

        let prompt = self.build_llm_discovery_prompt(entries, target_language);
        let response = crate::chat::ownership::until_memory_shutdown(
            scope,
            provider.chat(vec![user_text_message(prompt)], None),
        )
        .await
        .ok_or_else(|| anyhow::anyhow!("Chat memory task stopped during shutdown"))?
        .map_err(|error| anyhow::anyhow!("Dream discovery LLM scan failed: {}", error))?;
        let json = strip_code_fences_for_memory_json(&response);
        let discovery: DreamDiscoveryResponse = serde_json::from_str(json)
            .map_err(|error| anyhow::anyhow!("Dream discovery JSON parse failed: {}", error))?;

        let by_id: HashMap<i64, &DreamCandidateEntry> =
            entries.iter().map(|entry| (entry.id, *entry)).collect();
        let mut proposals = 0i64;
        for proposal in discovery.proposals {
            if proposals >= DREAM_LLM_DISCOVERY_MAX_PROPOSALS_PER_RUN {
                break;
            }
            let confidence = proposal.confidence.clamp(0.0, 1.0);
            if confidence < DREAM_LLM_DISCOVERY_MIN_CONFIDENCE {
                continue;
            }

            let mut source_ids = proposal.source_memory_ids;
            source_ids.sort_unstable();
            source_ids.dedup();
            if source_ids.len() < 2 {
                continue;
            }
            if source_ids.iter().any(|id| !by_id.contains_key(id)) {
                continue;
            }

            let source_json = proposal_ids_json(&source_ids)?;
            let existing: Option<i64> = sqlx::query_scalar(
                "SELECT id FROM memory_dream_proposals \
                 WHERE character_id = ? AND status = 'pending' AND source_memory_ids = ? \
                 LIMIT 1",
            )
            .bind(character_id)
            .bind(&source_json)
            .fetch_optional(&self.db)
            .await?;
            if existing.is_some() {
                continue;
            }

            let source_entries: Vec<&DreamCandidateEntry> = source_ids
                .iter()
                .filter_map(|id| by_id.get(id).copied())
                .collect();
            let target = self
                .choose_dream_keeper_with_preference(&source_entries, proposal.canonical_memory_id);
            let decision = proposal.decision.trim().to_lowercase();
            let proposal_type = match decision.as_str() {
                "conflict" => "llm_discovery_conflict_review",
                "update" => "llm_discovery_update_review",
                _ => "llm_discovery_review",
            };
            let (title, rationale) = match proposal_type {
                "llm_discovery_conflict_review" => (
                    "Review LLM-discovered memory conflict",
                    "LLM Dream Discovery found a non-obvious possible conflict between these memories.",
                ),
                "llm_discovery_update_review" => (
                    "Review LLM-discovered memory update",
                    "LLM Dream Discovery found a non-obvious possible update between these memories.",
                ),
                _ => (
                    "Review LLM-discovered memory relation",
                    "LLM Dream Discovery found a non-obvious relationship between these memories.",
                ),
            };
            let fallback_content = strip_structured_memory_prefix(&target.content).to_string();
            let proposed_content = proposal
                .proposed_content
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty());
            if let Some(text) = proposed_content {
                review_memory_text(text, scope).await?;
            }

            self.create_dream_proposal(DreamProposalInsert {
                character_id,
                proposal_type,
                status: "pending",
                confidence,
                title,
                rationale,
                source_memory_ids: &source_ids,
                target_memory_id: Some(target.id),
                proposed_content: proposed_content.or(Some(fallback_content.as_str())),
                proposed_memory_type: proposal.memory_type.as_deref().or(Some(&target.memory_type)),
                proposed_entity_key: proposal.entity_key.as_deref().or(target.entity_key.as_deref()),
                impact: "Manual review required because this relation was discovered by LLM rather than deterministic similarity.",
            }, scope)
            .await?;
            proposals += 1;
        }

        Ok(proposals)
    }

    async fn run_llm_discovery_pass(
        &self,
        character_id: &str,
        entries: &[DreamCandidateEntry],
        provider: Option<&std::sync::Arc<dyn crate::llm::provider::LlmProvider>>,
        target_language: Option<&str>,
        scope: Option<&crate::chat::ownership::MemoryWriteScope>,
    ) -> Result<i64> {
        let Some(provider) = provider else {
            return Ok(0);
        };
        if entries.len() < 2 {
            return Ok(0);
        }

        let mut total = 0i64;
        let step = DREAM_LLM_DISCOVERY_BATCH_SIZE
            .saturating_sub(DREAM_LLM_DISCOVERY_BATCH_OVERLAP)
            .max(1);
        let mut start = 0usize;
        while start < entries.len() && total < DREAM_LLM_DISCOVERY_MAX_PROPOSALS_PER_RUN {
            let end = (start + DREAM_LLM_DISCOVERY_BATCH_SIZE).min(entries.len());
            let batch: Vec<&DreamCandidateEntry> = entries[start..end].iter().collect();
            match self
                .run_llm_discovery_batch(character_id, &batch, provider, target_language, scope)
                .await
            {
                Ok(count) => total += count,
                Err(error) => tracing::warn!(
                    target: "memory",
                    "[Memory] Dream discovery batch failed: {}",
                    error
                ),
            }
            if end == entries.len() {
                break;
            }
            start += step;
        }

        Ok(total)
    }

    pub(super) fn build_dream_pair_prompt(
        &self,
        a: &DreamCandidateEntry,
        b: &DreamCandidateEntry,
        target_language: Option<&str>,
    ) -> String {
        let language_rule = target_language
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|language| {
                format!(
                    "Write merged_memory in {language}. Preserve proper nouns and exact user-provided identifiers."
                )
            })
            .unwrap_or_else(|| "Write merged_memory in the same language as the existing memories.".to_string());

        format!(
            "You are reviewing two long-term memory entries for a desktop companion app.\n\
             Decide whether they are the same durable fact, a safe merge, a conflict, or distinct.\n\
             Never mark memories as duplicate merely because they are about the same broad topic.\n\
             General preservation rule: when the pair represents the same durable history, origin, identity, commitment, preference origin, relationship state, or other personally meaningful milestone, choose the earliest source as canonical_memory_id and preserve that history in merged_memory. Treat later repeats as evidence. Use the newer source as canonical only when it is a correction or clearly better updated fact.\n\
             {language_rule}\n\n\
             Return ONLY JSON in this schema:\n\
             {{\"decision\":\"duplicate|merge|conflict|distinct\",\"confidence\":0.0,\"canonical_memory_id\":1,\"merged_memory\":\"optional\",\"rationale\":\"short\",\"memory_type\":\"optional\",\"entity_key\":\"optional\"}}\n\n\
             Memory A: {}\n\
             id: {}\n\
             type: {}, key: {}\n\n\
             Memory B: {}\n\
             id: {}\n\
             type: {}, key: {}",
            a.content,
            a.id,
            a.memory_type,
            a.entity_key.as_deref().unwrap_or(""),
            b.content,
            b.id,
            b.memory_type,
            b.entity_key.as_deref().unwrap_or("")
        )
    }

    async fn assess_dream_pair_via_llm(
        &self,
        a: &DreamCandidateEntry,
        b: &DreamCandidateEntry,
        provider: &std::sync::Arc<dyn crate::llm::provider::LlmProvider>,
        target_language: Option<&str>,
        scope: Option<&crate::chat::ownership::MemoryWriteScope>,
    ) -> Result<DreamPairAssessment> {
        use crate::llm::messages::user_text_message;

        let prompt = self.build_dream_pair_prompt(a, b, target_language);
        let response = crate::chat::ownership::until_memory_shutdown(
            scope,
            provider.chat(vec![user_text_message(prompt)], None),
        )
        .await
        .ok_or_else(|| anyhow::anyhow!("Chat memory task stopped during shutdown"))?
        .map_err(|error| anyhow::anyhow!("Dream pair LLM assessment failed: {}", error))?;
        let json = strip_code_fences_for_memory_json(&response);
        let assessment: DreamPairAssessment = serde_json::from_str(json).map_err(|error| {
            anyhow::anyhow!("Dream pair LLM assessment JSON parse failed: {}", error)
        })?;
        Ok(assessment)
    }

    async fn run_dream_pass(
        &self,
        character_id: &str,
        provider: Option<&std::sync::Arc<dyn crate::llm::provider::LlmProvider>>,
        target_language: Option<&str>,
        scope: Option<&crate::chat::ownership::MemoryWriteScope>,
    ) -> Result<(i64, i64)> {
        {
            let _scope = memory_scope_guard(scope).await?;
            self.expire_dream_proposals(character_id).await?;
        }
        let entries = self.load_dream_entries(character_id).await?;
        let mut processed: HashSet<i64> = HashSet::new();
        let mut auto_applied = 0i64;
        let mut proposals = 0i64;

        let mut by_hash: HashMap<String, Vec<&DreamCandidateEntry>> = HashMap::new();
        for entry in &entries {
            let hash = entry
                .canonical_hash
                .clone()
                .unwrap_or_else(|| canonical_hash(&entry.content));
            by_hash.entry(hash).or_default().push(entry);
        }
        for group in by_hash.values() {
            if group.len() < 2 || group.iter().any(|entry| processed.contains(&entry.id)) {
                continue;
            }
            auto_applied += self
                .auto_merge_dream_group(
                    DreamAutoMergeRequest {
                        character_id,
                        entries: group,
                        proposal_type: "canonical_duplicate",
                        title: "Merged exact duplicate memories",
                        rationale: "Dream Light found duplicate canonical hashes.",
                        confidence: 1.0,
                        proposed_content_override: None,
                        preferred_keeper_id: None,
                    },
                    scope,
                )
                .await?;
            for entry in group {
                processed.insert(entry.id);
            }
        }

        let mut by_entity: HashMap<String, Vec<&DreamCandidateEntry>> = HashMap::new();
        for entry in &entries {
            if processed.contains(&entry.id) {
                continue;
            }
            if let Some(key) = &entry.entity_key {
                by_entity
                    .entry(format!("{}:{}", entry.memory_type, key))
                    .or_default()
                    .push(entry);
            }
        }
        for group in by_entity.values() {
            if group.len() < 2 {
                continue;
            }
            auto_applied += self
                .auto_merge_dream_group(DreamAutoMergeRequest {
                    character_id,
                    entries: group,
                    proposal_type: "entity_slot_merge",
                    title: "Merged duplicate slot memories",
                    rationale:
                        "Dream REM found multiple active memories for the same structured slot.",
                    confidence: DREAM_CONFIDENCE_AUTO_APPLY,
                    proposed_content_override: None,
                    preferred_keeper_id: None,
                }, scope)
                .await?;
            for entry in group {
                processed.insert(entry.id);
            }
        }

        let mut reviewed_pairs: HashSet<(i64, i64)> = HashSet::new();
        for (i, a) in entries.iter().enumerate() {
            if scope.is_some_and(|scope| scope.shutdown.is_cancelled()) {
                anyhow::bail!("Chat memory task stopped during shutdown");
            }
            if processed.contains(&a.id) {
                continue;
            }
            for b in entries.iter().skip(i + 1) {
                if processed.contains(&b.id) {
                    continue;
                }
                let pair = if a.id < b.id {
                    (a.id, b.id)
                } else {
                    (b.id, a.id)
                };
                if !reviewed_pairs.insert(pair) {
                    continue;
                }
                let sim = cosine_similarity(&a.embedding, &b.embedding);
                if sim >= DREAM_SEMANTIC_AUTO_MERGE_THRESHOLD {
                    if let Some(provider) = provider {
                        match self
                            .assess_dream_pair_via_llm(a, b, provider, target_language, scope)
                            .await
                        {
                            Ok(assessment) => {
                                let decision = assessment.decision.trim().to_lowercase();
                                if decision == "distinct" {
                                    continue;
                                }
                                // Only model-generated text needs inference. A deterministic
                                // merge reuses an existing fact from the filtered source set.
                                for text in [
                                    assessment.merged_memory.as_deref(),
                                    assessment.rationale.as_deref(),
                                ]
                                .into_iter()
                                .flatten()
                                {
                                    review_memory_text(text, scope).await?;
                                }
                                let confidence = assessment.confidence.clamp(0.0, 1.0);
                                if matches!(decision.as_str(), "duplicate" | "merge" | "update")
                                    && confidence >= DREAM_CONFIDENCE_AUTO_APPLY
                                {
                                    let pair_entries = [a, b];
                                    auto_applied += self
                                        .auto_merge_dream_group(DreamAutoMergeRequest {
                                            character_id,
                                            entries: &pair_entries,
                                            proposal_type: "llm_semantic_auto_merge",
                                            title: "Merged LLM-confirmed memories",
                                            rationale: assessment
                                                .rationale
                                                .as_deref()
                                                .unwrap_or("LLM confirmed these memories are safely mergeable."),
                                            confidence,
                                            proposed_content_override: assessment.merged_memory.as_deref(),
                                            preferred_keeper_id: assessment.canonical_memory_id,
                                        }, scope)
                                        .await?;
                                    processed.insert(a.id);
                                    processed.insert(b.id);
                                    break;
                                }

                                if decision == "conflict" {
                                    let pair_entries = [a, b];
                                    let keeper = self.choose_dream_keeper(&pair_entries);
                                    self.create_dream_proposal(DreamProposalInsert {
                                        character_id,
                                        proposal_type: "llm_conflict_review",
                                        status: "pending",
                                        confidence,
                                        title: "Review LLM-detected memory conflict",
                                        rationale: assessment
                                            .rationale
                                            .as_deref()
                                            .unwrap_or("LLM detected a possible contradiction."),
                                        source_memory_ids: &[a.id, b.id],
                                        target_memory_id: Some(keeper.id),
                                        proposed_content: assessment.merged_memory.as_deref(),
                                        proposed_memory_type: assessment.memory_type.as_deref(),
                                        proposed_entity_key: assessment.entity_key.as_deref(),
                                        impact: "Manual review required before changing either active memory.",
                                    }, scope)
                                    .await?;
                                    proposals += 1;
                                    continue;
                                }

                                let pair_entries = [a, b];
                                let keeper = self.choose_dream_keeper(&pair_entries);
                                self.create_dream_proposal(DreamProposalInsert {
                                    character_id,
                                    proposal_type: "llm_semantic_review",
                                    status: "pending",
                                    confidence,
                                    title: "Review LLM memory merge suggestion",
                                    rationale: assessment
                                        .rationale
                                        .as_deref()
                                        .unwrap_or("LLM suggested reviewing these similar memories."),
                                    source_memory_ids: &[a.id, b.id],
                                    target_memory_id: Some(keeper.id),
                                    proposed_content: assessment.merged_memory.as_deref(),
                                    proposed_memory_type: assessment.memory_type.as_deref(),
                                    proposed_entity_key: assessment.entity_key.as_deref(),
                                    impact: "Manual review required because confidence was below the auto-apply threshold.",
                                }, scope)
                                .await?;
                                proposals += 1;
                                continue;
                            }
                            Err(error) => {
                                tracing::warn!(
                                    target: "memory",
                                    "[Memory] Dream LLM pair assessment failed; falling back to deterministic merge: {}",
                                    error
                                );
                            }
                        }
                    }
                    let pair_entries = [a, b];
                    auto_applied += self
                        .auto_merge_dream_group(
                            DreamAutoMergeRequest {
                                character_id,
                                entries: &pair_entries,
                                proposal_type: "semantic_auto_merge",
                                title: "Merged highly similar memories",
                                rationale: "Dream Deep found a high-confidence semantic duplicate.",
                                confidence: f64::from(sim),
                                proposed_content_override: None,
                                preferred_keeper_id: None,
                            },
                            scope,
                        )
                        .await?;
                    processed.insert(a.id);
                    processed.insert(b.id);
                    break;
                } else if sim >= DREAM_SEMANTIC_REVIEW_THRESHOLD {
                    let existing: Option<i64> = sqlx::query_scalar(
                        "SELECT id FROM memory_dream_proposals \
                         WHERE character_id = ? AND status = 'pending' AND source_memory_ids = ? \
                         LIMIT 1",
                    )
                    .bind(character_id)
                    .bind(proposal_ids_json(&[a.id, b.id])?)
                    .fetch_optional(&self.db)
                    .await?;
                    if existing.is_none() {
                        self.create_semantic_review_proposal(character_id, a, b, sim, scope)
                            .await?;
                        proposals += 1;
                    }
                }
            }
        }

        proposals += self
            .run_llm_discovery_pass(character_id, &entries, provider, target_language, scope)
            .await?;

        Ok((auto_applied, proposals))
    }

    pub async fn run_dream_now(
        &self,
        character_id: &str,
        trigger: &str,
    ) -> Result<MemoryDreamRunResult> {
        self.run_dream_now_with_provider(character_id, trigger, None, None)
            .await
    }

    pub async fn run_dream_now_with_provider(
        &self,
        character_id: &str,
        trigger: &str,
        provider: Option<std::sync::Arc<dyn crate::llm::provider::LlmProvider>>,
        target_language: Option<String>,
    ) -> Result<MemoryDreamRunResult> {
        let database_operation_guard = acquire_database_operation_read_guard().await;
        Self::ensure_database_operation_current(&database_operation_guard)?;
        self.run_dream_now_with_provider_unlocked(character_id, trigger, provider, target_language)
            .await
    }

    pub(crate) async fn run_dream_now_with_provider_unlocked(
        &self,
        character_id: &str,
        trigger: &str,
        provider: Option<std::sync::Arc<dyn crate::llm::provider::LlmProvider>>,
        target_language: Option<String>,
    ) -> Result<MemoryDreamRunResult> {
        self.run_dream_scoped(character_id, trigger, provider, target_language, None)
            .await
    }

    pub(crate) async fn run_dream_scoped(
        &self,
        character_id: &str,
        trigger: &str,
        provider: Option<std::sync::Arc<dyn crate::llm::provider::LlmProvider>>,
        target_language: Option<String>,
        scope: Option<&crate::chat::ownership::MemoryWriteScope>,
    ) -> Result<MemoryDreamRunResult> {
        let target_language = target_language.filter(|text| !crate::moderation::is_blocked(text));
        let scope_guard = memory_scope_guard(scope).await?;
        let started_at = now_ts();
        let job_id = sqlx::query(
            "INSERT INTO memory_dream_jobs (character_id, phase, status, trigger, started_at) \
             VALUES (?, 'full', 'running', ?, ?)",
        )
        .bind(character_id)
        .bind(trigger)
        .bind(started_at)
        .execute(&self.db)
        .await?
        .last_insert_rowid();

        drop(scope_guard);
        match self
            .run_dream_pass(
                character_id,
                provider.as_ref(),
                target_language.as_deref(),
                scope,
            )
            .await
        {
            Ok((auto_applied_count, proposal_count)) => {
                let _commit_guard = match memory_scope_guard(scope).await {
                    Ok(guard) => guard,
                    Err(error) => {
                        sqlx::query("UPDATE memory_dream_jobs SET status='failed',finished_at=?,error=? WHERE id=?").bind(now_ts()).bind(error.to_string()).bind(job_id).execute(&self.db).await?;
                        return Err(error);
                    }
                };
                // Return the exact job that finished, even if a second run has already started.
                let job = sqlx::query_as::<_, MemoryDreamJobRecord>(
                    "UPDATE memory_dream_jobs
                     SET status = 'ready', finished_at = ?, auto_applied_count = ?, proposal_count = ?
                     WHERE id = ? AND character_id = ?
                     RETURNING id, character_id, phase, status, trigger, started_at, finished_at,
                               auto_applied_count, proposal_count, error",
                )
                .bind(now_ts())
                .bind(auto_applied_count)
                .bind(proposal_count)
                .bind(job_id)
                .bind(character_id)
                .fetch_one(&self.db)
                .await?;
                Ok(MemoryDreamRunResult {
                    job,
                    auto_applied_count,
                    proposal_count,
                })
            }
            Err(error) => {
                sqlx::query(
                    "UPDATE memory_dream_jobs SET status = 'failed', finished_at = ?, error = ? WHERE id = ?",
                )
                .bind(now_ts())
                .bind(error.to_string())
                .bind(job_id)
                .execute(&self.db)
                .await?;
                Err(error)
            }
        }
    }

    pub async fn latest_dream_job(
        &self,
        character_id: &str,
    ) -> Result<Option<MemoryDreamJobRecord>> {
        Ok(sqlx::query_as::<_, MemoryDreamJobRecord>(
            "SELECT id, character_id, phase, status, trigger, started_at, finished_at, \
                    auto_applied_count, proposal_count, error \
             FROM memory_dream_jobs WHERE character_id = ? ORDER BY started_at DESC, id DESC LIMIT 1",
        )
        .bind(character_id)
        .fetch_optional(&self.db)
        .await?)
    }

    pub async fn list_dream_jobs(
        &self,
        character_id: &str,
        limit: i64,
    ) -> Result<Vec<MemoryDreamJobRecord>> {
        Ok(sqlx::query_as::<_, MemoryDreamJobRecord>(
            "SELECT id, character_id, phase, status, trigger, started_at, finished_at, \
                    auto_applied_count, proposal_count, error \
             FROM memory_dream_jobs WHERE character_id = ? ORDER BY started_at DESC, id DESC LIMIT ?",
        )
        .bind(character_id)
        .bind(limit)
        .fetch_all(&self.db)
        .await?)
    }

    /// Merge high-confidence groups and queue ambiguous matches for review.
    pub async fn consolidate_memories(
        &self,
        character_id: &str,
        provider: std::sync::Arc<dyn crate::llm::provider::LlmProvider>,
    ) -> Result<usize> {
        self.consolidate_memories_with_language(character_id, provider, None)
            .await
    }

    /// Find clusters of similar memories and merge them via LLM, preserving the
    /// configured assistant response language for newly written entries.
    pub(crate) async fn consolidate_chat_memories(
        &self,
        character_id: &str,
        provider: std::sync::Arc<dyn crate::llm::provider::LlmProvider>,
        language: Option<String>,
        scope: &crate::chat::ownership::MemoryWriteScope,
    ) -> Result<usize> {
        let guard = crate::chat::ownership::until_memory_shutdown(
            Some(scope),
            acquire_database_operation_read_guard(),
        )
        .await
        .ok_or_else(|| anyhow::anyhow!("Chat memory task stopped during shutdown"))?;
        Self::ensure_database_operation_current(&guard)?;
        let result = self
            .run_dream_scoped(
                character_id,
                "periodic_consolidation",
                Some(provider),
                language,
                Some(scope),
            )
            .await?;
        Ok((result.auto_applied_count + result.proposal_count) as usize)
    }

    pub async fn consolidate_memories_with_language(
        &self,
        character_id: &str,
        provider: std::sync::Arc<dyn crate::llm::provider::LlmProvider>,
        target_language: Option<String>,
    ) -> Result<usize> {
        let database_operation_guard = acquire_database_operation_read_guard().await;
        Self::ensure_database_operation_current(&database_operation_guard)?;
        let result = self
            .run_dream_now_with_provider_unlocked(
                character_id,
                "periodic_consolidation",
                Some(provider),
                target_language,
            )
            .await?;
        Ok((result.auto_applied_count + result.proposal_count) as usize)
    }
}
