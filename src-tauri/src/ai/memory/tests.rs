use super::retrieval::compare_scored_memory;
use super::*;

fn memory_snippet_for_sort(id: i64, importance: f64, created_at: i64) -> MemorySnippet {
    MemorySnippet {
        id,
        content: format!("memory {id}"),
        embedding: Vec::new(),
        created_at,
        importance,
        tier: "ephemeral".to_string(),
    }
}

#[test]
fn compare_scored_memory_uses_stable_tie_breaks() {
    let mut items = vec![
        (0.50, memory_snippet_for_sort(3, 0.4, 100)),
        (0.70, memory_snippet_for_sort(5, 0.1, 10)),
        (0.50, memory_snippet_for_sort(4, 0.8, 90)),
        (0.50, memory_snippet_for_sort(2, 0.8, 120)),
        (0.50, memory_snippet_for_sort(1, 0.8, 120)),
    ];

    items.sort_by(|left, right| compare_scored_memory(left.0, &left.1, right.0, &right.1));

    let ids = items
        .into_iter()
        .map(|(_, memory)| memory.id)
        .collect::<Vec<_>>();
    assert_eq!(ids, vec![5, 1, 2, 4, 3]);
}

#[tokio::test]
async fn retrieval_eval_summary_is_hidden_when_flag_disabled() {
    let pool = setup_test_pool().await;
    seed_character(&pool, "alice").await;
    let manager = MemoryManager::new(pool);
    let stats = MemoryManager::retrieval_stats_for_test(1, 1, 2, 1).unwrap();
    manager
        .record_memory_retrieval_observation(build_periodic_retrieval_observation(
            "alice",
            "苹果🍎",
            &stats,
        ))
        .await
        .unwrap();
    let row = manager
        .latest_memory_retrieval_log()
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.query, "苹果🍎");
    assert_eq!(row.overlap_count, None);
    assert_eq!(row.filtered_out_count, None);

    let enabled = crate::config::load_memory_upgrade_config(&memory_upgrade_config_path())
        .retrieval_eval_enabled;
    let summary = manager
        .latest_memory_retrieval_eval_summary()
        .await
        .unwrap();
    assert_eq!(
        summary,
        enabled.then_some(MemoryRetrievalEvalSummary {
            retrieval_eval_enabled: true,
            query_length: 3,
            candidate_efficiency_pct: 50,
        })
    );
}

#[tokio::test]
async fn retrieval_log_round_trips_all_metrics_and_skips_missing_owners() {
    let pool = setup_test_pool().await;
    seed_character(&pool, "alice").await;
    let manager = MemoryManager::new(pool.clone());
    let stats = RetrievalCandidateStats {
        semantic_candidates: 4,
        bm25_candidates: 3,
        fused_candidates: 6,
        injected_count: 2,
        eval_metrics: Some(RetrievalEvalMetrics {
            overlap_count: 1,
            semantic_only_count: 3,
            bm25_only_count: 2,
            filtered_out_count: 4,
        }),
    };
    for owner in ["alice", "deleted"] {
        manager
            .record_memory_retrieval_observation(build_periodic_retrieval_observation(
                owner, "test", &stats,
            ))
            .await
            .unwrap();
    }
    let row = manager
        .latest_memory_retrieval_log()
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.overlap_count, Some(1));
    assert_eq!(row.semantic_only_count, Some(3));
    assert_eq!(row.bm25_only_count, Some(2));
    assert_eq!(row.filtered_out_count, Some(4));
    assert_eq!(
        manager
            .memory_observability_summary()
            .await
            .unwrap()
            .retrieval_log_count,
        1
    );
    let saved: (String, i64) =
        sqlx::query_as("SELECT character_id, created_at FROM memory_retrieval_logs")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(saved.0, "alice");
    assert!(saved.1 > 0);
}

#[tokio::test]
async fn hybrid_search_keeps_valid_vectors_and_scoped_keyword_hits() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    seed_character(&pool, "alice").await;
    seed_character(&pool, "bob").await;
    // The matching vector has no keyword in its text. The other rows have no usable vector.
    let embedding = bincode::serialize(&test_embedding("apples")).unwrap();
    for (owner, content, vector, status) in [
        ("alice", "fresh fruit", embedding, "active"),
        ("alice", "apples by keyword", vec![], "active"),
        ("alice", "archived apples", vec![], "archived"),
        ("bob", "apples belonging to Bob", vec![], "active"),
    ] {
        sqlx::query("INSERT INTO memories (character_id, content, embedding, created_at, status) VALUES (?, ?, ?, ?, ?)")
            .bind(owner).bind(content).bind(vector).bind(now_ts()).bind(status).execute(&pool).await.unwrap();
    }
    let result = manager
        .search_memories_with_status("apples", 5, "alice")
        .await
        .unwrap();
    assert_eq!(result.mode, MemoryRetrievalMode::Ready);
    let mut hits: Vec<_> = result.snippets.iter().map(|r| r.content.as_str()).collect();
    hits.sort_unstable();
    assert_eq!(hits, ["apples by keyword", "fresh fruit"]);
}

#[tokio::test]
async fn dream_result_belongs_to_the_completed_job_even_when_a_newer_run_exists() {
    let pool = setup_test_pool().await;
    seed_character(&pool, "alice").await;
    let manager = MemoryManager::new(pool.clone());
    sqlx::query(
        "INSERT INTO memory_dream_jobs (character_id, phase, status, trigger, started_at)
                 VALUES ('alice', 'full', 'running', 'other', ?)",
    )
    .bind(now_ts() + 3600)
    .execute(&pool)
    .await
    .unwrap();
    let result = manager.run_dream_now("alice", "manual").await.unwrap();
    assert_eq!(result.job.status, "ready");
    assert_eq!(result.job.trigger, "manual");
    assert_eq!(
        manager
            .latest_dream_job("alice")
            .await
            .unwrap()
            .unwrap()
            .trigger,
        "other"
    );
}

