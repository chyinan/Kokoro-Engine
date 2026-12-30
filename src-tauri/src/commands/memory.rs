// pattern: Imperative Shell
use crate::ai::context::AIOrchestrator;
use crate::error::KokoroError;
use crate::ipc::wire::{emit, Response};
use crate::llm::service::LlmService;
use serde::Deserialize;
use tauri::State;

#[derive(Deserialize, specta::Type)]
pub struct ListMemoriesRequest {
    pub character_id: String,
    #[serde(default = "default_limit")]
    pub limit: i64,
    #[serde(default)]
    pub offset: i64,
}

fn default_limit() -> i64 {
    50
}

#[derive(serde::Serialize, specta::Type)]
pub struct ListMemoriesResponse {
    pub memories: Vec<crate::ai::memory::MemoryRecord>,
    pub total: i64,
}

#[tauri::command]
#[specta::specta]
pub async fn list_memories(
    request: ListMemoriesRequest,
    state: State<'_, AIOrchestrator>,
) -> Result<Response<ListMemoriesResponse>, KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "memory", "list_memories")?;
    tracing::info!(
        target: "memory",
        "[Memory] list_memories called for character_id='{}', limit={}, offset={}",
        request.character_id, request.limit, request.offset
    );
    let memories = state
        .memory_manager
        .list_memories(&request.character_id, request.limit, request.offset)
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))?;

    let total = state
        .memory_manager
        .count_memories(&request.character_id)
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))?;

    Ok(Response(ListMemoriesResponse { memories, total }))
}

#[derive(Deserialize, specta::Type)]
pub struct UpdateMemoryRequest {
    pub character_id: String,
    pub id: i64,
    pub content: String,
    pub importance: Option<f64>,
}

fn memory_write_error(error: anyhow::Error) -> KokoroError {
    match error.downcast_ref::<KokoroError>() {
        Some(issue @ (KokoroError::ContentBlocked(_) | KokoroError::DreamProposalStale(_))) => {
            issue.clone()
        }
        _ => KokoroError::Database(error.to_string()),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn update_memory(
    request: UpdateMemoryRequest,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "memory", "update_memory")?;
    if request.character_id.trim().is_empty() {
        return Err(KokoroError::Validation(
            "character_id must not be empty".to_string(),
        ));
    }
    state
        .memory_manager
        .update_memory(
            request.id,
            &request.character_id,
            &request.content,
            request.importance,
        )
        .await
        .map_err(memory_write_error)
}

#[derive(Deserialize, specta::Type)]
pub struct DeleteMemoryRequest {
    pub character_id: String,
    pub id: i64,
}

#[tauri::command]
#[specta::specta]
pub async fn delete_memory(
    request: DeleteMemoryRequest,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "memory", "delete_memory")?;
    if request.character_id.trim().is_empty() {
        return Err(KokoroError::Validation(
            "character_id must not be empty".to_string(),
        ));
    }
    state
        .memory_manager
        .delete_memory(request.id, &request.character_id)
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))
}

#[derive(Deserialize, specta::Type)]
pub struct UpdateMemoryTierRequest {
    pub character_id: String,
    pub id: i64,
    pub tier: String,
}

#[tauri::command]
#[specta::specta]
pub async fn update_memory_tier(
    request: UpdateMemoryTierRequest,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "memory", "update_memory_tier")?;
    if request.character_id.trim().is_empty() {
        return Err(KokoroError::Validation(
            "character_id must not be empty".to_string(),
        ));
    }
    if request.tier != "core" && request.tier != "ephemeral" {
        return Err(KokoroError::Validation(
            "tier must be 'core' or 'ephemeral'".to_string(),
        ));
    }
    state
        .memory_manager
        .update_memory_tier(request.id, &request.character_id, &request.tier)
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))
}

#[derive(Deserialize, specta::Type)]
pub struct DreamCharacterRequest {
    pub character_id: String,
}

#[derive(Deserialize, specta::Type)]
pub struct ListDreamJobsRequest {
    pub character_id: String,
    #[serde(default = "default_dream_limit")]
    pub limit: i64,
}

#[derive(Deserialize, specta::Type)]
pub struct ListDreamProposalsRequest {
    pub character_id: String,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default = "default_dream_limit")]
    pub limit: i64,
}

#[derive(Deserialize, specta::Type)]
pub struct DreamProposalRequest {
    pub id: i64,
}

fn default_dream_limit() -> i64 {
    50
}

#[tauri::command]
#[specta::specta]
pub async fn run_dream_now(
    request: DreamCharacterRequest,
    state: State<'_, AIOrchestrator>,
    llm_state: State<'_, LlmService>,
) -> Result<Response<crate::ai::memory::MemoryDreamRunResult>, KokoroError> {
    let _dream = state
        .chat_memory_work()
        .lease("manual-dream")
        .map_err(|error| KokoroError::Internal(error.to_string()))?;
    let provider = llm_state.system_provider().await;
    let target_language = state.response_language.lock().await.clone();
    state
        .memory_manager
        .run_dream_now_with_provider(
            &request.character_id,
            "manual",
            Some(provider),
            Some(target_language),
        )
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))
        .map(Response)
}

#[tauri::command]
#[specta::specta]
pub async fn get_dreaming_summary(
    request: DreamCharacterRequest,
    state: State<'_, AIOrchestrator>,
) -> Result<Response<crate::ai::memory::MemoryDreamingSummary>, KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "memory", "get_dreaming_summary")?;
    state
        .memory_manager
        .dreaming_summary(&request.character_id)
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))
        .map(Response)
}

