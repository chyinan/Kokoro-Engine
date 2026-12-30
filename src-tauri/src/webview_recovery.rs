#[path = "webview_recovery_policy.rs"]
mod policy;

use crate::lifecycle::{AppLifecycle, Phase};
use policy::{ProcessFailure, RecoveryAction, RecoveryPolicy};
use std::cell::RefCell;
use std::time::Instant;
use tauri::{AppHandle, Manager, WebviewWindow};
use webview2_com::{
    Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
    },
    ProcessFailedEventHandler,
};

pub fn watch(main: WebviewWindow) {
    let app = main.app_handle().clone();
    if let Err(error) = main.with_webview(move |view| {
        let policy = RefCell::new(RecoveryPolicy::default());
        let handler = ProcessFailedEventHandler::create(Box::new(move |sender, args| {
            let Some(args) = args else { return Ok(()) };
            let mut kind = Default::default();
            // WebView2 supplies the event arguments on its UI thread.
            unsafe { args.ProcessFailedKind(&mut kind)? };
            tracing::warn!(target: "webview", kind = kind.0, "Main WebView2 process failure");
            if app
                .try_state::<AppLifecycle>()
                .is_some_and(|lifecycle| lifecycle.phase() != Phase::Running)
            {
                return Ok(());
            }
            let failure = match kind {
                COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED => ProcessFailure::Gpu,
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => ProcessFailure::Renderer,
                COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => ProcessFailure::Browser,
                _ => return Ok(()),
            };
            // Drop the policy borrow before invoking COM or dispatching UI.
            let action = policy.borrow_mut().on_failure(failure, Instant::now());
            match action {
                RecoveryAction::RefreshGraphics => {
                    if let Some(window) = app.get_webview_window("main") {
                        if let Err(error) =
                            window.eval("window.dispatchEvent(new Event('kokoro:gpu-reset'))")
                        {
                            tracing::error!(target: "webview", %error, "Could not refresh the graphics");
                        }
                    }
                }
                RecoveryAction::Reload => {
                    // The Tauri reload() result only reports message dispatch.
                    // Ask WebView2 directly and inspect its actual HRESULT.
                    let result = sender.as_ref().map(|core| unsafe { core.Reload() });
                    if !matches!(result, Some(Ok(()))) {
                        tracing::error!(target: "webview", ?result, "Native renderer reload failed");
                        let action = policy.borrow_mut().reload_failed();
                        if action == RecoveryAction::ReportAndExit {
                            report_unrecoverable_window(&app);
                        }
                    }
                }
                RecoveryAction::ReportAndExit => report_unrecoverable_window(&app),
                RecoveryAction::Ignore => {}
            }
            Ok(())
        }));
        // The registration belongs to the main WebView, including across page reloads.
        let mut token = 0;
        let result = unsafe {
            view.controller()
                .CoreWebView2()
                .and_then(|core| core.add_ProcessFailed(&handler, &mut token))
        };
        if let Err(error) = result {
            tracing::warn!(target: "webview", %error, "Could not monitor process failures");
        }
    }) {
        tracing::warn!(target: "webview", %error, "Could not access main WebView2");
    }
}

// A browser-process exit invalidates the controller; reloading it cannot
// recover. Recreating all Tauri windows without a new application lifecycle
// is not supported here. Give the player a native path out instead, and let
// the ordinary bounded shutdown release services and the profile lock.
fn report_unrecoverable_window(app: &AppHandle) {
    let exit = app.clone();
    if let Err(error) = std::thread::Builder::new()
        .name("webview-restart-notice".into())
        .spawn(move || {
            rfd::MessageDialog::new()
                .set_title("Kokoro Engine")
                .set_level(rfd::MessageLevel::Error)
                .set_description(
                    "无法恢复程序窗口。请关闭此提示退出，再重新启动 Kokoro。\n\n\
                    The application window could not be recovered. Close this message to exit, then launch Kokoro again.",
                )
                .show();
            exit.exit(1);
        })
    {
        tracing::error!(target: "webview", %error, "Could not display the restart notice");
        app.exit(1);
    }
}