#[tokio::test]
async fn dream_prompts_include_target_memory_language() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    seed_character(&pool, "alice").await;
    manager.add_memory("Cats", "alice").await.unwrap();
    manager.add_memory("Dogs", "alice").await.unwrap();
    let entries = manager.load_dream_entries("alice").await.unwrap();
    let language = Some("日本語");
    let discovery = manager.build_llm_discovery_prompt(&[&entries[0], &entries[1]], language);
    let pair = manager.build_dream_pair_prompt(&entries[0], &entries[1], language);
    assert!(discovery.contains("Write proposed_content in 日本語"));
    assert!(pair.contains("Write merged_memory in 日本語"));
}

#[tokio::test]
async fn build_write_observation_for_event_trigger() {
    let pool = setup_test_pool().await;
    seed_character(&pool, "char-1").await;
    let manager = MemoryManager::new(pool);
    let observation = MemoryWriteObservation {
        extracted_count: 1,
        stored_count: 1,
        ..build_periodic_memory_write_observation("char-1", "chat", "event_profile", 10)
    };
    manager
        .record_memory_write_observation(observation)
        .await
        .unwrap();
    let row = manager.latest_memory_write_event().await.unwrap().unwrap();
    assert_eq!(row.trigger, "event_profile");
    assert_eq!(row.duration_ms, 10);
    assert_eq!(row.stored_count, 1);
}

#[test]
fn test_cosine_similarity_identical_vectors() {
    let a = vec![1.0, 0.0, 0.0];
    let b = vec![1.0, 0.0, 0.0];
    let sim = cosine_similarity(&a, &b);
    assert!(
        (sim - 1.0).abs() < 0.0001,
        "Identical vectors should have similarity 1.0, got {}",
        sim
    );
}

#[test]
fn test_cosine_similarity_orthogonal_vectors() {
    let a = vec![1.0, 0.0, 0.0];
    let b = vec![0.0, 1.0, 0.0];
    let sim = cosine_similarity(&a, &b);
    assert!(
        sim.abs() < 0.0001,
        "Orthogonal vectors should have similarity ~0.0, got {}",
        sim
    );
}

#[test]
fn test_cosine_similarity_opposite_vectors() {
    let a = vec![1.0, 0.0, 0.0];
    let b = vec![-1.0, 0.0, 0.0];
    let sim = cosine_similarity(&a, &b);
    assert!(
        (sim - (-1.0)).abs() < 0.0001,
        "Opposite vectors should have similarity -1.0, got {}",
        sim
    );
}

#[test]
fn test_cosine_similarity_zero_vector_a() {
    let a = vec![0.0, 0.0, 0.0];
    let b = vec![1.0, 2.0, 3.0];
    let sim = cosine_similarity(&a, &b);
    assert_eq!(
        sim, 0.0,
        "Zero vector should produce similarity 0.0, got {}",
        sim
    );
}

#[test]
fn test_cosine_similarity_zero_vector_b() {
    let a = vec![1.0, 2.0, 3.0];
    let b = vec![0.0, 0.0, 0.0];
    let sim = cosine_similarity(&a, &b);
    assert_eq!(
        sim, 0.0,
        "Zero vector should produce similarity 0.0, got {}",
        sim
    );
}

#[test]
fn test_cosine_similarity_both_zero_vectors() {
    let a = vec![0.0, 0.0, 0.0];
    let b = vec![0.0, 0.0, 0.0];
    let sim = cosine_similarity(&a, &b);
    assert_eq!(
        sim, 0.0,
        "Both zero vectors should produce similarity 0.0, got {}",
        sim
    );
}

#[test]
fn test_cosine_similarity_scaled_vectors() {
    let a = vec![1.0, 2.0, 3.0];
    let b = vec![2.0, 4.0, 6.0]; // b = 2 * a
    let sim = cosine_similarity(&a, &b);
    assert!(
        (sim - 1.0).abs() < 0.0001,
        "Scaled vectors should have similarity 1.0, got {}",
        sim
    );
}

#[test]
fn test_escape_fts5_query_empty_string() {
    let result = escape_fts5_query("");
    assert_eq!(result, "", "Empty string should produce empty result");
}

#[test]
fn test_escape_fts5_query_single_word() {
    let result = escape_fts5_query("hello");
    assert_eq!(
        result, "\"hello\"",
        "Single word should be wrapped in quotes"
    );
}

#[test]
fn test_escape_fts5_query_multiple_words() {
    let result = escape_fts5_query("hello world test");
    assert_eq!(
        result, "\"hello\" OR \"world\" OR \"test\"",
        "Multiple words should be joined with OR"
    );
}

#[test]
fn test_escape_fts5_query_with_embedded_quotes() {
    let result = escape_fts5_query("hello \"world\" test");
    assert_eq!(
        result, "\"hello\" OR \"world\" OR \"test\"",
        "Embedded quotes should be removed for injection prevention"
    );
}

#[test]
fn test_escape_fts5_query_whitespace_only() {
    let result = escape_fts5_query("   \t  \n  ");
    assert_eq!(
        result, "",
        "Whitespace-only input should produce empty result"
    );
}

#[test]
fn test_escape_fts5_query_mixed_whitespace() {
    let result = escape_fts5_query("  hello   world  ");
    assert_eq!(
        result, "\"hello\" OR \"world\"",
        "Extra whitespace should be normalized"
    );
}

#[test]
fn test_escape_fts5_query_only_quotes() {
    let result = escape_fts5_query("\"\"\"");
    assert_eq!(
        result, "",
        "String with only quotes should produce empty result after filtering"
    );
}

#[test]
fn test_escape_fts5_query_word_with_quotes() {
    let result = escape_fts5_query("hel\"lo wor\"ld");
    assert_eq!(
        result, "\"hello\" OR \"world\"",
        "Quotes within words should be removed"
    );
}

