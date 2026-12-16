//! Desktop service composition. Register dependencies before scheduling background jobs.
use crate::desktop_chat::{self, TauriChatDesktop};
use crate::desktop_heartbeat;
use crate::hooks::{AuditLogHookHandler, HookRuntime};
use crate::lifecycle::{AppLifecycle, TaskScope, TaskStage};
use crate::mods::ModManager;
use crate::utils::paths;
use crate::vision::config::VisionConfig;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::Manager;

pub(super) fn report_profile_lock_error(error: &std::io::Error) {
    tracing::error!(target: "startup", %error, "failed to lock user data directory");
    #[cfg(desktop)]
    {
        // The webview and its language preference are unavailable before startup.
        let key = if error.kind() == std::io::ErrorKind::WouldBlock {
            "profile_in_use"
        } else {
            "profile_unavailable"
        };
        let messages = [
            include_str!(concat!(env!("OUT_DIR"), "/native-zh.json")),
            include_str!(concat!(env!("OUT_DIR"), "/native-en.json")),
        ]
        .map(|source| {
            let catalog: serde_json::Value = serde_json::from_str(source).expect("native messages");
            catalog["startup"][key].as_str().unwrap().to_owned()
        });
        rfd::MessageDialog::new()
            .set_title("Kokoro Engine")
            .set_description(messages.join("\n\n"))
            .set_level(rfd::MessageLevel::Error)
            .show();
    }
}

pub(super) fn initialize(app: &tauri::App, desktop: TauriChatDesktop) {
    let startup_begin = Instant::now();
    tracing::info!(target: "startup", "setup begin");
    app.manage(crate::commands::pet::PetShortcutState::default());
    let lifecycle = app.state::<AppLifecycle>();
    let startup = lifecycle.scope(TaskStage::Work, "startup");
    let app_data = paths::app_data_dir();
    let vision_config = crate::vision::config::load_config(&app_data.join("vision_config.json"));

    log_stage(startup_begin, "ai.init.start");
    let ai = tauri::async_runtime::block_on(crate::ai::restore::initialize(
        &app_data,
        &vision_config,
        &app.state::<crate::characters::activation::ActivationCoordinator>(),
        lifecycle.inner().clone(),
    ));
    match ai {
        Ok(orchestrator) => {
            app.manage(orchestrator);
            log_stage(startup_begin, "ai.init.ok");
        }
        Err(error) => {
            // Desktop services can still start in the absence of a chat database.
            tracing::error!(target: "startup", stage = "ai.init.err", %error, "AI unavailable");
        }
    }
    log_stage(startup_begin, "ai.init.done");
    install_characters(app, &app_data);
    register_providers(app, &app_data, &lifecycle, startup_begin);
    register_tools(app, &app_data, &lifecycle, &startup, startup_begin);
    start_vision_server(app, &app_data, &lifecycle, startup_begin);
    register_mods(app, &lifecycle, startup_begin);
    register_vision_watcher(app, vision_config, &lifecycle, &startup, startup_begin);
    register_audio(app, &lifecycle);
    start_chat_services(app, &app_data, desktop, &lifecycle, &startup);
    register_pet(app, &startup);

    tracing::info!(target: "startup", "setup done elapsed_ms={}", startup_begin.elapsed().as_millis());
}

fn log_stage(startup_begin: Instant, stage: &str) {
    tracing::info!(target: "startup", "stage={} elapsed_ms={}", stage, startup_begin.elapsed().as_millis());
}

fn spawn_startup<F>(scope: &TaskScope, name: &str, delay: Duration, start: F)
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let cancel = scope.token();
    if let Err(error) = scope.spawn_durable(name, async move {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return,
            _ = tokio::time::sleep(delay) => {}
        }
        start.await;
    }) {
        tracing::debug!(target: "startup", task = name, %error, "skipped startup job");
    }
}

pub(super) async fn auto_start_pet_on_launch<F, Fut>(
    pet_enabled: bool,
    delay: std::time::Duration,
    show_pet: F,
) where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<(), crate::error::KokoroError>>,
{
    if !pet_enabled {
        return;
    }

    if !delay.is_zero() {
        tokio::time::sleep(delay).await;
    }

    if let Err(e) = show_pet().await {
        tracing::error!(target: "pet", "auto-start failed: {}", e);
    }
}

