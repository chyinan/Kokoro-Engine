// pattern: Imperative Shell

use crate::ai::context::AIOrchestrator;
use crate::ai::initiative::InitiativeDecision;
use crate::chat::application::ChatService;
use crate::ipc::{events::ProactiveTrigger, wire::emit};
use crate::lifecycle::TaskScope;
use chrono::Timelike;
use serde::Serialize;
use tauri::{AppHandle, Manager};

/// Configuration for the heartbeat system.
pub struct HeartbeatConfig {
    /// Seconds of idle before triggering a proactive message.
    pub idle_threshold_secs: u64,
    /// Minimum seconds between proactive messages (cooldown).
    pub cooldown_secs: u64,
}

impl Default for HeartbeatConfig {
    fn default() -> Self {
        Self {
            idle_threshold_secs: 300, // 5 minutes
            cooldown_secs: 600,       // 10 minutes between proactive messages
        }
    }
}

/// Event emitted when the character performs an idle animation.
#[derive(Debug, Clone, Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "idle-behavior")]
pub(crate) struct IdleBehaviorEvent {
    pub behavior: crate::ai::idle_behaviors::IdleBehavior,
    pub character_id: String,
    pub conversation_id: Option<String>,
}

/// Get a time-of-day greeting context string.
fn time_of_day_context() -> &'static str {
    let hour = chrono::Local::now().hour();
    match hour {
        5..=8 => "It is early morning. The user may have just woken up.",
        9..=11 => "It is mid-morning.",
        12..=13 => "It is noon / lunchtime.",
        14..=17 => "It is afternoon.",
        18..=20 => "It is evening.",
        21..=23 => "It is night.",
        _ => "It is late night / early hours. The user should probably rest.",
    }
}