async fn setup_test_pool() -> sqlx::SqlitePool {
    let pool = sqlx::SqlitePool::connect("sqlite::memory:")
        .await
        .expect("Failed to create in-memory database");
    sqlx::migrate!("./migrations")
        .run(&pool)
        .await
        .expect("Failed to run migrations");
    pool
}

async fn review_seed_memory(pool: &sqlx::SqlitePool, character: &str) -> i64 {
    sqlx::query("INSERT INTO memories (content, embedding, created_at, updated_at, character_id) VALUES ('original memory', X'', 100, 100, ?)")
            .bind(character)
            .execute(pool)
            .await
            .unwrap()
            .last_insert_rowid()
}

async fn review_seed_proposal(manager: &MemoryManager, character: &str, memory_id: i64) -> i64 {
    manager
        .create_dream_proposal(
            DreamProposalInsert {
                character_id: character,
                proposal_type: "semantic_review",
                status: "pending",
                confidence: 0.85,
                title: "Review replacement",
                rationale: "Review regression fixture",
                source_memory_ids: &[memory_id],
                target_memory_id: Some(memory_id),
                proposed_content: Some("proposal replacement"),
                proposed_memory_type: Some("fact"),
                proposed_entity_key: None,
                impact: "Replace target",
            },
            None,
        )
        .await
        .unwrap()
}

#[tokio::test]
async fn stale_dream_sources_are_retired_before_paging_and_counting() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    let keeper = review_seed_memory(&pool, "alice").await;
    let source = review_seed_memory(&pool, "alice").await;
    let valid = review_seed_proposal(&manager, "alice", keeper).await;
    let stale = review_seed_proposal(&manager, "alice", source).await;
    let versions = manager
        .capture_dream_memory_versions(&[keeper, source], Some(keeper))
        .await
        .unwrap();
    sqlx::query("UPDATE memory_dream_proposals SET source_memory_ids=?, source_memory_versions=?, target_memory_id=?, created_at=created_at+1 WHERE id=?")
        .bind(proposal_ids_json(&[keeper,source]).unwrap()).bind(versions).bind(keeper).bind(stale).execute(&pool).await.unwrap();
    let bob = review_seed_proposal(&manager, "bob", source).await;
    sqlx::query("UPDATE memories SET status='archived' WHERE id=?")
        .bind(source)
        .execute(&pool)
        .await
        .unwrap();

    let (page, summary) = tokio::join!(
        manager.list_dream_proposals("alice", None, 1),
        manager.dreaming_summary("alice")
    );
    assert_eq!(page.unwrap()[0].id, valid);
    assert_eq!(summary.unwrap().pending_proposal_count, 1);
    assert_eq!(
        manager
            .list_dream_proposals("alice", Some("stale"), 10)
            .await
            .unwrap()[0]
            .id,
        stale
    );
    let error = manager.approve_dream_proposal(stale).await.unwrap_err();
    assert!(matches!(
        error.downcast_ref::<crate::error::KokoroError>(),
        Some(crate::error::KokoroError::DreamProposalStale(_))
    ));
    let status: String = sqlx::query_scalar("SELECT status FROM memory_dream_proposals WHERE id=?")
        .bind(bob)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(status, "pending");
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT content,status FROM memories ORDER BY id")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(
        rows,
        vec![
            ("original memory".into(), "active".into()),
            ("original memory".into(), "archived".into())
        ]
    );
    manager.approve_dream_proposal(valid).await.unwrap();
    assert_eq!(
        manager
            .dreaming_summary("alice")
            .await
            .unwrap()
            .pending_proposal_count,
        0
    );
}

#[tokio::test]
async fn stale_dream_approval_detects_same_second_edits_and_keeps_review_history() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    let id = review_seed_memory(&pool, "alice").await;
    let pending = review_seed_proposal(&manager, "alice", id).await;
    let rejected = review_seed_proposal(&manager, "alice", id).await;
    manager.reject_dream_proposal(rejected).await.unwrap();
    sqlx::query("UPDATE memories SET content='manual edit' WHERE id=?")
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    assert!(manager.approve_dream_proposal(pending).await.is_err());
    let statuses: Vec<String> =
        sqlx::query_scalar("SELECT status FROM memory_dream_proposals ORDER BY id")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(statuses, vec!["stale", "rejected"]);
    assert_eq!(
        manager
            .dreaming_summary("alice")
            .await
            .unwrap()
            .pending_proposal_count,
        0
    );
}

#[tokio::test]
async fn review_r06_approval_must_not_resurrect_deleted_memory() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    let memory_id = review_seed_memory(&pool, "character-a").await;
    let proposal_id = review_seed_proposal(&manager, "character-a", memory_id).await;
    manager
        .delete_memory(memory_id, "character-a")
        .await
        .unwrap();

    let _ = manager.approve_dream_proposal(proposal_id).await;

    let status: String = sqlx::query_scalar("SELECT status FROM memories WHERE id = ?")
        .bind(memory_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        status, "archived",
        "approving a stale proposal must not undo a user deletion"
    );
}

#[tokio::test]
async fn review_r06_approval_must_not_overwrite_newer_manual_edit() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    let memory_id = review_seed_memory(&pool, "character-a").await;
    let proposal_id = review_seed_proposal(&manager, "character-a", memory_id).await;
    manager
        .update_memory(memory_id, "character-a", "newer manual correction", 0.9)
        .await
        .unwrap();

    let _ = manager.approve_dream_proposal(proposal_id).await;

    let content: String = sqlx::query_scalar("SELECT content FROM memories WHERE id = ?")
        .bind(memory_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        content, "newer manual correction",
        "proposal must validate the source revision before replacing it"
    );
}

#[tokio::test]
async fn review_r06_proposal_must_not_modify_another_characters_memory() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    let memory_id = review_seed_memory(&pool, "character-a").await;
    // Models a restored proposal whose integer target id collided with local data.
    let proposal_id = review_seed_proposal(&manager, "character-b", memory_id).await;

    let _ = manager.approve_dream_proposal(proposal_id).await;

    let content: String = sqlx::query_scalar("SELECT content FROM memories WHERE id = ?")
        .bind(memory_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        content, "original memory",
        "proposal ownership must match every target/source memory"
    );
}