fn install_characters(app: &tauri::App, app_data: &Path) {
    let character_catalog = crate::characters::catalog::CharacterCatalog::new(
        app_data.join("characters"),
        semver::Version::parse(env!("CARGO_PKG_VERSION"))
            .expect("Cargo package version must be semantic"),
    );
    let bundled_characters = app
        .path()
        .resource_dir()
        .ok()
        .map(|root| root.join("characters"))
        .filter(|path| path.is_dir())
        .or_else(|| {
            [
                std::path::PathBuf::from("characters"),
                std::path::PathBuf::from("../characters"),
            ]
            .into_iter()
            .find(|path| path.is_dir())
        });
    if let Some(bundled_characters) = bundled_characters {
        match character_catalog.install_bundled(&bundled_characters) {
            Ok(installed) if !installed.is_empty() => tracing::info!(
                target: "characters",
                "installed or refreshed {} bundled character package(s)",
                installed.len()
            ),
            Ok(_) => {}
            Err(error) => tracing::error!(
                target: "characters",
                "failed to initialize bundled character catalog: {}",
                error
            ),
        }
    }
    app.manage(character_catalog);
}

fn register_providers(
    app: &tauri::App,
    app_data: &Path,
    app_lifecycle: &AppLifecycle,
    startup_begin: Instant,
) {
    // TTS
    let tts_config_path = app_data.join("tts_config.json");
    let tts_config = crate::tts::load_config(&tts_config_path);

    log_stage(startup_begin, "tts.init.start");
    let tts_service = tauri::async_runtime::block_on(async {
        crate::tts::TtsService::init_from_config_with_scope(
            &tts_config,
            app_lifecycle.scope(TaskStage::Service, "tts-process"),
        )
        .await
    });
    app.manage(tts_service);
    log_stage(startup_begin, "tts.init.done");

    // ImageGen
    let imagegen_config_path = app_data.join("imagegen_config.json");
    let imagegen_config = crate::imagegen::config::load_config(&imagegen_config_path);

    log_stage(startup_begin, "imagegen.init.start");
    let imagegen_service = tauri::async_runtime::block_on(async {
        crate::imagegen::ImageGenService::init_from_config(&imagegen_config).await
    });
    app.manage(imagegen_service);
    log_stage(startup_begin, "imagegen.init.done");

    // WindowSizeState
    app.manage(crate::imagegen::WindowSizeState::new());

    // LLM
    let llm_config_path = app_data.join("llm_config.json");
    let llm_config = crate::llm::llm_config::load_config(&llm_config_path);
    log_stage(startup_begin, "llm.init.start");
    let llm_service = crate::llm::service::LlmService::from_config_with_lifecycle(
        llm_config,
        llm_config_path,
        app_lifecycle.clone(),
    );
    app.manage(llm_service);
    log_stage(startup_begin, "llm.init.done");

    // STT
    let stt_config_path = app_data.join("stt_config.json");
    let stt_config = crate::stt::load_config(&stt_config_path);
    log_stage(startup_begin, "stt.init.start");
    let stt_service = tauri::async_runtime::block_on(async {
        crate::stt::SttService::init_from_config_with_scope(
            &stt_config,
            app_lifecycle.scope(TaskStage::Work, "stt"),
        )
        .await
    });
    app.manage(stt_service);
    log_stage(startup_begin, "stt.init.done");
}

