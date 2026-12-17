//! Optional memory write and retrieval telemetry.

use super::{
    build_periodic_memory_write_observation, build_periodic_retrieval_observation,
    memory_upgrade_config_path, now_ts, MemoryManager, MemoryObservabilitySummary,
    MemoryRetrievalEvalSummary, MemoryRetrievalLogRecord, MemoryRetrievalObservation,
    MemoryWriteEventRecord, MemoryWriteObservation, RetrievalCandidateStats,
};
use crate::ai::context::acquire_database_operation_read_guard;
use anyhow::Result;

fn build_retrieval_eval_summary(log: &MemoryRetrievalLogRecord) -> MemoryRetrievalEvalSummary {
    let fused_candidates = log.fused_candidates.max(0);
    let injected_count = log.injected_count.max(0);
    let candidate_efficiency_pct = if fused_candidates == 0 {
        0
    } else {
        ((injected_count as f64 / fused_candidates as f64) * 100.0).round() as i64
    };

    MemoryRetrievalEvalSummary {
        retrieval_eval_enabled: true,
        query_length: log.query.chars().count() as i64,
        candidate_efficiency_pct,
    }
}

fn validate_memory_write_observation(observation: &MemoryWriteObservation) -> Result<()> {
    if observation.source.trim().is_empty() {
        anyhow::bail!("memory write observation source cannot be empty");
    }
    if observation.trigger.trim().is_empty() {
        anyhow::bail!("memory write observation trigger cannot be empty");
    }
    if observation.character_id.trim().is_empty() {
        anyhow::bail!("memory write observation character_id cannot be empty");
    }
    if observation.extracted_count < 0
        || observation.stored_count < 0
        || observation.deduplicated_count < 0
        || observation.invalidated_count < 0
        || observation.duration_ms < 0
    {
        anyhow::bail!("memory write observation counts must be non-negative");
    }

    Ok(())
}

fn validate_memory_retrieval_observation(observation: &MemoryRetrievalObservation) -> Result<()> {
    if observation.character_id.trim().is_empty() {
        anyhow::bail!("memory retrieval observation character_id cannot be empty");
    }
    if observation.query.trim().is_empty() {
        anyhow::bail!("memory retrieval observation query cannot be empty");
    }
    if observation.semantic_candidates < 0
        || observation.bm25_candidates < 0
        || observation.fused_candidates < 0
        || observation.injected_count < 0
    {
        anyhow::bail!("memory retrieval observation counts must be non-negative");
    }
    if observation.injected_count > observation.fused_candidates {
        anyhow::bail!("retrieval injected_count cannot exceed fused_candidates");
    }
    assert_optional_non_negative_i64(observation.overlap_count, "overlap_count")?;
    assert_optional_non_negative_i64(observation.semantic_only_count, "semantic_only_count")?;
    assert_optional_non_negative_i64(observation.bm25_only_count, "bm25_only_count")?;
    assert_optional_non_negative_i64(observation.filtered_out_count, "filtered_out_count")?;

    if let Some(overlap_count) = observation.overlap_count {
        if overlap_count > observation.semantic_candidates
            || overlap_count > observation.bm25_candidates
        {
            anyhow::bail!("memory retrieval overlap_count cannot exceed semantic/bm25 candidates");
        }
    }
    if let (Some(overlap_count), Some(semantic_only_count)) =
        (observation.overlap_count, observation.semantic_only_count)
    {
        if semantic_only_count > observation.semantic_candidates - overlap_count {
            anyhow::bail!(
                "memory retrieval semantic eval counts cannot exceed semantic_candidates"
            );
        }
    }
    if let (Some(overlap_count), Some(bm25_only_count)) =
        (observation.overlap_count, observation.bm25_only_count)
    {
        if bm25_only_count > observation.bm25_candidates - overlap_count {
            anyhow::bail!("memory retrieval bm25 eval counts cannot exceed bm25_candidates");
        }
    }
    if let Some(filtered_out_count) = observation.filtered_out_count {
        if filtered_out_count > observation.fused_candidates {
            anyhow::bail!("memory retrieval filtered_out_count cannot exceed fused_candidates");
        }
    }

    Ok(())
}

fn assert_optional_non_negative_i64(value: Option<i64>, field_name: &str) -> Result<()> {
    if value.is_some_and(|value| value < 0) {
        anyhow::bail!("{field_name} must be non-negative");
    }
    Ok(())
}

impl MemoryManager {
    pub async fn record_memory_write_observation(
        &self,
        observation: MemoryWriteObservation,
    ) -> Result<()> {
        validate_memory_write_observation(&observation)?;
        sqlx::query(
            "INSERT INTO memory_write_events
             (character_id, source, trigger, extracted_count, stored_count, deduplicated_count,
              invalidated_count, duration_ms, created_at)
             SELECT id, ?, ?, ?, ?, ?, ?, ?, ? FROM characters WHERE id = ?",
        )
        .bind(observation.source)
        .bind(observation.trigger)
        .bind(observation.extracted_count)
        .bind(observation.stored_count)
        .bind(observation.deduplicated_count)
        .bind(observation.invalidated_count)
        .bind(observation.duration_ms)
        .bind(now_ts())
        .bind(observation.character_id)
        .execute(&self.db)
        .await?;
        Ok(())
    }