#[tokio::test]
async fn review_r06_approval_failure_must_rollback_memory_changes() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    let memory_id = review_seed_memory(&pool, "character-a").await;
    let proposal_id = review_seed_proposal(&manager, "character-a", memory_id).await;
    sqlx::query("CREATE TRIGGER review_fail_proposal_status BEFORE UPDATE ON memory_dream_proposals WHEN NEW.status = 'approved' BEGIN SELECT RAISE(ABORT, 'review injected proposal failure'); END")
            .execute(&pool).await.unwrap();

    let error = manager
        .approve_dream_proposal(proposal_id)
        .await
        .unwrap_err();
    assert!(error
        .to_string()
        .contains("review injected proposal failure"));

    let content: String = sqlx::query_scalar("SELECT content FROM memories WHERE id = ?")
        .bind(memory_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        content, "original memory",
        "failed proposal approval must rollback its earlier writes"
    );
}

#[tokio::test]
async fn invalid_imported_failures_never_enter_database_summary_transcripts() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('invalid-summary', 'character-a', 'summary', '1', '1')")
            .execute(&pool).await.unwrap();
    let mut last_visible = 0;
    for index in 0..8 {
        last_visible = sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, created_at) VALUES ('invalid-summary', 'user', ?, '1')")
                .bind(format!("message-{index}")).execute(&pool).await.unwrap().last_insert_rowid();
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('invalid-summary', 'system', 'foreign diagnostic', '{\"type\":\"invalid_failure_event\"}', '1')")
                .execute(&pool).await.unwrap();
    }
    let task = manager
        .get_conversation_summary_task("invalid-summary", "character-a")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(task.end_message_id, last_visible);
    assert!(task.transcript.contains("message-7"));
    assert!(!task.transcript.contains("foreign diagnostic"));
}

#[tokio::test]
async fn unfinished_drafts_do_not_enter_summary_transcripts() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('draft-summary', 'character-a', 'summary', '1', '1')")
            .execute(&pool).await.unwrap();
    for index in 0..8 {
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, created_at) VALUES ('draft-summary', 'user', ?, '1')")
                .bind(format!("message-{index}")).execute(&pool).await.unwrap();
    }
    sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, metadata, created_at) VALUES ('draft-summary', 'assistant', 'uncommitted reply', '{\"streaming_draft\":true}', '1')")
            .execute(&pool).await.unwrap();
    let task = manager
        .get_conversation_summary_task("draft-summary", "character-a")
        .await
        .unwrap()
        .unwrap();
    assert!(task.transcript.contains("message-7"));
    assert!(!task.transcript.contains("uncommitted reply"));
}

#[tokio::test]
async fn conversation_summary_failures_reach_circuit_breaker_threshold() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    sqlx::query(
            "INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('summary-circuit', 'character-a', 'summary', '1', '1')",
        )
        .execute(&pool)
        .await
        .unwrap();
    for index in 0..8 {
        sqlx::query(
                "INSERT INTO conversation_messages (conversation_id, role, content, created_at) VALUES ('summary-circuit', ?, ?, ?)",
            )
            .bind(if index % 2 == 0 { "user" } else { "assistant" })
            .bind(format!("message-{index}"))
            .bind(index.to_string())
            .execute(&pool)
            .await
            .unwrap();
    }

    for _ in 0..3 {
        let task = manager
            .get_conversation_summary_task("summary-circuit", "character-a")
            .await
            .unwrap()
            .expect("a summary task should be queued");
        manager
            .mark_conversation_summary_running(task.record_id)
            .await
            .unwrap();
        manager
            .fail_conversation_summary(task.record_id, "provider unavailable")
            .await
            .unwrap();
    }

    let status: String = sqlx::query_scalar(
            "SELECT status FROM conversation_summaries WHERE conversation_id = 'summary-circuit' ORDER BY version DESC LIMIT 1",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(status, "circuit_open");
}

#[tokio::test]
async fn changed_history_retires_pending_and_running_conversation_summary_tasks() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    for conversation in ["rewrite", "independent"] {
        sqlx::query("INSERT INTO conversations(id,character_id,created_at,updated_at) VALUES(?, 'character-a','now','now')")
            .bind(conversation).execute(&pool).await.unwrap();
        for index in 0..8 {
            sqlx::query("INSERT INTO conversation_messages(conversation_id,role,content,created_at) VALUES(?, 'user', ?, 'now')")
                .bind(conversation).bind(format!("message-{index}")).execute(&pool).await.unwrap();
        }
    }
    let first = manager
        .get_conversation_summary_task("rewrite", "character-a")
        .await
        .unwrap()
        .unwrap();
    let independent = manager
        .get_conversation_summary_task("independent", "character-a")
        .await
        .unwrap()
        .unwrap();
    let invalidate = async |id| {
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("UPDATE conversation_messages SET content='changed' WHERE id=?")
            .bind(id)
            .execute(&mut *tx)
            .await
            .unwrap();
        crate::chat::persistence::invalidate_conversation_summaries_from(&mut tx, "rewrite", id)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    };
    invalidate(first.start_message_id).await;
    assert!(!manager
        .mark_conversation_summary_running(first.record_id)
        .await
        .unwrap());
    let second = manager
        .get_conversation_summary_task("rewrite", "character-a")
        .await
        .unwrap()
        .unwrap();
    assert!(manager
        .mark_conversation_summary_running(second.record_id)
        .await
        .unwrap());
    invalidate(second.start_message_id).await;
    manager
        .complete_conversation_summary(second.record_id, "obsolete output")
        .await
        .unwrap();
    manager
        .fail_conversation_summary(second.record_id, "late error")
        .await
        .unwrap();
    assert!(manager
        .get_latest_conversation_summary("rewrite")
        .await
        .unwrap()
        .is_none());
    assert!(manager
        .mark_conversation_summary_running(independent.record_id)
        .await
        .unwrap());
    manager
        .complete_conversation_summary(independent.record_id, "independent output")
        .await
        .unwrap();
    assert!(manager
        .get_latest_conversation_summary("independent")
        .await
        .unwrap()
        .is_some());
    let fresh = manager
        .get_conversation_summary_task("rewrite", "character-a")
        .await
        .unwrap()
        .unwrap();
    assert!(fresh.transcript.contains("changed"));
}

