//! Snapshot, list and review character-owned memory proposals.

use super::{
    acquire_database_operation_read_guard, canonical_hash, memory_scope_guard, now_ts,
    parse_proposal_ids, proposal_ids_json, DreamMemoryVersion, DreamProposalInsert,
    MemoryDreamProposalRecord, MemoryDreamSourceRecord, MemoryDreamingSummary, MemoryManager,
    MemoryMetadata, MemoryOperationRecord,
};
use anyhow::Result;
use sqlx::{Row, Sqlite};
use std::collections::{HashMap, HashSet};

fn check_proposal_text(
    rationale: &str,
    content: Option<&str>,
    memory_type: Option<&str>,
    entity_key: Option<&str>,
) -> Result<()> {
    for field in [Some(rationale), content, memory_type, entity_key]
        .into_iter()
        .flatten()
    {
        crate::moderation::check_text(field)?;
    }
    Ok(())
}

#[derive(Debug, Clone, sqlx::FromRow)]
struct MemoryDreamProposalRow {
    pub id: i64,
    pub character_id: String,
    pub proposal_type: String,
    pub status: String,
    pub confidence: f64,
    pub title: String,
    pub rationale: String,
    pub source_memory_ids: String,
    pub source_memory_versions: String,
    pub target_memory_id: Option<i64>,
    pub proposed_content: Option<String>,
    pub proposed_memory_type: Option<String>,
    pub proposed_entity_key: Option<String>,
    pub impact: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub applied_at: Option<i64>,
}

impl MemoryDreamProposalRow {
    fn into_record(
        self,
        source_memories: Vec<MemoryDreamSourceRecord>,
    ) -> MemoryDreamProposalRecord {
        MemoryDreamProposalRecord {
            id: self.id,
            character_id: self.character_id,
            proposal_type: self.proposal_type,
            status: self.status,
            confidence: self.confidence,
            title: self.title,
            rationale: self.rationale,
            source_memory_ids: self.source_memory_ids,
            source_memories,
            target_memory_id: self.target_memory_id,
            proposed_content: self.proposed_content,
            proposed_memory_type: self.proposed_memory_type,
            proposed_entity_key: self.proposed_entity_key,
            impact: self.impact,
            created_at: self.created_at,
            updated_at: self.updated_at,
            applied_at: self.applied_at,
        }
    }
}

impl MemoryManager {
    pub(super) async fn create_dream_proposal(
        &self,
        proposal: DreamProposalInsert<'_>,
        scope: Option<&crate::chat::ownership::MemoryWriteScope>,
    ) -> Result<i64> {
        let _scope = memory_scope_guard(scope).await?;
        let source_memory_versions = self
            .capture_dream_memory_versions(proposal.source_memory_ids, proposal.target_memory_id)
            .await?;
        let mut transaction = self.db.begin().await?;
        let id = Self::insert_dream_proposal(&mut transaction, proposal, &source_memory_versions)
            .await?;
        transaction.commit().await?;
        Ok(id)
    }