fn register_tools(
    app: &tauri::App,
    app_data: &Path,
    app_lifecycle: &AppLifecycle,
    startup_scope: &TaskScope,
    startup_begin: Instant,
) {
    let hook_runtime = HookRuntime::new();
    hook_runtime.register(Arc::new(AuditLogHookHandler));
    app.manage(hook_runtime);
    app.manage(Arc::new(
        crate::chat::application::PendingToolApprovalState::new(),
    ));
    app.manage(Arc::new(
        crate::chat::application::TurnCancellationState::new(),
    ));

    // Action Registry
    let mut action_registry = crate::actions::ActionRegistry::new();
    crate::actions::builtin::register_builtins(&mut action_registry);

    let tool_settings_path = app_data.join("tool_settings.json");
    let mut tool_settings = crate::actions::tool_settings::load_config(&tool_settings_path);
    if action_registry.migrate_tool_settings(&mut tool_settings) {
        if let Err(e) =
            crate::actions::tool_settings::save_config(&tool_settings_path, &tool_settings)
        {
            tracing::error!(target: "tools", "Failed to persist migrated tool settings: {}", e);
        }
    }

    app.manage(std::sync::Arc::new(tokio::sync::RwLock::new(
        action_registry,
    )));
    app.manage(Arc::new(tokio::sync::RwLock::new(tool_settings)));

    // MCP Manager
    let mcp_config_path = app_data.join("mcp_servers.json");
    log_stage(startup_begin, "mcp.init.start");
    let mut mcp_manager = crate::mcp::McpManager::new_with_scope(
        mcp_config_path.to_str().unwrap_or("mcp_servers.json"),
        app_lifecycle.scope(TaskStage::Service, "mcp"),
    );
    mcp_manager.load_configs();
    let mcp_manager = Arc::new(tokio::sync::Mutex::new(mcp_manager));
    app.manage(mcp_manager.clone());
    log_stage(startup_begin, "mcp.init.done");

    // Each supported server connects independently outside application state locks.
    let mcp_app = app.handle().clone();
    spawn_startup(
        startup_scope,
        "mcp-connect",
        Duration::from_secs(3),
        async move {
            if let Some(registry) =
                mcp_app.try_state::<Arc<tokio::sync::RwLock<crate::actions::ActionRegistry>>>()
            {
                crate::mcp::bridge::start_enabled(&mcp_manager, registry.inner()).await;
            }
        },
    );
}

fn start_vision_server(
    app: &tauri::App,
    app_data: &Path,
    app_lifecycle: &AppLifecycle,
    startup_begin: Instant,
) {
    log_stage(startup_begin, "vision.server.start");
    let mut vision_server = crate::vision::server::VisionServer::new(app_data);
    let vision_http = app_lifecycle.scope(TaskStage::Service, "vision-http");
    tauri::async_runtime::block_on(async {
        if let Err(error) = vision_server.start(&vision_http) {
            tracing::error!(target: "vision", %error, "vision file server did not start");
        }
    });
    app.manage(Arc::new(tokio::sync::Mutex::new(vision_server)));
    log_stage(startup_begin, "vision.server.done");
}

fn register_mods(app: &tauri::App, app_lifecycle: &AppLifecycle, startup_begin: Instant) {
    let mods_path = paths::mods_dir();
    if let Err(error) = std::fs::create_dir_all(&mods_path) {
        tracing::warn!(target: "mods", %error, "Failed to initialize mod directory");
    }
    #[cfg(all(not(debug_assertions), not(feature = "steam")))]
    if let Ok(resource_dir) = app.path().resource_dir() {
        install_bundled_mods(&resource_dir.join("mods"), &mods_path);
    }

    log_stage(startup_begin, "mods.init.start");
    let mut mod_manager = ModManager::new(mods_path);
    app.manage(mod_manager.init(app.handle().clone(), app_lifecycle));
    app.manage(tokio::sync::Mutex::new(mod_manager));
    log_stage(startup_begin, "mods.init.done");
}

fn register_vision_watcher(
    app: &tauri::App,
    vision_config: VisionConfig,
    app_lifecycle: &AppLifecycle,
    startup_scope: &TaskScope,
    startup_begin: Instant,
) {
    let llm_svc_for_vision = app
        .state::<crate::llm::service::LlmService>()
        .inner()
        .clone();
    log_stage(startup_begin, "vision.watcher.init.start");
    let auto_capture = vision_config.auto_capture_enabled();
    let vision_watcher = crate::vision::watcher::VisionWatcher::new_with_scope(
        vision_config,
        app_lifecycle.scope(TaskStage::Work, "vision"),
    )
    .with_llm_service(llm_svc_for_vision);
    app.manage(vision_watcher.clone());
    log_stage(startup_begin, "vision.watcher.init.done");

    // Auto-start vision watcher if previously enabled
    if auto_capture {
        let watcher_handle = app.handle().clone();
        spawn_startup(
            startup_scope,
            "vision-watcher",
            Duration::from_secs(2),
            async move {
                if let Err(error) = vision_watcher.start_if_enabled(watcher_handle).await {
                    tracing::warn!(target: "vision", %error, "vision watcher did not start");
                }
            },
        );
    }
}