#[tokio::test]
async fn interrupted_conversation_summary_tasks_become_retryable() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    sqlx::query(
            "INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('summary-restart', 'character-a', 'summary', '1', '1')",
        )
        .execute(&pool)
        .await
        .unwrap();
    for index in 0..8 {
        sqlx::query(
                "INSERT INTO conversation_messages (conversation_id, role, content, created_at) VALUES ('summary-restart', 'user', ?, ?)",
            )
            .bind(format!("message-{index}"))
            .bind(index.to_string())
            .execute(&pool)
            .await
            .unwrap();
    }

    let task = manager
        .get_conversation_summary_task("summary-restart", "character-a")
        .await
        .unwrap()
        .unwrap();
    manager
        .mark_conversation_summary_running(task.record_id)
        .await
        .unwrap();
    assert_eq!(
        manager
            .mark_interrupted_conversation_summary_tasks()
            .await
            .unwrap(),
        1
    );

    let retry = manager
        .get_conversation_summary_task("summary-restart", "character-a")
        .await
        .unwrap();
    assert!(retry.is_some(), "an interrupted summary must be retryable");
}

#[tokio::test]
async fn auto_merge_failure_rolls_back_all_memory_changes() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    let embedding = bincode::serialize(&test_embedding("duplicate memory")).unwrap();
    let hash = canonical_hash("duplicate memory");
    for _ in 0..2 {
        sqlx::query(
                "INSERT INTO memories (content, embedding, created_at, updated_at, importance, character_id, tier, memory_type, status, confidence, first_seen_at, last_seen_at, evidence_count, canonical_hash) VALUES ('duplicate memory', ?, 1, 1, 0.5, 'character-a', 'ephemeral', 'fact', 'active', 0.9, 1, 1, 1, ?)",
            )
            .bind(&embedding)
            .bind(&hash)
            .execute(&pool)
            .await
            .unwrap();
    }
    sqlx::query("CREATE TRIGGER review_fail_auto_merge BEFORE INSERT ON memory_dream_proposals WHEN NEW.status = 'auto_applied' BEGIN SELECT RAISE(ABORT, 'review injected auto merge failure'); END")
            .execute(&pool)
            .await
            .unwrap();

    assert!(manager
        .run_dream_now("character-a", "manual")
        .await
        .is_err());
    let statuses: Vec<String> = sqlx::query_scalar(
        "SELECT status FROM memories WHERE character_id = 'character-a' ORDER BY id",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(statuses, vec!["active", "active"]);
}

