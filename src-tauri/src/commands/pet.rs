use crate::error::KokoroError;
use crate::ipc::{
    events::{BubbleTextUpdate, PetWindowClosed},
    wire::emit,
};
use crate::lifecycle::{AppLifecycle, TaskScope, TaskStage};
use serde::{Deserialize, Serialize};
use tauri::Manager;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

const BUBBLE_WIDTH: i32 = 320;
const BUBBLE_HEIGHT: i32 = 240;
const BUBBLE_GAP: i32 = 8;

#[derive(Default)]
pub struct PetShortcutState {
    registered_shortcut: std::sync::Mutex<Option<String>>,
}

fn pet_scope(app: &tauri::AppHandle) -> TaskScope {
    app.state::<AppLifecycle>().scope(TaskStage::Work, "pet")
}

pub(crate) fn release_pet_shortcut(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<PetShortcutState>();
    let previous = state.registered_shortcut.lock().unwrap().take();
    if let Some(shortcut) = previous {
        let shortcut = parse_pet_shortcut(&shortcut).map_err(|error| error.to_string())?;
        app.global_shortcut()
            .unregister(shortcut)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[derive(Serialize, Deserialize, Clone, Debug, specta::Type)]
pub struct PetConfig {
    pub enabled: bool,
    pub position_x: i32,
    pub position_y: i32,
    pub shortcut: String,
    #[serde(default)]
    pub model_url: Option<String>,
    #[serde(default)]
    pub window_width: u32,
    #[serde(default)]
    pub window_height: u32,
    #[serde(default)]
    pub model_scale: f32,
    #[serde(default = "default_render_fps")]
    pub render_fps: u32,
}

#[derive(Clone, Serialize, specta::Type, tauri_specta::Event)]
#[serde(transparent)]
#[tauri_specta(event_name = "pet-config-updated")]
pub(crate) struct PetConfigUpdated(PetConfig);

fn default_render_fps() -> u32 {
    60
}

impl Default for PetConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            position_x: 100,
            position_y: 100,
            shortcut: "CmdOrCtrl+Shift+Space".to_string(),
            model_url: None,
            window_width: 0,
            window_height: 0,
            model_scale: 0.0,
            render_fps: default_render_fps(),
        }
    }
}

fn pet_window_position(config: &PetConfig) -> tauri::PhysicalPosition<i32> {
    // Zero is a genuine screen coordinate. PetConfig::default handles missing files.
    tauri::PhysicalPosition::new(config.position_x, config.position_y)
}

pub fn load_pet_config() -> PetConfig {
    let path = crate::utils::paths::app_data_dir().join("pet_config.json");
    if let Ok(content) = std::fs::read_to_string(&path) {
        if let Ok(cfg) = serde_json::from_str::<PetConfig>(&content) {
            return cfg;
        }
    }
    PetConfig::default()
}

fn save_pet_config_to_disk(config: &PetConfig) -> Result<(), KokoroError> {
    let dir = crate::utils::paths::app_data_dir();
    std::fs::create_dir_all(&dir).map_err(KokoroError::from)?;
    let path = dir.join("pet_config.json");
    let content = serde_json::to_string_pretty(config).map_err(KokoroError::from)?;
    std::fs::write(&path, content).map_err(KokoroError::from)
}

fn save_pet_config_and_emit(app: &tauri::AppHandle, config: &PetConfig) -> Result<(), KokoroError> {
    save_pet_config_to_disk(config)?;
    emit(app, PetConfigUpdated(config.clone()))
        .map_err(|e| KokoroError::Internal(e.to_string()))?;
    Ok(())
}

fn set_pet_enabled(app: &tauri::AppHandle, enabled: bool) -> Result<(), KokoroError> {
    let mut cfg = load_pet_config();
    cfg.enabled = enabled;
    save_pet_config_and_emit(app, &cfg)
}

fn parse_pet_shortcut(shortcut: &str) -> Result<Shortcut, KokoroError> {
    let shortcut = shortcut.trim();
    if shortcut.is_empty() {
        return Err(KokoroError::Validation(
            "Pet shortcut cannot be empty".to_string(),
        ));
    }

    shortcut
        .parse::<Shortcut>()
        .map_err(|e| KokoroError::Validation(format!("Invalid pet shortcut '{}': {}", shortcut, e)))
}