    pub async fn record_memory_retrieval_observation(
        &self,
        observation: MemoryRetrievalObservation,
    ) -> Result<()> {
        validate_memory_retrieval_observation(&observation)?;
        // An owner can disappear between the two search passes and this insert.
        sqlx::query(
            "INSERT INTO memory_retrieval_logs
             (character_id, query, semantic_candidates, bm25_candidates, fused_candidates,
              injected_count, overlap_count, semantic_only_count, bm25_only_count,
              filtered_out_count, created_at)
             SELECT id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM characters WHERE id = ?",
        )
        .bind(observation.query)
        .bind(observation.semantic_candidates)
        .bind(observation.bm25_candidates)
        .bind(observation.fused_candidates)
        .bind(observation.injected_count)
        .bind(observation.overlap_count)
        .bind(observation.semantic_only_count)
        .bind(observation.bm25_only_count)
        .bind(observation.filtered_out_count)
        .bind(now_ts())
        .bind(observation.character_id)
        .execute(&self.db)
        .await?;
        Ok(())
    }

    pub async fn latest_memory_write_event(&self) -> Result<Option<MemoryWriteEventRecord>> {
        Ok(sqlx::query_as(
            "SELECT source, trigger, extracted_count, stored_count, deduplicated_count, invalidated_count, duration_ms
             FROM memory_write_events ORDER BY id DESC LIMIT 1",
        )
        .fetch_optional(&self.db)
        .await?)
    }

    pub async fn latest_memory_retrieval_log(&self) -> Result<Option<MemoryRetrievalLogRecord>> {
        Ok(sqlx::query_as(
            "SELECT query, semantic_candidates, bm25_candidates, fused_candidates, injected_count,
                    overlap_count, semantic_only_count, bm25_only_count, filtered_out_count
             FROM memory_retrieval_logs ORDER BY id DESC LIMIT 1",
        )
        .fetch_optional(&self.db)
        .await?)
    }

    pub async fn latest_memory_retrieval_eval_summary(
        &self,
    ) -> Result<Option<MemoryRetrievalEvalSummary>> {
        if !crate::config::load_memory_upgrade_config(&memory_upgrade_config_path())
            .retrieval_eval_enabled
        {
            return Ok(None);
        }
        Ok(self
            .latest_memory_retrieval_log()
            .await?
            .as_ref()
            .map(build_retrieval_eval_summary))
    }

    pub async fn memory_observability_summary(&self) -> Result<MemoryObservabilitySummary> {
        let (write_event_count, retrieval_log_count) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM memory_write_events),
                    (SELECT COUNT(*) FROM memory_retrieval_logs)",
        )
        .fetch_one(&self.db)
        .await?;
        Ok(MemoryObservabilitySummary {
            write_event_count,
            retrieval_log_count,
        })
    }

    pub async fn record_periodic_write_if_enabled(
        &self,
        character_id: &str,
        source: &str,
        trigger: &str,
        started_at: std::time::Instant,
    ) -> Result<()> {
        let database_operation_guard = acquire_database_operation_read_guard().await;
        Self::ensure_database_operation_current(&database_operation_guard)?;
        if character_id.trim().is_empty() || source.trim().is_empty() || trigger.trim().is_empty() {
            anyhow::bail!("memory observability requires character_id, source and trigger");
        }
        if !crate::config::load_memory_upgrade_config(&memory_upgrade_config_path())
            .observability_enabled
        {
            return Ok(());
        }
        self.record_memory_write_observation(build_periodic_memory_write_observation(
            character_id.trim(),
            source.trim(),
            trigger.trim(),
            started_at.elapsed().as_millis() as i64,
        ))
        .await
    }

    pub async fn periodic_write_observation_for_chat(
        &self,
        character_id: &str,
        started_at: std::time::Instant,
    ) -> Result<()> {
        self.record_periodic_write_if_enabled(
            character_id,
            "chat",
            "periodic_extraction",
            started_at,
        )
        .await
    }

    pub async fn periodic_write_observation_for_telegram(
        &self,
        character_id: &str,
        started_at: std::time::Instant,
    ) -> Result<()> {
        self.record_periodic_write_if_enabled(
            character_id,
            "telegram",
            "periodic_extraction",
            started_at,
        )
        .await
    }

    pub async fn periodic_consolidation_observation(
        &self,
        character_id: &str,
        source: &str,
        started_at: std::time::Instant,
    ) -> Result<()> {
        self.record_periodic_write_if_enabled(
            character_id,
            source,
            "periodic_consolidation",
            started_at,
        )
        .await
    }

    pub fn build_retrieval_observation_for_test(
        character_id: &str,
        query: &str,
        stats: &RetrievalCandidateStats,
    ) -> Result<MemoryRetrievalObservation> {
        let observation =
            build_periodic_retrieval_observation(character_id.trim(), query.trim(), stats);
        validate_memory_retrieval_observation(&observation)?;
        Ok(observation)
    }

    pub fn retrieval_stats_for_test(
        semantic_candidates: usize,
        bm25_candidates: usize,
        fused_candidates: usize,
        injected_count: usize,
    ) -> Result<RetrievalCandidateStats> {
        if injected_count > fused_candidates {
            anyhow::bail!("retrieval injected_count cannot exceed fused_candidates");
        }
        Ok(RetrievalCandidateStats {
            semantic_candidates,
            bm25_candidates,
            fused_candidates,
            injected_count,
            eval_metrics: None,
        })
    }
}