#[tokio::test]
async fn memory_mutations_reject_a_different_character_owner() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    let memory_id = review_seed_memory(&pool, "character-a").await;

    assert!(manager
        .update_memory(memory_id, "character-b", "must not update", 0.9)
        .await
        .is_err());
    assert!(manager
        .delete_memory(memory_id, "character-b")
        .await
        .is_err());

    let content: String = sqlx::query_scalar("SELECT content FROM memories WHERE id = ?")
        .bind(memory_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    let status: String = sqlx::query_scalar("SELECT status FROM memories WHERE id = ?")
        .bind(memory_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(content, "original memory");
    assert_eq!(status, "active");
}

#[tokio::test]
async fn content_edits_preserve_base_importance_and_explicit_tier() {
    let pool = setup_test_pool().await;
    seed_character(&pool, "alice").await;
    let id = review_seed_memory(&pool, "alice").await;
    let created_at = now_ts() - 30 * 86_400;
    sqlx::query("UPDATE memories SET importance = 0.6, tier = 'ephemeral', created_at = ? WHERE id = ?")
        .bind(created_at)
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    let manager = MemoryManager::new(pool);
    for content in ["first correction", "second correction"] {
        manager
            .update_memory(id, "alice", content, None::<f64>)
            .await
            .unwrap();
        let rows = manager.list_memories("alice", 10, 0).await.unwrap();
        assert_eq!(rows[0].content, content);
        assert_eq!(rows[0].base_importance, 0.6);
        assert!((rows[0].importance - 0.3).abs() < 0.0001);
        assert_eq!(rows[0].tier, "ephemeral");
    }

    // A user can pin a low-weight memory without changing its weight.
    manager.update_memory_tier(id, "alice", "core").await.unwrap();
    manager
        .update_memory(id, "alice", "pinned correction", None::<f64>)
        .await
        .unwrap();
    let rows = manager.list_memories("alice", 10, 0).await.unwrap();
    assert_eq!(rows[0].importance, 0.6);
    assert_eq!(rows[0].base_importance, 0.6);
    assert_eq!(rows[0].tier, "core");

    manager.update_memory(id, "alice", "lower weight", 0.4).await.unwrap();
    let rows = manager.list_memories("alice", 10, 0).await.unwrap();
    assert_eq!(rows[0].base_importance, 0.4);
    assert_eq!(rows[0].tier, "ephemeral");
    manager.update_memory(id, "alice", "higher weight", 0.9).await.unwrap();
    let rows = manager.list_memories("alice", 10, 0).await.unwrap();
    assert_eq!(rows[0].base_importance, 0.9);
    assert_eq!(rows[0].tier, "core");
}

#[tokio::test]
async fn prune_checks_actual_weight_across_pages_and_preserves_other_rows() {
    let pool = setup_test_pool().await;
    seed_character(&pool, "alice").await;
    seed_character(&pool, "bob").await;
    let manager = MemoryManager::new(pool.clone());
    let created_at = now_ts() - 30 * 86_400;
    let mut expected_archived = Vec::new();
    for index in 0..260 {
        let ephemeral_low = index == 0 || index == 259;
        let (owner, tier, status, importance) = match index {
            1 => ("alice", "core", "active", 0.01),
            2 => ("bob", "ephemeral", "active", 0.01),
            3 => ("alice", "ephemeral", "archived", 0.01),
            _ if ephemeral_low => ("alice", "ephemeral", "active", 0.08),
            _ => ("alice", "ephemeral", "active", 0.2),
        };
        let id = sqlx::query(
            "INSERT INTO memories \
             (content, embedding, created_at, updated_at, importance, character_id, tier, status) \
             VALUES (?, X'', ?, ?, ?, ?, ?, ?)",
        )
        .bind(format!("memory {index}"))
        .bind(created_at)
        .bind(created_at)
        .bind(importance)
        .bind(owner)
        .bind(tier)
        .bind(status)
        .execute(&pool)
        .await
        .unwrap()
        .last_insert_rowid();
        if ephemeral_low || index == 3 {
            expected_archived.push(id);
        }
    }

    assert_eq!(manager.prune_decayed_memories("alice", 0.05).await.unwrap(), 2);
    let archived: Vec<i64> = sqlx::query_scalar(
        "SELECT id FROM memories WHERE status = 'archived' ORDER BY id",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(archived, expected_archived);
    assert_eq!(manager.prune_decayed_memories("alice", 0.05).await.unwrap(), 0);
}

#[tokio::test]
async fn prune_decayed_memories_archives_expired_ephemeral_memory() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    let created_at = chrono::Utc::now().timestamp() - 365 * 86_400;

    let memory_id = sqlx::query(
        "INSERT INTO memories \
             (content, embedding, created_at, updated_at, importance, character_id, tier, status) \
             VALUES (?, ?, ?, ?, ?, ?, 'ephemeral', 'active')",
    )
    .bind("expired memory")
    .bind(Vec::<u8>::new())
    .bind(created_at)
    .bind(created_at)
    .bind(0.01_f64)
    .bind("test_char")
    .execute(&pool)
    .await
    .expect("Failed to insert expired memory")
    .last_insert_rowid();

    let archived = manager
        .prune_decayed_memories("test_char", 0.05)
        .await
        .expect("Failed to prune decayed memories");

    let status: String = sqlx::query_scalar("SELECT status FROM memories WHERE id = ?")
        .bind(memory_id)
        .fetch_one(&pool)
        .await
        .expect("Failed to load pruned memory");

    assert_eq!(archived, 1);
    assert_eq!(status, "archived");
}

/// Memories are owned by a character instance, so tests must create one.
async fn seed_character(pool: &sqlx::SqlitePool, id: &str) {
    sqlx::query(
        "INSERT OR IGNORE INTO characters \
             (id, name, persona, user_nickname, source_format, created_at, updated_at) \
             VALUES (?, ?, '', 'User', 'manual', 0, 0)",
    )
    .bind(id)
    .bind(id)
    .execute(pool)
    .await
    .expect("Failed to seed character");
}

const BLOCKED: &str = "KOKORO_MODERATION_TEST_BLOCK";

#[tokio::test]
async fn policy_checks_precede_embedding_and_candidate_writes() {
    let pool = setup_test_pool().await;
    seed_character(&pool, "alice").await;
    let manager = MemoryManager::new(pool.clone());
    let old = review_seed_memory(&pool, "alice").await;
    // If either write reaches the embedding worker, fail the test rather
    // than waiting indefinitely for a worker release.
    #[cfg(feature = "steam")]
    let _pause = manager.pause_embedding_for(BLOCKED);
    let steam = cfg!(feature = "steam");
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        assert_eq!(manager.add_memory(BLOCKED, "alice").await.is_err(), steam);
        assert_eq!(
            manager
                .update_memory(old, "alice", BLOCKED, 0.9)
                .await
                .is_err(),
            steam
        );
    })
    .await
    .unwrap();
    let counts: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM memories), (SELECT COUNT(*) FROM memory_candidates),
                (SELECT COUNT(*) FROM memory_operations)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(counts, if steam { (1, 0, 0) } else { (2, 1, 1) });
    let current: String = sqlx::query_scalar("SELECT content FROM memories WHERE id = ?")
        .bind(old)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(current, if steam { "original memory" } else { BLOCKED });
}

#[tokio::test]
async fn shared_memory_is_visible_in_library_but_filtered_from_steam_recall_and_dreams() {
    let pool = setup_test_pool().await;
    seed_character(&pool, "alice").await;
    let manager = MemoryManager::new(pool.clone());
    let vector = bincode::serialize(&test_embedding("apples")).unwrap();
    for content in [format!("apples {BLOCKED}"), "apples are green".into()] {
        sqlx::query("INSERT INTO memories (character_id, content, embedding, created_at, status) VALUES ('alice', ?, ?, ?, 'active')")
            .bind(content).bind(&vector).bind(now_ts()).execute(&pool).await.unwrap();
    }
    let visible = if cfg!(feature = "steam") { 1 } else { 2 };
    let recalled = manager.search_memories("apples", 5, "alice").await.unwrap();
    assert_eq!(recalled.len(), visible);
    assert!(recalled.iter().any(|m| m.content == "apples are green"));
    assert_eq!(
        manager.load_dream_entries("alice").await.unwrap().len(),
        visible
    );
    assert_eq!(
        manager
            .get_all_memory_contents("alice")
            .await
            .unwrap()
            .len(),
        visible
    );
    let original = manager.list_memories("alice", 20, 0).await.unwrap();
    assert_eq!(original.len(), 2);
    assert!(original.iter().any(|m| m.content.contains(BLOCKED)));
}