/// Main heartbeat loop. Spawned once at app startup.
pub(crate) async fn heartbeat_loop(app_handle: AppHandle, chat: ChatService, scope: TaskScope) {
    let config = HeartbeatConfig::default();
    let stop = scope.token();

    loop {
        tokio::select! {
            biased;
            _ = stop.cancelled() => return,
            _ = tokio::time::sleep(tokio::time::Duration::from_secs(10)) => {}
        }

        // Get orchestrator state
        let orchestrator = match app_handle.try_state::<AIOrchestrator>() {
            Some(state) => state,
            None => continue,
        };

        let Ok(character_scope) = orchestrator.desktop_admission_scope().await else {
            continue;
        };
        let character = character_scope.0.clone();
        let behavior = orchestrator.owners.character(&character);

        // Gather metrics
        let idle_secs = behavior.lock().await.last_activity.elapsed().as_secs();

        // ── Autonomous Systems Updates ──

        // 1. Curiosity Decay
        {
            behavior.lock().await.curiosity.decay();
        }

        // 2. Idle Behaviors (Animations)
        {
            let mut state = behavior.lock().await;
            let idle_sys = &mut state.idle_behaviors;
            if let Some(behavior) = idle_sys.decide(idle_secs) {
                let _ = emit(
                    &app_handle,
                    IdleBehaviorEvent {
                        behavior,
                        character_id: character.clone(),
                        conversation_id: character_scope.1.clone(),
                    },
                );
            }
        }

        // 3. Auto Backup Check (interval configured by user)
        crate::commands::auto_backup::check_and_run(&app_handle).await;

        // 4. Memory Decay Pruning (once per hour)
        if orchestrator.is_memory_enabled()
            && behavior.lock().await.last_prune.elapsed().as_secs() >= 3600
        {
            let memory_mgr = orchestrator.memory_manager.clone();
            let char_id = character.clone();
            if scope
                .spawn_durable("memory-prune", async move {
                    if let Err(error) = memory_mgr.prune_decayed_memories(&char_id, 0.05).await {
                        tracing::warn!(target: "memory", %error, "memory pruning failed");
                    }
                })
                .is_ok()
            {
                behavior.lock().await.last_prune = std::time::Instant::now();
            }
        }

        // 5. Dream Memory v2 daily consolidation (once per local day after configured hour)
        if orchestrator.is_memory_enabled() {
            let memory_config = crate::config::load_memory_upgrade_config(
                &crate::ai::memory::memory_upgrade_config_path(),
            );
            let now = chrono::Local::now();
            let today = now.date_naive();
            let char_id = character.clone();
            if memory_config.dreaming_enabled
                && now.hour() >= u32::from(memory_config.dream_daily_hour)
                && behavior.lock().await.last_dream_day != Some(today)
                && idle_secs >= 60
            {
                let memory_mgr = orchestrator.memory_manager.clone();
                let day_start_ts = now.timestamp() - i64::from(now.num_seconds_from_midnight());
                match memory_mgr
                    .has_dream_job_since(&char_id, "daily_idle", day_start_ts)
                    .await
                {
                    Ok(true) => {
                        behavior.lock().await.last_dream_day = Some(today);
                        continue;
                    }
                    Ok(false) => {}
                    Err(error) => {
                        tracing::warn!(
                            target: "memory",
                            "[Memory] Failed to check daily dream job guard: {}",
                            error
                        );
                    }
                }
                let target_language = {
                    let Ok(_activation) = orchestrator.enter_chat_turn() else {
                        continue;
                    };
                    let Ok(prompt) = orchestrator.prompt_snapshot(&char_id).await else {
                        continue;
                    };
                    prompt.response_language
                };
                let memory_scope =
                    orchestrator.role_memory_write_scope(&char_id, &format!("daily-dream:{today}"));
                let provider = app_handle
                    .try_state::<crate::llm::service::LlmService>()
                    .map(|state| state.inner().clone());
                if scope.spawn_durable("memory-dream", async move {
                    let database_guard =
                        crate::ai::context::acquire_database_operation_read_guard().await;
                    if !database_guard.is_current() {
                        return;
                    }
                    let provider = if let Some(llm_state) = provider {
                        Some(llm_state.system_provider().await)
                    } else {
                        None
                    };
                    if let Err(error) = memory_mgr
                        .run_dream_scoped(
                            &char_id,
                            "daily_idle",
                            provider,
                            Some(target_language),
                            Some(&memory_scope),
                        )
                        .await
                    {
                        tracing::warn!(target: "memory", "[Memory] Daily dream job failed: {}", error);
                    }
                }).is_ok() {
                    behavior.lock().await.last_dream_day = Some(today);
                }
            }
        }

        // Housekeeping can yield for a long time. Recheck the owner and activity
        // before consuming a scheduled opportunity.
        if idle_secs >= config.idle_threshold_secs
            && orchestrator.desktop_admission_scope().await.ok().as_ref() != Some(&character_scope)
        {
            continue;
        }
        let mut state = behavior.lock().await;
        let idle_secs = state.last_activity.elapsed().as_secs();
        if idle_secs < config.idle_threshold_secs || !orchestrator.is_proactive_enabled() {
            state.initiative.cancel_wait();
            continue;
        }
        if orchestrator.is_chat_busy()
            || state.last_proactive.elapsed().as_secs() < config.cooldown_secs
        {
            continue;
        }

        // Only read the history when arming a new wait. Never hold the
        // per-character lock across SQLite I/O.
        let count = if state.initiative.needs_familiarity() {
            let activity = state.last_activity;
            drop(state);
            let count = orchestrator.character_message_count(&character).await;
            state = behavior.lock().await;
            if state.last_activity != activity
                || orchestrator.is_chat_busy()
                || !orchestrator.is_proactive_enabled()
                || orchestrator.current_conversation_generation() != character_scope.2
            {
                continue;
            }
            count
        } else {
            0 // No new interval to choose.
        };
        let crate::chat::ownership::CharacterBehavior {
            initiative,
            curiosity,
            ..
        } = &mut *state;
        let (trigger, opener) = match initiative.decide(curiosity, count, idle_secs) {
            InitiativeDecision::AskQuestion { topic } => {
                ("curiosity", format!("Gently ask about: {topic}"))
            }
            InitiativeDecision::ShareThought { topic } => ("initiative", topic),
            _ => continue,
        };
        let instruction = format!(
            "{IDLE_PROMPT} {} If an optional follow-up is supplied, consider it first. Otherwise: {opener} Use the current conversation and relevant memories only. \
             Respect requests for space. If the topic is closed, you would repeat yourself, or nothing fits, \
             reply with exactly PASS. Otherwise send one brief message. Never mention idle time, demand a reply, \
             imply you were watching the user, or use tools.",
            time_of_day_context()
        );
        if crate::moderation::is_blocked(&instruction) {
            continue;
        }
        let Some(request_id) =
            chat.submit_proactive_bound(instruction.clone(), character_scope.clone())
        else {
            continue;
        };
        state.initiative.submitted();
        state.last_proactive = std::time::Instant::now();
        state.last_activity = state.last_proactive;
        drop(state);
        let _ = emit(
            &app_handle,
            ProactiveTrigger {
                trigger: trigger.into(),
                character_id: character_scope.0,
                conversation_id: character_scope.1,
                client_request_id: request_id,
                idle_seconds: Some(idle_secs),
                instruction,
            },
        );
    }
}

pub(crate) const IDLE_PROMPT: &str = "Optional in-character check-in.";