    pub(super) async fn insert_dream_proposal(
        transaction: &mut sqlx::Transaction<'_, Sqlite>,
        proposal: DreamProposalInsert<'_>,
        source_memory_versions: &str,
    ) -> Result<i64> {
        check_proposal_text(
            proposal.rationale,
            proposal.proposed_content,
            proposal.proposed_memory_type,
            proposal.proposed_entity_key,
        )?;
        let now = now_ts();
        let applied_at = if matches!(proposal.status, "auto_applied" | "approved") {
            Some(now)
        } else {
            None
        };
        let result = sqlx::query(
            "INSERT INTO memory_dream_proposals \
             (character_id, proposal_type, status, confidence, title, rationale, source_memory_ids, \
              target_memory_id, proposed_content, proposed_memory_type, proposed_entity_key, impact, \
              created_at, updated_at, applied_at, source_memory_versions) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(proposal.character_id)
        .bind(proposal.proposal_type)
        .bind(proposal.status)
        .bind(proposal.confidence.clamp(0.0, 1.0))
        .bind(proposal.title)
        .bind(proposal.rationale)
        .bind(proposal_ids_json(proposal.source_memory_ids)?)
        .bind(proposal.target_memory_id)
        .bind(proposal.proposed_content)
        .bind(proposal.proposed_memory_type)
        .bind(proposal.proposed_entity_key)
        .bind(proposal.impact)
        .bind(now)
        .bind(now)
        .bind(applied_at)
        .bind(source_memory_versions)
        .execute(&mut **transaction)
        .await?;
        Ok(result.last_insert_rowid())
    }

    /// Capture the exact source revision used to build a proposal. The snapshot
    /// is deliberately taken at proposal creation so an approval can detect a
    /// manual edit even when SQLite timestamps have only one-second precision.
    pub(super) async fn capture_dream_memory_versions(
        &self,
        source_ids: &[i64],
        target_id: Option<i64>,
    ) -> Result<String> {
        let mut ids = source_ids.to_vec();
        if let Some(target_id) = target_id {
            ids.push(target_id);
        }
        ids.sort_unstable();
        ids.dedup();

        let mut versions = HashMap::with_capacity(ids.len());
        for id in ids {
            let row = sqlx::query("SELECT content, updated_at FROM memories WHERE id = ?")
                .bind(id)
                .fetch_optional(&self.db)
                .await?
                .ok_or_else(|| anyhow::anyhow!("dream proposal source memory {id} not found"))?;
            // Creation records a snapshot even for restored or legacy rows;
            // approval is the authoritative boundary that rechecks ownership
            // and active status inside its write transaction.
            let content: String = row.get("content");
            versions.insert(
                id,
                DreamMemoryVersion {
                    updated_at: row.get("updated_at"),
                    content_hash: canonical_hash(&content),
                },
            );
        }

        Ok(serde_json::to_string(&versions)?)
    }

    pub async fn list_dream_proposals(
        &self,
        character_id: &str,
        status: Option<&str>,
        limit: i64,
    ) -> Result<Vec<MemoryDreamProposalRecord>> {
        let status = status.unwrap_or("pending");
        let rows = sqlx::query_as::<_, MemoryDreamProposalRow>(
            "SELECT id, character_id, proposal_type, status, confidence, title, rationale, \
                    source_memory_ids, target_memory_id, proposed_content, proposed_memory_type, \
                    proposed_entity_key, impact, created_at, updated_at, applied_at, \
                    source_memory_versions \
             FROM memory_dream_proposals \
             WHERE character_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?",
        )
        .bind(character_id)
        .bind(status)
        .bind(limit)
        .fetch_all(&self.db)
        .await?;

        let mut proposals = Vec::with_capacity(rows.len());
        for row in rows {
            let source_ids = parse_proposal_ids(&row.source_memory_ids);
            let source_memories = self
                .load_dream_source_memories(character_id, &source_ids)
                .await?;
            proposals.push(row.into_record(source_memories));
        }

        Ok(proposals)
    }

    async fn load_dream_source_memories(
        &self,
        character_id: &str,
        source_ids: &[i64],
    ) -> Result<Vec<MemoryDreamSourceRecord>> {
        let mut memories = Vec::with_capacity(source_ids.len());
        for id in source_ids {
            if let Some(memory) = sqlx::query_as::<_, MemoryDreamSourceRecord>(
                "SELECT id, content, created_at, updated_at, importance, tier, memory_type, \
                        entity_key, status \
                 FROM memories WHERE id = ? AND character_id = ?",
            )
            .bind(id)
            .bind(character_id)
            .fetch_optional(&self.db)
            .await?
            {
                memories.push(memory);
            }
        }
        Ok(memories)
    }

    pub async fn dreaming_summary(&self, character_id: &str) -> Result<MemoryDreamingSummary> {
        let latest_job = self.latest_dream_job(character_id).await?;
        let (pending_proposal_count, auto_applied_proposal_count) = sqlx::query_as(
            "SELECT COUNT(CASE WHEN status = 'pending' THEN 1 END),
                    COUNT(CASE WHEN status = 'auto_applied' THEN 1 END)
             FROM memory_dream_proposals WHERE character_id = ?",
        )
        .bind(character_id)
        .fetch_one(&self.db)
        .await?;
        Ok(MemoryDreamingSummary {
            latest_job,
            pending_proposal_count,
            auto_applied_proposal_count,
        })
    }

    pub async fn reject_dream_proposal(&self, proposal_id: i64) -> Result<()> {
        let database_operation_guard = acquire_database_operation_read_guard().await;
        Self::ensure_database_operation_current(&database_operation_guard)?;
        sqlx::query(
            "UPDATE memory_dream_proposals SET status = 'rejected', updated_at = ? WHERE id = ? AND status = 'pending'",
        )
        .bind(now_ts())
        .bind(proposal_id)
        .execute(&self.db)
        .await?;
        Ok(())
    }

    pub async fn approve_dream_proposal(&self, proposal_id: i64) -> Result<()> {
        let database_operation_guard = acquire_database_operation_read_guard().await;
        Self::ensure_database_operation_current(&database_operation_guard)?;
        let proposal = sqlx::query_as::<_, MemoryDreamProposalRow>(
            "SELECT id, character_id, proposal_type, status, confidence, title, rationale, \
                    source_memory_ids, target_memory_id, proposed_content, proposed_memory_type, \
                    proposed_entity_key, impact, created_at, updated_at, applied_at, \
                    source_memory_versions \
             FROM memory_dream_proposals WHERE id = ?",
        )
        .bind(proposal_id)
        .fetch_optional(&self.db)
        .await?
        .ok_or_else(|| anyhow::anyhow!("dream proposal not found"))?;

        if proposal.status != "pending" {
            return Ok(());
        }

        // An existing proposal may have been created by a different edition.
        check_proposal_text(
            &proposal.rationale,
            proposal.proposed_content.as_deref(),
            proposal.proposed_memory_type.as_deref(),
            proposal.proposed_entity_key.as_deref(),
        )?;
        let source_ids = parse_proposal_ids(&proposal.source_memory_ids);
        let target_id = proposal
            .target_memory_id
            .or_else(|| source_ids.first().copied())
            .ok_or_else(|| anyhow::anyhow!("dream proposal has no target memory"))?;
        let expected_versions: HashMap<i64, DreamMemoryVersion> =
            serde_json::from_str(&proposal.source_memory_versions).map_err(|error| {
                anyhow::anyhow!("dream proposal has invalid memory revision snapshot: {error}")
            })?;
        let mut expected_ids = source_ids.iter().copied().collect::<HashSet<_>>();
        expected_ids.insert(target_id);
        if expected_versions.len() != expected_ids.len()
            || expected_ids
                .iter()
                .any(|memory_id| !expected_versions.contains_key(memory_id))
        {
            return Err(anyhow::anyhow!(
                "dream proposal is missing a complete memory revision snapshot"
            ));
        }

        // Review the actual replacement, including proposals from older
        // installations, and prepare its embedding before opening the write
        // transaction. All authoritative checks and writes below happen in one
        // transaction and are rolled back together on any failure.
        let prepared_update = if let Some(content) = proposal.proposed_content.as_deref() {
            crate::moderation::review_text(content).await?;
            let embedding = self.embed(content).await?;
            let embedding_bytes = bincode::serialize(&embedding)?;
            let metadata = MemoryMetadata {
                memory_type: proposal
                    .proposed_memory_type
                    .clone()
                    .unwrap_or_else(|| "fact".to_string()),
                entity_key: proposal.proposed_entity_key.clone(),
                canonical_content: None,
            };
            Some((embedding_bytes, metadata, canonical_hash(content)))
        } else {
            None
        };

        let now = now_ts();
        let mut transaction = self.db.begin().await?;
        for memory_id in expected_ids {
            let row = sqlx::query(
                "SELECT character_id, content, updated_at, status FROM memories WHERE id = ?",
            )
            .bind(memory_id)
            .fetch_optional(&mut *transaction)
            .await?
            .ok_or_else(|| anyhow::anyhow!("dream proposal memory {memory_id} not found"))?;
            let owner: String = row.get("character_id");
            let status: String = row.get("status");
            let updated_at: i64 = row.get("updated_at");
            let content: String = row.get("content");
            let expected = expected_versions.get(&memory_id).ok_or_else(|| {
                anyhow::anyhow!("dream proposal has no revision for memory {memory_id}")
            })?;
            if owner != proposal.character_id {
                return Err(anyhow::anyhow!(
                    "dream proposal memory {memory_id} belongs to another character"
                ));
            }
            if status != "active" {
                return Err(anyhow::anyhow!(
                    "dream proposal memory {memory_id} is no longer active"
                ));
            }
            crate::moderation::check_text(&content)?;
            if updated_at != expected.updated_at
                || canonical_hash(&content) != expected.content_hash
            {
                return Err(anyhow::anyhow!(
                    "dream proposal memory {memory_id} changed since the proposal was created"
                ));
            }
        }

        if let (Some(content), Some((embedding_bytes, metadata, content_hash))) =
            (proposal.proposed_content.as_deref(), prepared_update)
        {
            let result = sqlx::query(
                "UPDATE memories SET content = ?, embedding = ?, memory_type = ?, entity_key = ?, \
                    canonical_hash = ?, confidence = ?, updated_at = ?, last_seen_at = ?, status = 'active' \
                 WHERE id = ? AND character_id = ? AND status = 'active' AND updated_at = ?",
            )
            .bind(content)
            .bind(embedding_bytes)
            .bind(metadata.memory_type)
            .bind(metadata.entity_key)
            .bind(content_hash)
            .bind(proposal.confidence)
            .bind(now)
            .bind(now)
            .bind(target_id)
            .bind(&proposal.character_id)
            .bind(expected_versions[&target_id].updated_at)
            .execute(&mut *transaction)
            .await?;
            if result.rows_affected() != 1 {
                return Err(anyhow::anyhow!(
                    "dream proposal target changed while approval was in progress"
                ));
            }
        }

        let superseded_ids: Vec<i64> = source_ids
            .iter()
            .copied()
            .filter(|id| *id != target_id)
            .collect();
        for superseded_id in &superseded_ids {
            let result = sqlx::query(
                "UPDATE memories SET status = 'superseded', updated_at = ?, supersedes = ? \
                 WHERE id = ? AND character_id = ? AND status = 'active' AND updated_at = ?",
            )
            .bind(now)
            .bind(proposal_ids_json(&[target_id])?)
            .bind(superseded_id)
            .bind(&proposal.character_id)
            .bind(expected_versions[superseded_id].updated_at)
            .execute(&mut *transaction)
            .await?;
            if result.rows_affected() != 1 {
                return Err(anyhow::anyhow!(
                    "dream proposal source memory {superseded_id} changed while approval was in progress"
                ));
            }
        }

        let proposal_result = sqlx::query(
            "UPDATE memory_dream_proposals SET status = 'approved', updated_at = ?, applied_at = ? \
             WHERE id = ? AND character_id = ? AND status = 'pending'",
        )
        .bind(now)
        .bind(now)
        .bind(proposal_id)
        .bind(&proposal.character_id)
        .execute(&mut *transaction)
        .await?;
        if proposal_result.rows_affected() != 1 {
            return Err(anyhow::anyhow!(
                "dream proposal was already handled by another request"
            ));
        }

        Self::insert_memory_operation(
            &mut transaction,
            MemoryOperationRecord {
                character_id: &proposal.character_id,
                operation_type: &proposal.proposal_type,
                actor: "user",
                memory_id: Some(target_id),
                proposal_id: Some(proposal_id),
                before_json: Some(
                    serde_json::json!({ "source_memory_ids": source_ids }).to_string(),
                ),
                after_json: Some(
                    serde_json::json!({ "target_id": target_id, "superseded_ids": superseded_ids })
                        .to_string(),
                ),
            },
        )
        .await?;

        transaction.commit().await?;
        Ok(())
    }
}