pub fn register_pet_shortcut(
    app: &tauri::AppHandle,
    shortcut_str: &str,
) -> Result<(), KokoroError> {
    let scope = pet_scope(app);
    let _register = scope
        .lease("register-shortcut")
        .map_err(|error| KokoroError::Internal(error.to_string()))?;
    let shortcut_str = shortcut_str.trim().to_string();
    let shortcut = parse_pet_shortcut(&shortcut_str)?;
    let state = app.try_state::<PetShortcutState>().ok_or_else(|| {
        KokoroError::Internal("Pet shortcut state was not initialized".to_string())
    })?;

    let registered_shortcut = state
        .registered_shortcut
        .lock()
        .map_err(|e| KokoroError::Internal(format!("Pet shortcut state lock failed: {}", e)))?
        .clone();

    if registered_shortcut.as_deref() == Some(shortcut_str.as_str())
        && app.global_shortcut().is_registered(shortcut)
    {
        return Ok(());
    }

    if let Some(old_shortcut_str) = registered_shortcut.as_deref() {
        if old_shortcut_str != shortcut_str {
            match parse_pet_shortcut(old_shortcut_str) {
                Ok(old_shortcut) if app.global_shortcut().is_registered(old_shortcut) => {
                    if let Err(error) = app.global_shortcut().unregister(old_shortcut) {
                        tracing::warn!(
                            target: "pet",
                            "failed to unregister old pet shortcut '{}': {}",
                            old_shortcut_str,
                            error
                        );
                    }
                }
                Ok(_) => {}
                Err(error) => {
                    tracing::warn!(
                        target: "pet",
                        "stored pet shortcut '{}' is invalid: {}",
                        old_shortcut_str,
                        error
                    );
                }
            }
        }
    }

    if app.global_shortcut().is_registered(shortcut) {
        app.global_shortcut()
            .unregister(shortcut)
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
    }

    let shortcut_app = app.clone();
    app.global_shortcut()
        .on_shortcut(shortcut, move |_app, _shortcut, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }

            let app = shortcut_app.clone();
            if let Err(error) = scope.spawn_durable("shortcut-toggle", async move {
                if let Err(error) = toggle_pet_window(app).await {
                    tracing::error!(target: "pet", "global shortcut toggle failed: {}", error);
                }
            }) {
                tracing::debug!(target: "pet", %error, "ignored shortcut during exit");
            }
        })
        .map_err(|e| KokoroError::Internal(e.to_string()))?;

    *state
        .registered_shortcut
        .lock()
        .map_err(|e| KokoroError::Internal(format!("Pet shortcut state lock failed: {}", e)))? =
        Some(shortcut_str.clone());

    tracing::info!(target: "pet", "registered pet shortcut '{}'", shortcut_str);
    Ok(())
}

fn bubble_position_for_pet_bounds(pet_x: i32, pet_y: i32, pet_width: u32) -> (i32, i32) {
    let x = pet_x + (pet_width as i32 - BUBBLE_WIDTH) / 2;
    let y = pet_y - BUBBLE_HEIGHT - BUBBLE_GAP;
    (x, y)
}

fn bubble_position_from_pet_window(
    app: &tauri::AppHandle,
) -> Result<Option<(i32, i32)>, KokoroError> {
    let Some(pet) = app.get_webview_window("pet") else {
        return Ok(None);
    };

    if !pet.is_visible().unwrap_or(false) {
        return Ok(None);
    }

    let pos = pet
        .outer_position()
        .map_err(|e| KokoroError::Internal(e.to_string()))?;
    let size = pet
        .inner_size()
        .map_err(|e| KokoroError::Internal(e.to_string()))?;

    Ok(Some(bubble_position_for_pet_bounds(
        pos.x, pos.y, size.width,
    )))
}

pub fn sync_bubble_window_to_pet(app: &tauri::AppHandle) -> Result<(), KokoroError> {
    let Some(bubble) = app.get_webview_window("bubble") else {
        return Ok(());
    };

    let Some((bx, by)) = bubble_position_from_pet_window(app)? else {
        return Ok(());
    };

    bubble
        .set_position(tauri::PhysicalPosition::new(bx, by))
        .map_err(|e| KokoroError::Internal(e.to_string()))?;

    Ok(())
}

