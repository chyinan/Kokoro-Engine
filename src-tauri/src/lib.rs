// pattern: Mixed (unavoidable)
// Reason: 应用入口文件需要同时声明模块、注册 Tauri 命令、初始化服务与恢复磁盘状态，天然属于编排层。
pub mod actions;
pub mod ai;
mod app_shutdown;
mod app_startup;
#[cfg(windows)]
mod webview_recovery;
pub(crate) mod bot;
pub mod characters;
pub mod chat;
pub mod commands;
pub mod config;
mod desktop_chat;
mod desktop_heartbeat;
mod distribution;
pub mod error;
pub mod hooks;
pub mod imagegen;
pub mod ipc;
#[cfg(desktop)]
mod license_acceptance;
mod lifecycle;
pub mod live2d;
pub mod llm;
pub mod mcp;
mod moderation;
pub mod mods;
pub mod qqbot;
pub mod registry;
pub mod stt;
pub mod telegram;
pub mod tts;
pub mod utils;
pub mod vision;
mod vrm;

use crate::lifecycle::AppLifecycle;
use crate::utils::logging::init_logging;
use std::path::Path;
use std::sync::Arc;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    init_logging();
    let _profile_lock = match crate::utils::paths::lock_app_data_dir() {
        Ok(lock) => lock,
        Err(error) => {
            app_startup::report_profile_lock_error(&error);
            return;
        }
    };

    #[cfg(desktop)]
    if !license_acceptance::allow_startup() {
        return;
    }

    // Pin the ONNX Runtime dylib to the copy we ship, so the ort crate
    // never accidentally loads an incompatible system-wide library
    // (e.g. an older onnxruntime.dll in C:\Windows\System32 on Windows).
    if std::env::var("ORT_DYLIB_PATH").is_err() {
        #[cfg(target_os = "windows")]
        const ORT_LIB_NAME: &str = "onnxruntime.dll";
        #[cfg(target_os = "macos")]
        const ORT_LIB_NAME: &str = "libonnxruntime.dylib";
        #[cfg(target_os = "linux")]
        const ORT_LIB_NAME: &str = "libonnxruntime.so";

        let executable_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf));
        let working_dir = std::env::current_dir().ok();
        // Tauri's macOS bundler installs and signs dylibs in Contents/Frameworks.
        // Prefer that library for installed .apps, retaining development fallbacks.
        #[cfg(target_os = "macos")]
        let search_roots = [
            executable_dir
                .as_deref()
                .filter(|dir| dir.ends_with("Contents/MacOS"))
                .and_then(Path::parent)
                .map(|contents| contents.join("Frameworks")),
            working_dir,
            executable_dir,
        ];
        #[cfg(not(target_os = "macos"))]
        let search_roots = [working_dir, executable_dir];
        for root in search_roots.into_iter().flatten() {
            let candidate = root.join(ORT_LIB_NAME);
            if is_usable_dylib(&candidate) {
                tracing::info!(target: "tools", "Using bundled ONNX Runtime: {}", candidate.display());
                std::env::set_var("ORT_DYLIB_PATH", &candidate);
                break;
            }
        }
    }

    let ipc = ipc::builder();
    let desktop_owner = Arc::new(std::sync::Mutex::new(None));
    let setup_desktop_owner = desktop_owner.clone();
    let lifecycle = AppLifecycle::with_runtime(tauri::async_runtime::handle().inner().clone());
    let exit_completion = app_shutdown::ExitCompletion::default();
    // Keep the unpainted WebView off screen. Only reveal main on its first
    // navigation; reloads and auxiliary windows keep their own visibility.
    let main_shown = std::sync::atomic::AtomicBool::new(false);
    let application = tauri::Builder::default()
        .on_page_load(move |webview, load| {
            if webview.label() == "main"
                && matches!(load.event(), tauri::webview::PageLoadEvent::Finished)
                && !main_shown.swap(true, std::sync::atomic::Ordering::Relaxed)
            {
                let window = webview.window();
                if let Err(error) = window.show() {
                    tracing::error!(target: "startup", %error, "Failed to show main window");
                } else {
                    let _ = window.set_focus();
                }
            }
        })
        .plugin(distribution::plugin())
        .manage(lifecycle)
        .manage(exit_completion.clone())
        .manage(crate::characters::activation::ActivationCoordinator::default())
        .manage(Arc::new(crate::chat::runtime::ChatRuntimeState::default()))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .register_uri_scheme_protocol("mod", crate::mods::protocol::handle_mod_request)
        .register_uri_scheme_protocol("live2d", commands::live2d_protocol::handle_live2d_request())
        .register_asynchronous_uri_scheme_protocol("vrm", commands::vrm::serve_model)
        .register_uri_scheme_protocol(
            "character-instance-resource",
            commands::live2d_protocol::handle_character_instance_resource_request(),
        )
        .invoke_handler(ipc::invoke_handler(&ipc))
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    window.app_handle().exit(0);
                    return;
                }
            }

            if window.label() != "pet" {
                return;
            }

            let app = window.app_handle();
            match event {
                tauri::WindowEvent::Moved(_)
                | tauri::WindowEvent::Resized(_)
                | tauri::WindowEvent::ScaleFactorChanged { .. } => {
                    if let Err(error) = crate::commands::pet::sync_bubble_window_to_pet(app) {
                        tracing::warn!(target: "pet", "failed to sync bubble after pet window event: {}", error);
                    }
                }
                tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed => {
                    if let Err(error) = crate::commands::pet::hide_bubble_window_if_open(app) {
                        tracing::warn!(target: "pet", "failed to hide bubble after pet window closed: {}", error);
                    }
                }
                _ => {}
            }
        })
        .setup(move |app| {
            ipc.mount_events(app);
            #[cfg(windows)]
            if let Some(main) = app.get_webview_window("main") {
                webview_recovery::watch(main);
            }
            let host = Arc::new(app.handle().clone());
            let desktop = desktop_chat::TauriChatDesktop::new(&host);
            *setup_desktop_owner.lock().unwrap() = Some(host);
            app_startup::initialize(app, desktop);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    let on_event = move |app: &tauri::AppHandle, event| match event {
        tauri::RunEvent::ExitRequested { code, api, .. } => {
            app_shutdown::on_exit_requested(app, code, api);
        }
        tauri::RunEvent::Exit => {
            desktop_owner.lock().unwrap().take();
        }
        _ => {}
    };
    #[cfg(mobile)]
    application.run(on_event);
    #[cfg(not(mobile))]
    {
        // Wry can finish its event loop with code zero even when a
        // RequestExit carried a nonzero code. Retain the lifecycle's code
        // independently of Tauri state until native cleanup returns.
        let runtime_code = application.run_return(on_event);
        std::process::exit(exit_completion.code().unwrap_or(runtime_code));
    }
}

fn is_usable_dylib(path: &Path) -> bool {
    path.is_file()
        && path
            .metadata()
            .map(|metadata| metadata.len() > 0)
            .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::app_startup::auto_start_pet_on_launch;
    use crate::error::KokoroError;
    use crate::utils::logging::format_log_line;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    #[tokio::test]
    async fn auto_start_pet_on_launch_calls_show_when_enabled() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_for_closure = calls.clone();

        auto_start_pet_on_launch(true, Duration::from_millis(0), move || {
            let calls_for_closure = calls_for_closure.clone();
            async move {
                calls_for_closure.fetch_add(1, Ordering::SeqCst);
                Ok::<(), KokoroError>(())
            }
        })
        .await;

        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn auto_start_pet_on_launch_skips_show_when_disabled() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_for_closure = calls.clone();

        auto_start_pet_on_launch(false, Duration::from_millis(0), move || {
            let calls_for_closure = calls_for_closure.clone();
            async move {
                calls_for_closure.fetch_add(1, Ordering::SeqCst);
                Ok::<(), KokoroError>(())
            }
        })
        .await;

        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn startup_log_line_uses_level_target_structure() {
        let line = format_log_line("INFO", "ai", "startup", false);
        assert!(line.starts_with("[INFO][ai] "));
    }
}
