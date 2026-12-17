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

fn stale_proposal() -> anyhow::Error {
    crate::error::KokoroError::DreamProposalStale("Dream proposal is out of date".into()).into()
}

impl MemoryDreamProposalRow {
    fn revisions(&self) -> Option<HashMap<i64, DreamMemoryVersion>> {
        let sources: Vec<i64> = serde_json::from_str(&self.source_memory_ids).ok()?;
        let mut ids: HashSet<_> = sources.iter().copied().collect();
        if ids.len() != sources.len() {
            return None;
        }
        ids.extend(self.target_memory_id);
        let revisions: HashMap<i64, DreamMemoryVersion> =
            serde_json::from_str(&self.source_memory_versions).ok()?;
        (!ids.is_empty()
            && ids.len() == revisions.len()
            && ids.iter().all(|id| revisions.contains_key(id)))
        .then_some(revisions)
    }
}

async fn outdated_ids(db: &mut sqlx::SqliteConnection, character: &str) -> Result<Vec<i64>> {
    let proposals = sqlx::query_as::<_, MemoryDreamProposalRow>(
        "SELECT * FROM memory_dream_proposals WHERE character_id = ? AND status = 'pending'",
    )
    .bind(character)
    .fetch_all(&mut *db)
    .await?;
    if proposals.is_empty() {
        return Ok(Vec::new());
    }
    let checks: Vec<_> = proposals
        .into_iter()
        .map(|p| (p.id, p.revisions()))
        .collect();
    let ids: HashSet<_> = checks
        .iter()
        .filter_map(|(_, rev)| rev.as_ref())
        .flat_map(|r| r.keys())
        .collect();
    let rows = sqlx::query_as::<_, (i64, i64, String)>(
        "SELECT id, updated_at, content FROM memories WHERE character_id = ? AND status = 'active'
         AND tier != 'invalidated' AND id IN (SELECT value FROM json_each(?))",
    )
    .bind(character)
    .bind(serde_json::to_string(&ids)?)
    .fetch_all(&mut *db)
    .await?;
    let current: HashMap<_, _> = rows
        .into_iter()
        .map(|(id, at, text)| (id, (at, canonical_hash(&text))))
        .collect();
    Ok(checks
        .into_iter()
        .filter_map(|(id, expected)| {
            let valid = expected.is_some_and(|versions| {
                versions.iter().all(|(key, version)| {
                    current.get(key).is_some_and(|(at, hash)| {
                        *at == version.updated_at && hash == &version.content_hash
                    })
                })
            });
            (!valid).then_some(id)
        })
        .collect())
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

    // Revalidate under the write lock only if the read snapshot found stale work.
    // The UI requests both the summary and the first page concurrently.
    pub(super) async fn expire_dream_proposals(&self, character: &str) -> Result<()> {
        let mut read = self.db.begin().await?;
        let stale = outdated_ids(&mut read, character).await?;
        read.commit().await?;
        if stale.is_empty() {
            return Ok(());
        }
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        let stale = outdated_ids(&mut tx, character).await?;
        sqlx::query("UPDATE memory_dream_proposals SET status='stale', updated_at=?
                     WHERE character_id=? AND status='pending' AND id IN (SELECT value FROM json_each(?))")
            .bind(now_ts()).bind(character).bind(serde_json::to_string(&stale)?)
            .execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn list_dream_proposals(
        &self,
        character_id: &str,
        status: Option<&str>,
        limit: i64,
    ) -> Result<Vec<MemoryDreamProposalRecord>> {
        let guard = acquire_database_operation_read_guard().await;
        Self::ensure_database_operation_current(&guard)?;
        let status = status.unwrap_or("pending");
        if status == "pending" {
            self.expire_dream_proposals(character_id).await?;
        }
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
        let guard = acquire_database_operation_read_guard().await;
        Self::ensure_database_operation_current(&guard)?;
        self.expire_dream_proposals(character_id).await?;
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
        let result = sqlx::query(
            "UPDATE memory_dream_proposals SET status = 'rejected', updated_at = ? WHERE id = ? AND status = 'pending'",
        )
        .bind(now_ts())
        .bind(proposal_id)
        .execute(&self.db)
        .await?;
        if result.rows_affected() == 0 {
            let status = sqlx::query_scalar::<_, String>(
                "SELECT status FROM memory_dream_proposals WHERE id = ?",
            )
            .bind(proposal_id)
            .fetch_optional(&self.db)
            .await?;
            if status.as_deref() != Some("rejected") {
                return Err(stale_proposal());
            }
        }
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
        .ok_or_else(stale_proposal)?;

        if proposal.status == "approved" {
            return Ok(());
        }
        if proposal.status != "pending" {
            return Err(stale_proposal());
        }
        self.expire_dream_proposals(&proposal.character_id).await?;
        let pending: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM memory_dream_proposals WHERE id = ? AND status='pending')",
        )
        .bind(proposal_id)
        .fetch_one(&self.db)
        .await?;
        if !pending {
            return Err(stale_proposal());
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
        let expected_versions = proposal.revisions().ok_or_else(stale_proposal)?;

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
        let mut transaction = self.db.begin_with("BEGIN IMMEDIATE").await?;
        let still_pending: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM memory_dream_proposals WHERE id = ? AND character_id = ? AND status='pending')",
        ).bind(proposal.id).bind(&proposal.character_id).fetch_one(&mut *transaction).await?;
        if !still_pending {
            return Err(stale_proposal());
        }
        for (memory_id, expected) in &expected_versions {
            let row = sqlx::query_as::<_, (String, i64)>(
                "SELECT content, updated_at FROM memories WHERE id=? AND character_id=? AND status='active' AND tier != 'invalidated'",
            ).bind(memory_id).bind(&proposal.character_id).fetch_optional(&mut *transaction).await?;
            let Some((content, _)) = row.filter(|(text, at)| {
                *at == expected.updated_at && canonical_hash(text) == expected.content_hash
            }) else {
                sqlx::query("UPDATE memory_dream_proposals SET status='stale', updated_at=? WHERE id=? AND status='pending'")
                    .bind(now).bind(proposal_id).execute(&mut *transaction).await?;
                transaction.commit().await?;
                return Err(stale_proposal());
            };
            crate::moderation::check_text(&content)?;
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
            return Err(stale_proposal());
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
