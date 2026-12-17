use crate::ai::context::AIOrchestrator;
use crate::ai::memory::MemoryManager;
use crate::error::KokoroError;
use crate::ipc::wire::Response;
use tauri::State;

#[derive(serde::Serialize, specta::Type)]
pub struct DbTestResult {
    pub success: bool,
    pub message: String,
    pub record_count: usize,
}

#[tauri::command]
#[specta::specta]
pub async fn init_db(_state: State<'_, AIOrchestrator>) -> Result<String, KokoroError> {
    // Migration logic could go here, but context::new does basic setup
    // For now, we can clear or re-initialize if needed
    Ok("Database is managed by AI Orchestrator.".to_string())
}

#[tauri::command]
#[specta::specta]
pub async fn test_vector_store(
    state: State<'_, AIOrchestrator>,
) -> Result<Response<DbTestResult>, KokoroError> {
    let _operation = crate::ipc::admit_in(&state.lifecycle, "database", "test_vector_store")?;
    run_vector_store_diagnostic()
        .await
        .map(Response)
        .map_err(|e| KokoroError::Database(e.to_string()))
}

async fn run_vector_store_diagnostic() -> anyhow::Result<DbTestResult> {
    // Use the production schema and memory pipeline with a disposable owner.
    let db = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await?;
    crate::ai::database_migrations::run(&db).await?;
    sqlx::query("INSERT INTO characters (id, name) VALUES ('diagnostic', 'Kokoro')")
        .execute(&db)
        .await?;
    let memory = MemoryManager::new(db);
    let sample = "Test memory: Kokoro loves apples.";
    memory.add_memory(sample, "diagnostic").await?;
    let results = memory
        .search_memories("What does Kokoro love?", 1, "diagnostic")
        .await?;

    let success = results.first().is_some_and(|row| row.content == sample);
    let message = if success {
        format!("Found: {sample}")
    } else {
        "No results found".to_string()
    };

    Ok(DbTestResult {
        success,
        message,
        record_count: results.len(),
    })
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn vector_store_diagnostic_runs_without_user_data() {
        let result = super::run_vector_store_diagnostic().await.unwrap();
        assert!(result.success, "{}", result.message);
        assert_eq!(result.record_count, 1);
    }
}
