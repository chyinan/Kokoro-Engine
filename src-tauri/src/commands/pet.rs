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
    registered_shortcut: std::sync::Mutex<Option<Shortcut>>,
}

fn pet_scope(app: &tauri::AppHandle) -> TaskScope {
    app.state::<AppLifecycle>().scope(TaskStage::Work, "pet")
}

pub(crate) fn release_pet_shortcut(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<PetShortcutState>();
    let previous = state.registered_shortcut.lock().unwrap().take();
    if let Some(shortcut) = previous {
        app.global_shortcut()
            .unregister(shortcut)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, specta::Type)]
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
    crate::config::load_json_config(&path, "PET")
}

fn save_pet_config_to_disk(config: &PetConfig) -> Result<(), KokoroError> {
    let path = crate::utils::paths::app_data_dir().join("pet_config.json");
    crate::config::save_json_config(&path, config, "PET")
}

fn save_pet_config_and_emit(app: &tauri::AppHandle, config: &PetConfig) -> Result<(), KokoroError> {
    save_pet_config_to_disk(config)?;
    emit(app, PetConfigUpdated(config.clone()))
        .map_err(|e| KokoroError::Internal(e.to_string()))?;
    Ok(())
}

fn set_pet_enabled(app: &tauri::AppHandle, enabled: bool) -> Result<(), KokoroError> {
    // Serialize native visibility saves with shortcut replacement so a
    // visibility update cannot republish the previous shortcut mid-commit.
    let state = app.state::<PetShortcutState>();
    let _registration = state.registered_shortcut.lock().unwrap();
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

// The registration and persistence steps form one transaction. The callback
// accepts a physical hotkey (parsed synonyms compare equal).
fn replace_pet_shortcut<K: Copy + Eq>(
    current: &mut Option<K>,
    requested: K,
    register: impl Fn(K) -> Result<(), KokoroError>,
    unregister: impl Fn(K) -> Result<(), KokoroError>,
    persist: impl FnOnce() -> Result<(), KokoroError>,
) -> Result<(), KokoroError> {
    if *current == Some(requested) {
        return persist();
    }
    // Try the requested key with the working registration still alive.
    // A key already owned by another application must not touch disk or the
    // previous registration.
    register(requested)?;
    let previous = *current;
    if let Some(previous) = previous {
        if let Err(error) = unregister(previous) {
            unregister(requested).map_err(|cleanup| {
                KokoroError::Internal(format!(
                    "{error}; could not release replacement shortcut: {cleanup}"
                ))
            })?;
            return Err(error);
        }
    }
    if let Err(error) = persist() {
        // The new registration worked, but the atomic config save did not.
        // Restore the old registration before giving up the new one.
        if let Some(previous) = previous {
            if let Err(rollback) = register(previous) {
                *current = Some(requested);
                return Err(KokoroError::Internal(format!(
                    "{error}; could not restore previous shortcut: {rollback}"
                )));
            }
        }
        unregister(requested).map_err(|cleanup| {
            KokoroError::Internal(format!(
                "{error}; could not release replacement shortcut: {cleanup}"
            ))
        })?;
        return Err(error);
    }
    *current = Some(requested);
    Ok(())
}

pub fn register_pet_shortcut(
    app: &tauri::AppHandle,
    shortcut_str: &str,
) -> Result<(), KokoroError> {
    apply_pet_shortcut(app, shortcut_str, None)
}

fn apply_pet_shortcut(
    app: &tauri::AppHandle,
    shortcut_str: &str,
    config: Option<&PetConfig>,
) -> Result<(), KokoroError> {
    let scope = pet_scope(app);
    let _register = scope
        .lease("register-shortcut")
        .map_err(|error| KokoroError::Internal(error.to_string()))?;
    let shortcut = parse_pet_shortcut(shortcut_str)?;
    let state = app.try_state::<PetShortcutState>().ok_or_else(|| {
        KokoroError::Internal("Pet shortcut state was not initialized".to_string())
    })?;
    let mut current = state
        .registered_shortcut
        .lock()
        .map_err(|e| KokoroError::Internal(format!("Pet shortcut state lock failed: {}", e)))?;
    if current.is_some_and(|old| !app.global_shortcut().is_registered(old)) {
        *current = None;
    }
    if current.is_none() {
        if let Some(config) = config {
            let previous = load_pet_config();
            if previous.shortcut == config.shortcut && previous != *config {
                // An unavailable startup shortcut must not block unrelated
                // position, scale or FPS edits. A shortcut-only save still
                // retries registration and reports any conflict.
                return save_pet_config_and_emit(app, config);
            }
        }
    }
    let register = |shortcut| {
        let shortcut_app = app.clone();
        let scope = scope.clone();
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
            .map_err(|e| KokoroError::Internal(e.to_string()))
    };
    let unregister = |shortcut| {
        app.global_shortcut()
            .unregister(shortcut)
            .map_err(|e| KokoroError::Internal(e.to_string()))
    };

    replace_pet_shortcut(&mut current, shortcut, register, unregister, || {
        config.map_or(Ok(()), save_pet_config_to_disk)
    })?;
    if let Some(config) = config {
        emit(app, PetConfigUpdated(config.clone()))
            .map_err(|e| KokoroError::Internal(e.to_string()))?;
    }
    tracing::info!(target: "pet", "registered pet shortcut '{}'", shortcut_str);
    Ok(())
}

fn bubble_position_for_pet_bounds(
    (pet_x, pet_y, pet_width, pet_height): (i32, i32, u32, u32),
    scale: f64,
    work_area: Option<(i32, i32, u32, u32)>,
) -> (i32, i32) {
    // Pet bounds and monitor work area are physical pixels; our bubble
    // window's declared size and gap are logical pixels.
    let width = (f64::from(BUBBLE_WIDTH) * scale).round() as i64;
    let height = (f64::from(BUBBLE_HEIGHT) * scale).round() as i64;
    let gap = (f64::from(BUBBLE_GAP) * scale).round() as i64;
    let mut x = i64::from(pet_x) + (i64::from(pet_width) - width) / 2;
    let mut y = i64::from(pet_y) - height - gap;
    if let Some((left, top, work_width, work_height)) = work_area {
        let (left, top) = (i64::from(left), i64::from(top));
        let right = left + i64::from(work_width);
        let bottom = top + i64::from(work_height);
        let below = i64::from(pet_y) + i64::from(pet_height) + gap;
        if y < top && below + height <= bottom {
            y = below;
        }
        x = x.clamp(left, (right - width).max(left));
        y = y.clamp(top, (bottom - height).max(top));
    }
    (
        x.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
        y.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
    )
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

    let monitor = pet
        .current_monitor()
        .map_err(|e| KokoroError::Internal(e.to_string()))?;
    let (scale, work_area) = if let Some(monitor) = monitor {
        let area = monitor.work_area();
        (
            monitor.scale_factor(),
            Some((
                area.position.x,
                area.position.y,
                area.size.width,
                area.size.height,
            )),
        )
    } else {
        (
            pet.scale_factor()
                .map_err(|e| KokoroError::Internal(e.to_string()))?,
            None,
        )
    };
    Ok(Some(bubble_position_for_pet_bounds(
        (pos.x, pos.y, size.width, size.height),
        scale,
        work_area,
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
    apply_pet_shortcut(&app, &config.shortcut, Some(&config))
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

    use super::replace_pet_shortcut;
    use crate::error::KokoroError;
    use std::{
        cell::{Cell, RefCell},
        collections::BTreeSet,
    };

    #[test]
    fn occupied_pet_shortcut_leaves_previous_registration_and_disk_value() {
        let mut current = Some(1);
        let registered = RefCell::new(BTreeSet::from([1]));
        let disk = Cell::new(1);
        let failed = replace_pet_shortcut(
            &mut current,
            2,
            |_| Err(KokoroError::Internal("occupied".into())),
            |key| {
                registered.borrow_mut().remove(&key);
                Ok(())
            },
            || {
                disk.set(2);
                Ok(())
            },
        );
        assert!(failed.is_err());
        assert_eq!((current, disk.get()), (Some(1), 1));
        assert_eq!(*registered.borrow(), BTreeSet::from([1]));
    }

    #[test]
    fn failed_pet_config_save_keeps_previous_registration() {
        let mut current = Some(1);
        let registered = RefCell::new(BTreeSet::from([1]));
        let failed = replace_pet_shortcut(
            &mut current,
            2,
            |key| {
                registered.borrow_mut().insert(key);
                Ok(())
            },
            |key| {
                registered.borrow_mut().remove(&key);
                Ok(())
            },
            || Err(KokoroError::Config("disk unavailable".into())),
        );
        assert!(failed.is_err());
        assert_eq!(current, Some(1));
        assert_eq!(*registered.borrow(), BTreeSet::from([1]));
    }

    #[test]
    fn successful_pet_shortcut_replacement_and_unchanged_saves() {
        let mut current = Some(1);
        let registered = RefCell::new(BTreeSet::from([1]));
        let disk = Cell::new(1);
        replace_pet_shortcut(
            &mut current,
            2,
            |key| {
                assert!(
                    registered.borrow().contains(&1),
                    "old key released too soon"
                );
                registered.borrow_mut().insert(key);
                Ok(())
            },
            |key| {
                registered.borrow_mut().remove(&key);
                Ok(())
            },
            || {
                disk.set(2);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(current, Some(2));
        assert_eq!(disk.get(), 2);
        assert_eq!(*registered.borrow(), BTreeSet::from([2]));
        replace_pet_shortcut(
            &mut current,
            2,
            |_| panic!("unchanged shortcut re-registered"),
            |_| panic!("unchanged shortcut unregistered"),
            || Ok(()),
        )
        .unwrap();
    }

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
        let (x, y) = bubble_position_for_pet_bounds((100, 400, 500, 600), 1.0, None);

        assert_eq!(x, 100 + (500 - BUBBLE_WIDTH) / 2);
        assert_eq!(y, 400 - BUBBLE_HEIGHT - BUBBLE_GAP);
    }

    #[test]
    fn bubble_position_supports_windows_narrower_than_bubble() {
        let (x, _) = bubble_position_for_pet_bounds((50, 200, 200, 600), 1.0, None);

        assert_eq!(x, 50 + (200 - BUBBLE_WIDTH) / 2);
    }

    #[test]
    fn default_top_left_pet_keeps_the_bubble_on_screen() {
        assert_eq!(
            bubble_position_for_pet_bounds((100, 100, 400, 600), 1.0, Some((0, 0, 1920, 1040))),
            (140, 708),
        );
    }

    #[test]
    fn bubble_uses_physical_size_and_stays_in_monitor_work_area() {
        // 2x, negative coordinate monitor, pet close to the left edge.
        assert_eq!(
            bubble_position_for_pet_bounds(
                (-1920, 700, 400, 600),
                2.0,
                Some((-1920, 0, 1920, 1400))
            ),
            (-1920, 204),
        );
        // Neither above nor below has enough space. Keep the whole bubble
        // accessible even if it must overlap the pet.
        assert_eq!(
            bubble_position_for_pet_bounds((50, 100, 800, 1000), 2.0, Some((0, 0, 1280, 1080))),
            (130, 0),
        );
    }
}