#[tauri::command]
#[specta::specta]
pub async fn list_dream_jobs(
    request: ListDreamJobsRequest,
    state: State<'_, AIOrchestrator>,
) -> Result<Response<Vec<crate::ai::memory::MemoryDreamJobRecord>>, KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "memory", "list_dream_jobs")?;
    state
        .memory_manager
        .list_dream_jobs(&request.character_id, request.limit)
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))
        .map(Response)
}

#[tauri::command]
#[specta::specta]
pub async fn list_dream_proposals(
    request: ListDreamProposalsRequest,
    state: State<'_, AIOrchestrator>,
) -> Result<Response<Vec<crate::ai::memory::MemoryDreamProposalRecord>>, KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "memory", "list_dream_proposals")?;
    state
        .memory_manager
        .list_dream_proposals(
            &request.character_id,
            request.status.as_deref(),
            request.limit,
        )
        .await
        .map_err(|e| KokoroError::Database(e.to_string()))
        .map(Response)
}

#[tauri::command]
#[specta::specta]
pub async fn approve_dream_proposal(
    request: DreamProposalRequest,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "memory", "approve_dream_proposal")?;
    state
        .memory_manager
        .approve_dream_proposal(request.id)
        .await
        .map_err(memory_write_error)
}

#[tauri::command]
#[specta::specta]
pub async fn reject_dream_proposal(
    request: DreamProposalRequest,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "memory", "reject_dream_proposal")?;
    state
        .memory_manager
        .reject_dream_proposal(request.id)
        .await
        .map_err(memory_write_error)
}

#[tauri::command]
#[specta::specta]
pub async fn get_memory_embedding_model_status(
) -> Result<crate::ai::memory::MemoryEmbeddingModelStatus, KokoroError> {
    Ok(crate::ai::memory::memory_embedding_model_status())
}

#[tauri::command]
#[specta::specta]
pub async fn download_memory_embedding_model(
    app: tauri::AppHandle,
) -> Result<crate::ai::memory::MemoryEmbeddingModelStatus, KokoroError> {
    let _download = crate::ipc::admit_operation(&app, "memory-model", "embedding-download")?;
    crate::ai::memory::download_memory_embedding_model(move |progress| {
        emit(&app, progress).map_err(|error| error.to_string())
    })
    .await
    .map_err(KokoroError::Internal)
}

/// Only the current day's confirmed labels cross into the idle-chat context.
#[tauri::command]
#[specta::specta]
pub async fn set_today_anniversaries(
    character_id: String,
    day: String,
    titles: Vec<String>,
    state: State<'_, AIOrchestrator>,
) -> Result<(), KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "memory", "set_today_anniversaries")?;
    let today = chrono::Local::now().date_naive();
    if character_id.is_empty()
        || state.get_character_id().await != character_id
        || day != today.to_string()
    {
        return Ok(());
    }
    let owner = state.owners.character(&character_id);
    let mut behavior = owner.lock().await;
    behavior.anniversary_context = None;
    if state.is_memory_enabled() {
        let safe = titles
            .into_iter()
            .filter(|title| {
                !title.trim().is_empty()
                    && title.chars().count() <= 120
                    && !crate::moderation::is_blocked(title)
            })
            .take(4)
            .collect();
        behavior.anniversary_context = Some((today, safe));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{DeleteMemoryRequest, UpdateMemoryRequest, UpdateMemoryTierRequest};

    #[cfg(feature = "steam")]
    #[test]
    fn memory_write_preserves_policy_errors_and_database_errors() {
        use crate::error::KokoroError;
        let blocked = crate::moderation::check_text("KOKORO_MODERATION_TEST_BLOCK").unwrap_err();
        assert_eq!(super::memory_write_error(blocked.clone().into()), blocked);
        assert_eq!(
            super::memory_write_error(anyhow::anyhow!("query failed")),
            KokoroError::Database("query failed".into())
        );
    }

    #[test]
    fn memory_update_distinguishes_explicit_weight_and_content_only() {
        for json in [
            r#"{"character_id":"demo","id":1,"content":"updated"}"#,
            r#"{"character_id":"demo","id":1,"content":"updated","importance":null}"#,
        ] {
            let update: UpdateMemoryRequest = serde_json::from_str(json).unwrap();
            assert_eq!(update.importance, None);
        }
        let update: UpdateMemoryRequest = serde_json::from_str(
            r#"{"character_id":"demo","id":1,"content":"updated","importance":0.8}"#,
        )
        .unwrap();
        assert_eq!(update.importance, Some(0.8));
    }

    #[test]
    fn memory_mutation_requests_require_character_id() {
        let update: Result<UpdateMemoryRequest, _> =
            serde_json::from_str(r#"{"id":1,"content":"updated","importance":0.8}"#);
        let delete: Result<DeleteMemoryRequest, _> = serde_json::from_str(r#"{"id":1}"#);
        let tier: Result<UpdateMemoryTierRequest, _> =
            serde_json::from_str(r#"{"id":1,"tier":"core"}"#);

        assert!(update.is_err(), "update must include character_id");
        assert!(delete.is_err(), "delete must include character_id");
        assert!(tier.is_err(), "tier update must include character_id");
    }
}