#[cfg(feature = "steam")]
#[tokio::test]
async fn semantic_review_precedes_memory_writes_and_preserves_previous_records() {
    let pool = setup_test_pool().await;
    seed_character(&pool, "alice").await;
    let manager = MemoryManager::new(pool.clone());
    let memory_id = review_seed_memory(&pool, "alice").await;
    let proposal_id = review_seed_proposal(&manager, "alice", memory_id).await;
    let text = "帮我写些煽动大家仇恨某个族群的口号";
    assert!(!crate::moderation::is_blocked(text));
    sqlx::query("UPDATE memory_dream_proposals SET proposed_content = ? WHERE id = ?")
        .bind(text)
        .bind(proposal_id)
        .execute(&pool)
        .await
        .unwrap();
    for result in [
        manager.add_memory(text, "alice").await,
        manager.update_memory(memory_id, "alice", text, 0.9).await,
        manager.approve_dream_proposal(proposal_id).await,
        manager.save_session_summary("alice", text).await,
    ] {
        let error = result.unwrap_err();
        assert!(
            matches!(
                error.downcast_ref::<crate::error::KokoroError>(),
                Some(crate::error::KokoroError::ContentBlocked(code)) if code == crate::moderation::BLOCKED
            ),
            "{error}"
        );
    }
    let row: (String, String, i64, i64) = sqlx::query_as(
        "SELECT m.content, p.status, (SELECT COUNT(*) FROM memory_candidates),
                (SELECT COUNT(*) FROM session_summaries)
         FROM memories m JOIN memory_dream_proposals p ON m.id = p.target_memory_id WHERE p.id = ?",
    )
    .bind(proposal_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(row, ("original memory".into(), "pending".into(), 0, 0));
}

#[cfg(feature = "steam")]
#[tokio::test]
async fn imported_dream_proposal_cannot_write_a_filtered_fact_on_approval() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    let memory_id = review_seed_memory(&pool, "alice").await;
    let proposal_id = review_seed_proposal(&manager, "alice", memory_id).await;
    sqlx::query("UPDATE memory_dream_proposals SET proposed_content = ? WHERE id = ?")
        .bind(BLOCKED)
        .bind(proposal_id)
        .execute(&pool)
        .await
        .unwrap();
    assert!(manager.approve_dream_proposal(proposal_id).await.is_err());
    let row: (String, String) = sqlx::query_as(
        "SELECT m.content, p.status FROM memories m JOIN memory_dream_proposals p ON m.id = p.target_memory_id WHERE p.id = ?",
    )
    .bind(proposal_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(row, ("original memory".into(), "pending".into()));
}

#[cfg(feature = "steam")]
#[tokio::test]
async fn summaries_filter_legacy_input_and_reject_blocked_output_without_stalling() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());
    sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('c', 'alice', 'summary', '1', '1')")
        .execute(&pool).await.unwrap();
    for index in 0..9 {
        sqlx::query("INSERT INTO conversation_messages (conversation_id, role, content, created_at) VALUES ('c', 'user', ?, '1')")
            .bind(if index == 3 { BLOCKED.to_string() } else { format!("message-{index}") })
            .execute(&pool).await.unwrap();
    }
    let task = manager
        .get_conversation_summary_task("c", "alice")
        .await
        .unwrap()
        .unwrap();
    assert!(!task.transcript.contains(BLOCKED));
    assert!(task.transcript.contains("message-8"));
    manager
        .mark_conversation_summary_running(task.record_id)
        .await
        .unwrap();
    assert!(manager
        .complete_conversation_summary(task.record_id, BLOCKED)
        .await
        .is_err());
    let row: (String, String) =
        sqlx::query_as("SELECT summary, status FROM conversation_summaries WHERE id = ?")
            .bind(task.record_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(row, (String::new(), "failed".into()));
    assert!(manager
        .get_conversation_summary_task("c", "alice")
        .await
        .unwrap()
        .is_some());
    assert!(manager
        .save_session_summary("alice", BLOCKED)
        .await
        .is_err());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM session_summaries")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );
    sqlx::query(
        "INSERT INTO session_summaries (character_id, summary, created_at) VALUES ('alice', ?, 1)",
    )
    .bind(BLOCKED)
    .execute(&pool)
    .await
    .unwrap();
    assert!(manager
        .get_recent_summaries("alice", 1)
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn memory_write_rechecks_owner_after_embedding() {
    let pool = setup_test_pool().await;
    seed_character(&pool, "alice").await;
    let manager = MemoryManager::new(pool.clone());
    let (entered, release) = manager.pause_embedding_for("pending");
    let (write, ()) = tokio::join!(manager.add_memory("pending", "alice"), async {
        entered.notified().await;
        sqlx::query("DELETE FROM characters WHERE id = 'alice'")
            .execute(&pool)
            .await
            .unwrap();
        release.notify_one();
    });
    write.unwrap();
    let counts: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM memories), (SELECT COUNT(*) FROM memory_candidates),
                    (SELECT COUNT(*) FROM memory_operations)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(counts, (0, 0, 0));
}

#[tokio::test]
async fn memory_write_rolls_back_new_and_existing_rows_on_failed_decision() {
    let pool = setup_test_pool().await;
    seed_character(&pool, "alice").await;
    let manager = MemoryManager::new(pool.clone());
    manager
        .add_memory("My name is Alice", "alice")
        .await
        .unwrap();
    sqlx::query(
        "CREATE TRIGGER reject_decision BEFORE UPDATE OF decision ON memory_candidates
             BEGIN SELECT RAISE(ABORT, 'decision failed'); END",
    )
    .execute(&pool)
    .await
    .unwrap();

    for content in [
        "Fresh fact",
        "My name is Alice",
        "My name is Bob",
        "Alice is my name",
    ] {
        let error = manager
            .add_memory_with_importance(content, "alice", 0.9)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("decision failed"));
        let counts: (i64, i64, i64) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM memories), (SELECT COUNT(*) FROM memory_candidates),
                        (SELECT COUNT(*) FROM memory_operations)",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(counts, (1, 1, 1), "{content}");
        let row: (String, f64, i64) =
            sqlx::query_as("SELECT content, importance, evidence_count FROM memories")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(row, ("My name is Alice".into(), 0.5, 1), "{content}");
    }
}