fn register_audio(app: &tauri::App, app_lifecycle: &AppLifecycle) {
    app.manage(crate::stt::stream::AudioBuffer::new());
    app.manage(crate::stt::NativeMicState::new(
        app_lifecycle.scope(TaskStage::Work, "native-mic-work"),
        app_lifecycle.scope(TaskStage::Service, "native-mic"),
    ));
    app.manage(crate::stt::NativeWakeWordState::new(
        app_lifecycle.scope(TaskStage::Work, "wake-word-work"),
        app_lifecycle.scope(TaskStage::Service, "wake-word"),
    ));
}

fn start_chat_services(
    app: &tauri::App,
    app_data: &Path,
    desktop: TauriChatDesktop,
    app_lifecycle: &AppLifecycle,
    startup_scope: &TaskScope,
) {
    let bot_services = desktop_chat::install_services(app.handle(), app_data, desktop);

    if let Some(chat) = app.try_state::<crate::chat::application::ChatService>() {
        let heartbeat_handle = app.handle().clone();
        let chat = chat.inner().clone();
        let heartbeat = app_lifecycle.scope(TaskStage::Work, "heartbeat");
        if let Err(error) = heartbeat.spawn_durable(
            "loop",
            desktop_heartbeat::heartbeat_loop(heartbeat_handle, chat, heartbeat.clone()),
        ) {
            tracing::warn!(target: "startup", %error, "heartbeat did not start");
        }
    }

    let bot_config = crate::bot::load_bot_config();
    let telegram_enabled = bot_config.telegram.enabled;
    let bot_runtime_service = crate::bot::BotRuntimeService::new(
        bot_config,
        app_lifecycle.scope(TaskStage::Work, "bot-requests"),
        app_lifecycle.scope(TaskStage::Service, "bot"),
    );
    app.manage(bot_runtime_service.clone());
    let telegram_service = crate::telegram::TelegramService::new(
        &bot_runtime_service,
        app_lifecycle.scope(TaskStage::Work, "telegram-updates"),
        app_lifecycle.scope(TaskStage::Service, "telegram"),
    );
    app.manage(telegram_service.clone());

    if telegram_enabled {
        let telegram_services = bot_services.clone();
        spawn_startup(
            startup_scope,
            "telegram",
            Duration::from_secs(3),
            async move {
                if let Err(error) = telegram_service.start(telegram_services).await {
                    tracing::error!(target: "telegram", "[Telegram] Auto-start failed: {error}");
                }
            },
        );
    }
    spawn_startup(startup_scope, "bot", Duration::from_secs(3), async move {
        bot_runtime_service.start_enabled(bot_services).await;
    });
}

fn register_pet(app: &tauri::App, startup_scope: &TaskScope) {
    let pet_cfg = crate::commands::pet::load_pet_config();
    let pet_enabled = pet_cfg.enabled;

    if let Err(error) = crate::commands::pet::register_pet_shortcut(app.handle(), &pet_cfg.shortcut)
    {
        tracing::error!(target: "pet", "failed to register pet shortcut: {}", error);
    }

    if pet_enabled {
        let pet_app = app.handle().clone();
        spawn_startup(
            startup_scope,
            "pet",
            Duration::from_millis(500),
            async move {
                auto_start_pet_on_launch(true, Duration::ZERO, move || async move {
                    crate::commands::pet::show_pet_window(pet_app).await
                })
                .await;
            },
        );
    }
}

#[cfg(all(not(debug_assertions), not(feature = "steam")))]
fn install_bundled_mods(source: &Path, destination: &Path) {
    let Ok(entries) = std::fs::read_dir(source) else {
        return;
    };
    for entry in entries.flatten() {
        let target = destination.join(entry.file_name());
        if target.exists() || !entry.path().is_dir() {
            continue;
        }
        if let Err(error) = copy_dir_all(entry.path(), &target) {
            tracing::error!(target: "mods", %error, "Failed to copy bundled mod {:?}", entry.file_name());
        }
    }
}

/// Recursively copy a directory tree from `src` to `dst`.
#[cfg(all(not(debug_assertions), not(feature = "steam")))]
fn copy_dir_all(
    src: impl AsRef<std::path::Path>,
    dst: impl AsRef<std::path::Path>,
) -> std::io::Result<()> {
    std::fs::create_dir_all(&dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        if ty.is_dir() {
            copy_dir_all(entry.path(), dst.as_ref().join(entry.file_name()))?;
        } else {
            std::fs::copy(entry.path(), dst.as_ref().join(entry.file_name()))?;
        }
    }
    Ok(())
}