pub fn hide_bubble_window_if_open(app: &tauri::AppHandle) -> Result<(), KokoroError> {
    if let Some(win) = app.get_webview_window("bubble") {
        win.hide()
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
    }

    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn show_pet_window(app: tauri::AppHandle) -> Result<(), KokoroError> {
    let _show = pet_scope(&app)
        .lease("show-window")
        .map_err(|error| KokoroError::Internal(error.to_string()))?;
    tracing::info!(target: "pet", "show_pet_window called");
    let windows: Vec<String> = app.webview_windows().keys().cloned().collect();
    tracing::info!(target: "pet", "available windows: {:?}", windows);

    let cfg = load_pet_config();
    let position = pet_window_position(&cfg);

    if let Some(win) = app.get_webview_window("pet") {
        tracing::info!(target: "pet", "found existing pet window, showing...");
        win.set_position(position)
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
        let w = if cfg.window_width >= 100 {
            cfg.window_width
        } else {
            400
        };
        let h = if cfg.window_height >= 100 {
            cfg.window_height
        } else {
            600
        };
        win.set_size(tauri::LogicalSize::new(w as f64, h as f64))
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
        win.show()
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
        win.set_focus()
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
        sync_bubble_window_to_pet(&app)?;
        set_pet_enabled(&app, true)?;
        tracing::info!(target: "pet", "pet window shown successfully");
    } else {
        tracing::info!(target: "pet", "pet window not found, creating new one...");
        let w = if cfg.window_width >= 100 {
            cfg.window_width
        } else {
            400
        };
        let h = if cfg.window_height >= 100 {
            cfg.window_height
        } else {
            600
        };

        let url = if cfg!(debug_assertions) {
            tauri::WebviewUrl::External(
                "http://localhost:1420/src/windows/pet.html"
                    .parse()
                    .unwrap(),
            )
        } else {
            tauri::WebviewUrl::App("src/windows/pet.html".into())
        };

        let win = tauri::WebviewWindowBuilder::new(&app, "pet", url)
            .title("Kokoro Pet")
            .inner_size(w as f64, h as f64)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .shadow(false)
            .build()
            .map_err(|e: tauri::Error| KokoroError::Internal(e.to_string()))?;

        win.set_position(position)
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
        win.show()
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
        win.set_focus()
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
        sync_bubble_window_to_pet(&app)?;
        set_pet_enabled(&app, true)?;
        tracing::info!(target: "pet", "pet window created and shown successfully");
    }
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn hide_pet_window(app: tauri::AppHandle) -> Result<(), KokoroError> {
    if let Some(win) = app.get_webview_window("pet") {
        win.hide()
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
        hide_bubble_window_if_open(&app)?;

        // Update config to reflect window is closed
        set_pet_enabled(&app, false)?;

        // Emit event to notify main window
        emit(&app, PetWindowClosed).map_err(|e| KokoroError::Internal(e.to_string()))?;
    }
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn toggle_pet_window(app: tauri::AppHandle) -> Result<(), KokoroError> {
    if let Some(win) = app.get_webview_window("pet") {
        if win.is_visible().unwrap_or(false) {
            return hide_pet_window(app).await;
        }
    }

    show_pet_window(app).await
}

#[tauri::command]
#[specta::specta]
pub async fn set_pet_drag_mode(app: tauri::AppHandle, _enabled: bool) -> Result<(), KokoroError> {
    if let Some(win) = app.get_webview_window("pet") {
        win.set_ignore_cursor_events(false)
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
    }
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn get_pet_config(_app: tauri::AppHandle) -> Result<PetConfig, KokoroError> {
    Ok(load_pet_config())
}

#[tauri::command]
#[specta::specta]
pub async fn save_pet_config(app: tauri::AppHandle, config: PetConfig) -> Result<(), KokoroError> {
    parse_pet_shortcut(&config.shortcut)?;
    save_pet_config_and_emit(&app, &config)?;
    register_pet_shortcut(&app, &config.shortcut)
}

#[tauri::command]
#[specta::specta]
pub async fn move_pet_window(app: tauri::AppHandle, x: i32, y: i32) -> Result<(), KokoroError> {
    if let Some(win) = app.get_webview_window("pet") {
        win.set_position(tauri::PhysicalPosition::new(x, y))
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
        sync_bubble_window_to_pet(&app)?;
    }
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn resize_pet_window(
    app: tauri::AppHandle,
    width: u32,
    height: u32,
) -> Result<(), KokoroError> {
    if let Some(win) = app.get_webview_window("pet") {
        win.set_size(tauri::LogicalSize::new(width as f64, height as f64))
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
        sync_bubble_window_to_pet(&app)?;
    }
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn show_bubble_window(app: tauri::AppHandle, text: String) -> Result<(), KokoroError> {
    crate::moderation::review_text(&text).await?;
    let scope = pet_scope(&app);
    let _show = scope
        .lease("show-bubble")
        .map_err(|error| KokoroError::Internal(error.to_string()))?;
    if app.get_webview_window("pet").is_none() {
        return Err(KokoroError::NotFound("Pet window not found".to_string()));
    }

    let Some((bx, by)) = bubble_position_from_pet_window(&app)? else {
        return Ok(());
    };

    if let Some(existing) = app.get_webview_window("bubble") {
        existing
            .set_position(tauri::PhysicalPosition::new(bx, by))
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
        existing
            .show()
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
        emit(&existing, BubbleTextUpdate(text))
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
    } else {
        let url = if cfg!(debug_assertions) {
            tauri::WebviewUrl::External(
                "http://localhost:1420/src/windows/bubble.html"
                    .parse()
                    .unwrap(),
            )
        } else {
            tauri::WebviewUrl::App("src/windows/bubble.html".into())
        };

        let win = tauri::WebviewWindowBuilder::new(&app, "bubble", url)
            .title("")
            .inner_size(BUBBLE_WIDTH as f64, BUBBLE_HEIGHT as f64)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .shadow(false)
            .build()
            .map_err(|e: tauri::Error| KokoroError::Internal(e.to_string()))?;

        win.set_position(tauri::PhysicalPosition::new(bx, by))
            .map_err(|e: tauri::Error| KokoroError::Internal(e.to_string()))?;
        win.set_ignore_cursor_events(false)
            .map_err(|e: tauri::Error| KokoroError::Internal(e.to_string()))?;

        let win_clone = win.clone();
        let text_clone = text.clone();
        let stop = scope.token();
        if let Err(error) = scope.spawn("initial-bubble-text", async move {
            tokio::select! {
                biased;
                _ = stop.cancelled() => {},
                _ = tokio::time::sleep(tokio::time::Duration::from_millis(500)) => {
                    if let Err(error) = emit(&win_clone, BubbleTextUpdate(text_clone)) {
                        tracing::debug!(target: "pet", %error, "bubble closed before initial text");
                    }
                }
            }
        }) {
            tracing::debug!(target: "pet", %error, "skipped initial bubble text during exit");
        }
    }

    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn update_bubble_text(app: tauri::AppHandle, text: String) -> Result<(), KokoroError> {
    crate::moderation::review_text(&text).await?;
    if let Some(win) = app.get_webview_window("bubble") {
        sync_bubble_window_to_pet(&app)?;
        emit(&win, BubbleTextUpdate(text)).map_err(|e| KokoroError::Internal(e.to_string()))?;
        Ok(())
    } else {
        Err(KokoroError::NotFound("bubble window not found".to_string()))
    }
}

#[tauri::command]
#[specta::specta]
pub async fn hide_bubble_window(app: tauri::AppHandle) -> Result<(), KokoroError> {
    hide_bubble_window_if_open(&app)
}

#[cfg(test)]
mod tests {
    use super::{
        bubble_position_for_pet_bounds, pet_window_position, PetConfig, BUBBLE_GAP, BUBBLE_HEIGHT,
        BUBBLE_WIDTH,
    };

    #[test]
    fn pet_position_preserves_saved_screen_edges() {
        for (x, y) in [(0, 320), (480, 0), (0, 0), (-640, 120), (128, 256)] {
            let config = PetConfig {
                position_x: x,
                position_y: y,
                ..PetConfig::default()
            };
            let restored = pet_window_position(&config);
            assert_eq!((restored.x, restored.y), (x, y));
        }

        let initial = pet_window_position(&PetConfig::default());
        assert_eq!((initial.x, initial.y), (100, 100));
    }

    #[test]
    fn bubble_position_is_centered_above_pet_window() {
        let (x, y) = bubble_position_for_pet_bounds(100, 400, 500);

        assert_eq!(x, 100 + (500 - BUBBLE_WIDTH) / 2);
        assert_eq!(y, 400 - BUBBLE_HEIGHT - BUBBLE_GAP);
    }

    #[test]
    fn bubble_position_supports_windows_narrower_than_bubble() {
        let (x, _) = bubble_position_for_pet_bounds(50, 200, 200);

        assert_eq!(x, 50 + (200 - BUBBLE_WIDTH) / 2);
    }
}