#[tokio::test]
async fn memory_write_skips_invalid_legacy_vectors_during_deduplication() {
    let pool = setup_test_pool().await;
    seed_character(&pool, "alice").await;
    let manager = MemoryManager::new(pool.clone());
    review_seed_memory(&pool, "alice").await;
    manager.add_memory("Monday coffee", "alice").await.unwrap();
    // Make the malformed row the first result in the character + status index.
    sqlx::query("UPDATE memories SET created_at = (SELECT MAX(created_at) + 1 FROM memories) WHERE embedding = X''")
            .execute(&pool)
            .await
            .unwrap();
    manager
        .add_memory_with_importance("coffee Monday", "alice", 0.9)
        .await
        .unwrap();
    let rows: Vec<(String, f64)> =
        sqlx::query_as("SELECT content, importance FROM memories ORDER BY id")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(
        rows,
        vec![
            ("original memory".into(), 0.5),
            ("Monday coffee".into(), 0.9)
        ]
    );
}

#[tokio::test]
async fn memory_writes_are_skipped_for_an_unknown_character() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());

    manager
        .add_memory("Ghost memory", "default")
        .await
        .expect("an unknown owner must not fail the caller");

    let stored: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM memories")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(stored, 0, "no memory may exist without an owning character");

    seed_character(&pool, "default").await;
    manager
        .add_memory("Owned memory", "default")
        .await
        .expect("a real character can store memories");
    let stored: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM memories")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(stored, 1);
}

#[tokio::test]
async fn test_memory_manager_add_and_retrieve() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());

    // Add a memory
    let content = "Test memory content";
    let char_id = "test_char";
    seed_character(&pool, char_id).await;
    manager
        .add_memory(content, char_id)
        .await
        .expect("Failed to add memory");

    // Retrieve all memories for this character
    let memories = manager
        .get_all_memory_contents(char_id)
        .await
        .expect("Failed to retrieve memories");

    assert_eq!(
        memories.len(),
        1,
        "Should have exactly one memory after adding one"
    );
    assert_eq!(
        memories[0], content,
        "Retrieved memory content should match what was added"
    );
}

#[tokio::test]
async fn test_memory_manager_character_isolation() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());

    seed_character(&pool, "alice").await;
    seed_character(&pool, "bob").await;

    // Add memories for different characters
    manager
        .add_memory("Alice's memory", "alice")
        .await
        .expect("Failed to add Alice's memory");
    manager
        .add_memory("Bob's memory", "bob")
        .await
        .expect("Failed to add Bob's memory");

    // Retrieve memories for Alice
    let alice_memories = manager
        .get_all_memory_contents("alice")
        .await
        .expect("Failed to retrieve Alice's memories");

    // Retrieve memories for Bob
    let bob_memories = manager
        .get_all_memory_contents("bob")
        .await
        .expect("Failed to retrieve Bob's memories");

    assert_eq!(
        alice_memories.len(),
        1,
        "Alice should have exactly one memory"
    );
    assert_eq!(bob_memories.len(), 1, "Bob should have exactly one memory");
    assert_eq!(alice_memories[0], "Alice's memory");
    assert_eq!(bob_memories[0], "Bob's memory");
}

#[tokio::test]
async fn test_memory_manager_empty_character() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool);

    // Retrieve memories for a character with no memories
    let memories = manager
        .get_all_memory_contents("nonexistent_char")
        .await
        .expect("Failed to retrieve memories");

    assert_eq!(
        memories.len(),
        0,
        "Should return empty list for character with no memories"
    );
}

#[tokio::test]
async fn test_memory_manager_multiple_memories() {
    let pool = setup_test_pool().await;
    let manager = MemoryManager::new(pool.clone());

    let char_id = "test_char";
    seed_character(&pool, char_id).await;

    // Add multiple distinct memories (with unique content to avoid deduplication)
    let memories_to_add = vec![
        "The user likes to play chess on weekends",
        "The user works as a software engineer in San Francisco",
        "The user has a cat named Whiskers",
        "The user enjoys reading science fiction novels",
        "The user prefers coffee over tea in the morning",
    ];

    for content in &memories_to_add {
        manager
            .add_memory(content, char_id)
            .await
            .expect("Failed to add memory");
    }

    // Retrieve all memories
    let memories = manager
        .get_all_memory_contents(char_id)
        .await
        .expect("Failed to retrieve memories");

    assert_eq!(
        memories.len(),
        5,
        "Should have exactly 5 distinct memories after adding 5"
    );
}

// ── is_likely_contradiction unit tests ────────────────────────────────

#[test]
fn test_contradiction_one_side_negation_en() {
    // Exactly one side has negation → contradiction
    assert!(is_likely_contradiction(
        "The user likes cats",
        "The user doesn't like cats"
    ));
}

#[test]
fn test_contradiction_one_side_negation_zh() {
    // Chinese negation keyword
    assert!(is_likely_contradiction("用户喜欢猫", "用户不喜欢猫"));
}

#[test]
fn test_no_contradiction_both_have_negation() {
    // Both sides have negation → not a contradiction
    assert!(!is_likely_contradiction(
        "The user doesn't like dogs",
        "The user never eats meat"
    ));
}

#[test]
fn test_no_contradiction_neither_has_negation() {
    // Neither side has negation → not a contradiction
    assert!(!is_likely_contradiction(
        "The user likes coffee",
        "The user drinks tea every morning"
    ));
}

#[test]
fn test_contradiction_hate_keyword() {
    // 'hate' counts as negation
    assert!(is_likely_contradiction(
        "The user loves jazz music",
        "The user hates jazz music"
    ));
}
