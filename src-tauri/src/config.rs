//! Shared config utilities for loading/saving JSON config files
//! and resolving API keys from fields or environment variables.
// pattern: Mixed (unavoidable)
// Reason: 该文件同时承载纯数据配置定义与文件系统读写封装，当前项目已将配置入口集中在这里，Phase 1 先做低侵入扩展。

pub(crate) mod stt_store;

use crate::error::KokoroError;
use serde::de::DeserializeOwned;
use serde::Serialize;
use std::collections::HashMap;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

/// Field names stripped from data-only backup configurations. Community request
/// mappings reserve the same names so their saved templates survive a backup.
pub(crate) fn is_backup_secret_key(key: &str) -> bool {
    let normalized = key.trim().to_ascii_lowercase().replace('-', "_");
    if normalized.ends_with("_env") {
        return false;
    }
    let compact = normalized.replace('_', "");
    normalized == "token"
        || normalized.ends_with("_token")
        || normalized == "secret"
        || normalized.ends_with("_secret")
        || normalized.contains("api_key")
        || compact.contains("apikey")
        || compact.ends_with("token")
        || compact.ends_with("secret")
        || normalized.contains("access_token")
        || compact.contains("accesstoken")
        || normalized.contains("authorization")
        || normalized.contains("password")
        || normalized.contains("credential")
}

/// Helper to find candidate backup files for a config path in order of preference
fn find_backup_candidates(path: &Path) -> Vec<std::path::PathBuf> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("config.json");
    let mut candidates = Vec::new();

    let dot_backup = parent.join(format!(".{file_name}.backup"));
    if dot_backup.is_file() {
        candidates.push(dot_backup);
    }
    let direct_backup = parent.join(format!("{file_name}.backup"));
    if direct_backup.is_file() {
        candidates.push(direct_backup);
    }

    if let Ok(entries) = std::fs::read_dir(parent) {
        let prefix = format!(".{file_name}.");
        let suffix = ".backup";
        let mut uuid_backups = Vec::new();
        for entry in entries.flatten() {
            let p = entry.path();
            if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                if name.starts_with(&prefix) && name.ends_with(suffix) && p.is_file() {
                    if let Ok(metadata) = p.metadata() {
                        let mtime = metadata
                            .modified()
                            .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                        uuid_backups.push((p, mtime));
                    }
                }
            }
        }
        uuid_backups.sort_by_key(|a| std::cmp::Reverse(a.1));
        for (p, _) in uuid_backups {
            if !candidates.contains(&p) {
                candidates.push(p);
            }
        }
    }

    candidates
}

fn read_json<T: DeserializeOwned>(path: &Path) -> io::Result<T> {
    serde_json::from_slice(&std::fs::read(path)?)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

// Recheck under the writer lock. A save may have completed since the initial read failed.
fn read_or_recover_locked<T: DeserializeOwned>(path: &Path, label: &str) -> io::Result<T> {
    let error = match read_json(path) {
        Ok(config) => return Ok(config),
        Err(error) => error,
    };
    for candidate in find_backup_candidates(path) {
        let Ok(bytes) = std::fs::read(&candidate) else {
            continue;
        };
        let Ok(config) = serde_json::from_slice(&bytes) else {
            continue;
        };
        // Restore exactly the validated bytes and leave the working backup intact.
        if let Err(error) = replace_config(path, &bytes, None) {
            tracing::warn!(target: "config", "[{label}] Failed to restore {}: {error}", path.display());
        }
        tracing::warn!(target: "config", "[{label}] Loaded backup {}", candidate.display());
        return Ok(config);
    }
    if error.kind() != io::ErrorKind::NotFound {
        tracing::warn!(target: "config", "[{label}] Failed to load {}: {error}", path.display());
    }
    Err(error)
}

/// Recover a missing or corrupted config, keeping any newer successful save.
pub fn try_recover_from_backup<T: DeserializeOwned>(path: &Path, label: &str) -> Option<T> {
    let file_lock = get_config_path_lock(path);
    let frozen = file_lock.lock().unwrap();
    if *frozen {
        // During restore, the file owner may temporarily have moved the old
        // file aside. A read must not recover it over the imported version.
        return read_json(path).ok();
    }
    read_or_recover_locked(path, label).ok()
}

pub(crate) fn load_optional_json_config<T: DeserializeOwned>(
    path: &Path,
    label: &str,
) -> Option<T> {
    read_json(path)
        .ok()
        .or_else(|| try_recover_from_backup(path, label))
}

/// Falls back to `T::default()` if the config and backups are missing or unparsable.
pub fn load_json_config<T: DeserializeOwned + Default>(path: &Path, label: &str) -> T {
    load_optional_json_config(path, label).unwrap_or_default()
}

#[derive(Debug, Clone, Serialize, serde::Deserialize, Default, PartialEq, Eq)]
pub struct JailbreakConfig {
    #[serde(default)]
    pub prompt: String,
}

/// Load jailbreak prompt from disk with automatic backup recovery if missing or corrupted.
pub fn load_jailbreak_prompt(path: &Path) -> Option<String> {
    // Recovery can write to the profile shared with the community build.
    if !crate::distribution::ALLOW_JAILBREAK {
        return None;
    }
    load_optional_json_config::<JailbreakConfig>(path, "JAILBREAK").map(|config| config.prompt)
}

// Each path's original writer lock also carries whether backup restore has
// frozen its writes. No filesystem mutex is held across the async import.
type ConfigPathLock = Arc<Mutex<bool>>;
static CONFIG_LOCKS: OnceLock<Mutex<HashMap<PathBuf, ConfigPathLock>>> = OnceLock::new();

fn normalize_path_for_lock(path: &Path) -> PathBuf {
    // On Windows canonical paths have a different prefix. Use the nearest existing
    // ancestor so the key stays the same when a first save creates the directory.
    for ancestor in path.ancestors() {
        if let Ok(base) = ancestor.canonicalize() {
            return match path.strip_prefix(ancestor) {
                Ok(rest) if !rest.as_os_str().is_empty() => base.join(rest),
                _ => base,
            };
        }
    }
    if path.is_absolute() {
        path.to_path_buf()
    } else if let Ok(cwd) = std::env::current_dir() {
        cwd.join(path)
    } else {
        path.to_path_buf()
    }
}

fn get_config_path_lock(path: &Path) -> ConfigPathLock {
    let key = normalize_path_for_lock(path);
    let locks = CONFIG_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = locks.lock().unwrap();
    guard
        .entry(key)
        .or_insert_with(|| Arc::new(Mutex::new(false)))
        .clone()
}

/// Reject stale service writes to the exact files being restored. The caller
/// owns the rollback of these files and may retain the freeze after successful
/// import until the process shuts down and loads the new configuration.
pub(crate) struct ConfigWriteFreeze {
    locks: Vec<ConfigPathLock>,
    keep_until_exit: bool,
}

impl ConfigWriteFreeze {
    pub(crate) fn begin(paths: impl IntoIterator<Item = PathBuf>) -> Result<Self, KokoroError> {
        let mut freeze = Self {
            locks: Vec::new(),
            keep_until_exit: false,
        };
        for path in paths {
            let lock = get_config_path_lock(&path);
            {
                let mut frozen = lock.lock().unwrap();
                // Wait for an ongoing save under this path's usual mutex.
                if *frozen {
                    return Err(config_is_being_restored());
                }
                *frozen = true;
            }
            freeze.locks.push(lock);
        }
        Ok(freeze)
    }

    pub(crate) fn keep_until_exit(&mut self) {
        self.keep_until_exit = true;
    }
}

impl Drop for ConfigWriteFreeze {
    fn drop(&mut self) {
        if !self.keep_until_exit {
            for lock in &self.locks {
                *lock.lock().unwrap() = false;
            }
        }
    }
}

fn config_is_being_restored() -> KokoroError {
    KokoroError::Config(
        "This configuration is being restored; wait for Kokoro to close and reopen it.".into(),
    )
}

#[cfg(windows)]
pub(crate) fn atomic_replace_file(temporary: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    let to_u16_vec = |p: &Path| -> Vec<u16> {
        p.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    };

    let target_w = to_u16_vec(target);
    let temp_w = to_u16_vec(temporary);

    extern "system" {
        fn ReplaceFileW(
            lpReplacedFileName: *const u16,
            lpReplacementFileName: *const u16,
            lpBackupFileName: *const u16,
            dwReplaceFlags: u32,
            lpExclude: *mut std::ffi::c_void,
            lpReserved: *mut std::ffi::c_void,
        ) -> i32;

        fn MoveFileExW(
            lpExistingFileName: *const u16,
            lpNewFileName: *const u16,
            dwFlags: u32,
        ) -> i32;
    }

    const MOVEFILE_REPLACE_EXISTING: u32 = 0x00000001;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x00000008;
    const REPLACEFILE_WRITE_THROUGH: u32 = 0x00000001;
    const REPLACEFILE_IGNORE_MERGE_ERRORS: u32 = 0x00000002;

    if !target.exists() {
        let ret = unsafe {
            MoveFileExW(
                temp_w.as_ptr(),
                target_w.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ret != 0 {
            return Ok(());
        }
        return std::fs::rename(temporary, target);
    }

    // Target exists: attempt atomic ReplaceFileW with retry for transient file locks (e.g. indexers/scanners)
    let mut last_err = None;
    for attempt in 0..5 {
        let ret = unsafe {
            ReplaceFileW(
                target_w.as_ptr(),
                temp_w.as_ptr(),
                std::ptr::null(),
                REPLACEFILE_WRITE_THROUGH | REPLACEFILE_IGNORE_MERGE_ERRORS,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if ret != 0 {
            return Ok(());
        }
        last_err = Some(std::io::Error::last_os_error());
        std::thread::sleep(std::time::Duration::from_millis(5 * (1 << attempt)));
    }

    // Fallback: try MoveFileExW with REPLACE_EXISTING
    let ret = unsafe {
        MoveFileExW(
            temp_w.as_ptr(),
            target_w.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ret != 0 {
        return Ok(());
    }

    // Fallback: try standard std::fs::rename
    if let Ok(()) = std::fs::rename(temporary, target) {
        return Ok(());
    }

    Err(last_err.unwrap_or_else(std::io::Error::last_os_error))
}

#[cfg(not(windows))]
pub(crate) fn atomic_replace_file(temporary: &Path, target: &Path) -> std::io::Result<()> {
    std::fs::rename(temporary, target)
}

/// Generic save for any Serde config type with atomic replace semantics.
pub fn save_json_config<T: Serialize>(
    path: &Path,
    config: &T,
    label: &str,
) -> Result<(), KokoroError> {
    let file_lock = get_config_path_lock(path);
    let frozen = file_lock.lock().unwrap();
    if *frozen {
        return Err(config_is_being_restored());
    }
    save_json_config_locked(path, config, label)
}

/// Serialize partial updates with saves so independently edited fields survive.
pub(crate) fn update_json_config<T: DeserializeOwned + Default + Serialize>(
    path: &Path,
    label: &str,
    update: impl FnOnce(&mut T),
) -> Result<(), KokoroError> {
    let file_lock = get_config_path_lock(path);
    let frozen = file_lock.lock().unwrap();
    if *frozen {
        return Err(config_is_being_restored());
    }
    let mut config = match read_or_recover_locked(path, label) {
        Ok(config) => config,
        Err(error) if error.kind() == io::ErrorKind::NotFound => T::default(),
        Err(error) => {
            return Err(KokoroError::Config(format!(
                "Failed to load {label}: {error}"
            )))
        }
    };
    update(&mut config);
    save_json_config_locked(path, &config, label)
}

fn save_json_config_locked<T: Serialize>(
    path: &Path,
    config: &T,
    label: &str,
) -> Result<(), KokoroError> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent)
        .map_err(|e| KokoroError::Config(format!("Failed to create config directory: {}", e)))?;
    let json = serde_json::to_string_pretty(config)
        .map_err(|e| KokoroError::Config(format!("Failed to serialize config: {}", e)))?;

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("config.json");
    let backup = parent.join(format!(".{file_name}.backup"));
    replace_config(path, json.as_bytes(), Some(&backup))?;
    tracing::info!(target: "config", "[{}] Saved config to {}", label, path.display());
    Ok(())
}

fn replace_config(path: &Path, bytes: &[u8], backup: Option<&Path>) -> Result<(), KokoroError> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    // The Windows replacement helper needs a normal file without FILE_ATTRIBUTE_TEMPORARY.
    let mut temporary = tempfile::Builder::new()
        .make_in(parent, |path| std::fs::File::create_new(path))
        .map_err(|e| KokoroError::Config(format!("Failed to create temporary config file: {e}")))?;
    temporary
        .write_all(bytes)
        .and_then(|()| temporary.as_file().sync_all())
        .map_err(|e| KokoroError::Config(format!("Failed to write temporary config file: {e}")))?;
    let temporary = temporary.into_temp_path();

    if let Some(backup) = backup {
        if path.is_file() && !backup.exists() {
            let _ = std::fs::copy(path, backup);
        }
    }
    atomic_replace_file(&temporary, path).map_err(|e| {
        KokoroError::Config(format!("Failed to atomically persist config file: {e}"))
    })?;
    if let Some(backup) = backup {
        let _ = std::fs::remove_file(backup);
    }
    Ok(())
}

/// Resolve an API key: check the direct `api_key` field first,
/// then fall back to reading the environment variable named in `api_key_env`.
pub fn resolve_api_key(api_key: &Option<String>, api_key_env: &Option<String>) -> Option<String> {
    if let Some(ref key) = api_key {
        if !key.is_empty() {
            return Some(key.clone());
        }
    }
    if let Some(ref env_var) = api_key_env {
        if let Ok(key) = std::env::var(env_var) {
            if !key.is_empty() {
                return Some(key);
            }
        }
    }
    None
}

#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq, Eq, specta::Type)]
#[serde(default)]
pub struct MemoryUpgradeConfig {
    pub observability_enabled: bool,
    pub event_trigger_enabled: bool,
    pub event_cooldown_secs: u64,
    pub structured_memory_enabled: bool,
    pub intent_routing_enabled: bool,
    pub retrieval_eval_enabled: bool,
    pub dreaming_enabled: bool,
    pub dream_auto_apply_level: String,
    pub dream_daily_hour: u8,
    pub dream_review_required_for_conflicts: bool,
}

impl Default for MemoryUpgradeConfig {
    fn default() -> Self {
        Self {
            observability_enabled: true,
            event_trigger_enabled: true,
            event_cooldown_secs: 120,
            structured_memory_enabled: true,
            intent_routing_enabled: true,
            retrieval_eval_enabled: true,
            dreaming_enabled: true,
            dream_auto_apply_level: "aggressive".to_string(),
            dream_daily_hour: 3,
            dream_review_required_for_conflicts: true,
        }
    }
}

fn normalize_memory_upgrade_config(config: MemoryUpgradeConfig) -> MemoryUpgradeConfig {
    let auto_apply_level = match config.dream_auto_apply_level.as_str() {
        "conservative" | "review_only" | "aggressive" => config.dream_auto_apply_level,
        _ => "aggressive".to_string(),
    };

    MemoryUpgradeConfig {
        observability_enabled: true,
        event_trigger_enabled: true,
        event_cooldown_secs: config.event_cooldown_secs,
        structured_memory_enabled: true,
        intent_routing_enabled: true,
        retrieval_eval_enabled: true,
        dreaming_enabled: true,
        dream_auto_apply_level: auto_apply_level,
        dream_daily_hour: config.dream_daily_hour,
        dream_review_required_for_conflicts: true,
    }
}

pub fn validate_memory_upgrade_config(
    config: MemoryUpgradeConfig,
) -> Result<MemoryUpgradeConfig, KokoroError> {
    if config.event_cooldown_secs == 0 {
        return Err(KokoroError::Validation(
            "event_cooldown_secs must be greater than 0".to_string(),
        ));
    }
    if config.dream_daily_hour > 23 {
        return Err(KokoroError::Validation(
            "dream_daily_hour must be between 0 and 23".to_string(),
        ));
    }

    Ok(normalize_memory_upgrade_config(config))
}

pub fn load_memory_upgrade_config(path: &Path) -> MemoryUpgradeConfig {
    let config = load_json_config(path, "MEMORY_UPGRADE");
    validate_memory_upgrade_config(config).unwrap_or_default()
}

pub fn save_memory_upgrade_config(
    path: &Path,
    config: &MemoryUpgradeConfig,
) -> Result<(), KokoroError> {
    let validated = validate_memory_upgrade_config(config.clone())?;
    save_json_config(path, &validated, "MEMORY_UPGRADE")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_upgrade_config_defaults_include_event_cooldown() {
        let config = MemoryUpgradeConfig::default();

        assert!(config.event_trigger_enabled);
        assert_eq!(config.event_cooldown_secs, 120);
        assert_eq!(
            config,
            MemoryUpgradeConfig {
                observability_enabled: true,
                event_trigger_enabled: true,
                event_cooldown_secs: 120,
                structured_memory_enabled: true,
                intent_routing_enabled: true,
                retrieval_eval_enabled: true,
                dreaming_enabled: true,
                dream_auto_apply_level: "aggressive".to_string(),
                dream_daily_hour: 3,
                dream_review_required_for_conflicts: true,
            }
        );
    }

    #[test]
    fn validate_memory_upgrade_config_rejects_zero_event_cooldown() {
        let error = validate_memory_upgrade_config(MemoryUpgradeConfig {
            event_cooldown_secs: 0,
            ..MemoryUpgradeConfig::default()
        })
        .expect_err("config should be rejected");

        match error {
            KokoroError::Validation(message) => {
                assert_eq!(message, "event_cooldown_secs must be greater than 0");
            }
            other => panic!("expected validation error, got {other:?}"),
        }
    }

    #[test]
    fn validate_memory_upgrade_config_forces_flags_enabled_and_preserves_valid_dream_level() {
        let config = validate_memory_upgrade_config(MemoryUpgradeConfig {
            observability_enabled: false,
            event_trigger_enabled: false,
            structured_memory_enabled: false,
            intent_routing_enabled: false,
            retrieval_eval_enabled: false,
            dreaming_enabled: false,
            dream_auto_apply_level: "review_only".to_string(),
            dream_review_required_for_conflicts: false,
            ..MemoryUpgradeConfig::default()
        })
        .expect("config should be normalized");

        assert_eq!(
            config,
            MemoryUpgradeConfig {
                dream_auto_apply_level: "review_only".to_string(),
                ..MemoryUpgradeConfig::default()
            }
        );
    }

    #[test]
    fn load_memory_upgrade_config_falls_back_to_default_for_invalid_file() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let path = temp_dir.path().join("memory_upgrade_config.json");
        std::fs::write(
            &path,
            serde_json::json!({
                "observability_enabled": false,
                "retrieval_eval_enabled": true
            })
            .to_string(),
        )
        .expect("write config");

        let config = load_memory_upgrade_config(&path);

        assert_eq!(config, MemoryUpgradeConfig::default());
    }

    #[test]
    fn save_memory_upgrade_config_normalizes_flags_to_enabled() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let path = temp_dir.path().join("memory_upgrade_config.json");
        save_memory_upgrade_config(
            &path,
            &MemoryUpgradeConfig {
                observability_enabled: false,
                event_trigger_enabled: false,
                structured_memory_enabled: false,
                intent_routing_enabled: false,
                retrieval_eval_enabled: false,
                ..MemoryUpgradeConfig::default()
            },
        )
        .expect("save should normalize");

        let config = load_memory_upgrade_config(&path);
        assert_eq!(config, MemoryUpgradeConfig::default());
    }

    #[test]
    fn save_json_config_writes_and_replaces_atomically() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let path = temp_dir.path().join("test_config.json");

        #[derive(Debug, Default, Serialize, serde::Deserialize, PartialEq, Eq)]
        struct TestData {
            message: String,
        }

        let initial = TestData {
            message: "hello".into(),
        };
        save_json_config(&path, &initial, "TEST").expect("save initial");
        let loaded: TestData = load_json_config(&path, "TEST");
        assert_eq!(loaded, initial);

        let updated = TestData {
            message: "world".into(),
        };
        save_json_config(&path, &updated, "TEST").expect("atomic replace");
        let loaded_updated: TestData = load_json_config(&path, "TEST");
        assert_eq!(loaded_updated, updated);

        // Ensure no temporary or backup files left behind
        let files: Vec<_> = std::fs::read_dir(temp_dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(files, vec!["test_config.json"]);
    }

    #[test]
    fn load_json_config_recovers_from_backup_when_target_missing() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let path = temp_dir.path().join("app_config.json");
        let backup_path = temp_dir.path().join(".app_config.json.backup");

        #[derive(Debug, Default, Serialize, serde::Deserialize, PartialEq, Eq)]
        struct TestData {
            counter: u32,
        }

        let saved = TestData { counter: 42 };
        let json = serde_json::to_string(&saved).unwrap();
        std::fs::write(&backup_path, json).expect("write backup");

        assert!(!path.exists());
        let loaded: TestData = load_json_config(&path, "RECOVERY_TEST");
        assert_eq!(loaded, saved);
        // Target file should have been restored from backup
        assert!(path.exists());
    }

    #[test]
    fn load_json_config_recovers_from_backup_when_target_corrupted() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let path = temp_dir.path().join("app_config.json");
        let backup_path = temp_dir.path().join(".app_config.json.backup");

        #[derive(Debug, Default, Serialize, serde::Deserialize, PartialEq, Eq)]
        struct TestData {
            counter: u32,
        }

        let saved = TestData { counter: 99 };
        let json = serde_json::to_string(&saved).unwrap();
        std::fs::write(&backup_path, json).expect("write backup");
        std::fs::write(&path, "CORRUPTED_JSON_DATA{{{").expect("write corrupt target");

        let loaded: TestData = load_json_config(&path, "RECOVERY_TEST");
        assert_eq!(loaded, saved);
        // Target file should now contain recovered valid content
        let reloaded: TestData = load_json_config(&path, "RELOAD_TEST");
        assert_eq!(reloaded, saved);
    }

    #[test]
    fn recovery_keeps_a_newer_save_that_finished_after_an_initial_read_failed() {
        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("app_config.json");
        std::fs::write(temp_dir.path().join("app_config.json.backup"), "1").unwrap();
        assert!(std::fs::read(&path).is_err());
        save_json_config(&path, &2, "TEST").unwrap();

        assert_eq!(try_recover_from_backup::<u32>(&path, "TEST"), Some(2));
        assert_eq!(std::fs::read_to_string(path).unwrap(), "2");
    }

    #[test]
    fn recovery_replaces_the_config_without_modifying_an_open_reader() {
        use std::io::Read;

        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("app_config.json");
        std::fs::write(&path, "{").unwrap();
        std::fs::write(temp_dir.path().join(".app_config.json.backup"), "9").unwrap();
        let mut reader = std::fs::File::open(&path).unwrap();

        assert_eq!(load_json_config::<u32>(&path, "TEST"), 9);
        assert_eq!(std::fs::read_to_string(path).unwrap(), "9");
        let mut original = String::new();
        reader.read_to_string(&mut original).unwrap();
        assert_eq!(original, "{");
    }

    #[test]
    fn restore_freezes_exact_paths_and_unfreezes_on_failure() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("llm_config.json");
        let other = root.path().join("other.json");
        save_json_config(&path, &1_u32, "TEST").unwrap();
        let freeze = ConfigWriteFreeze::begin([path.clone()]).unwrap();
        // Simulate the restore owner replacing the staged file.
        std::fs::write(&path, "2").unwrap();
        assert!(save_json_config(&path, &1_u32, "TEST").is_err());
        assert!(update_json_config(&path, "TEST", |value: &mut u32| *value = 1).is_err());
        save_json_config(&other, &3_u32, "OTHER").unwrap();
        assert_eq!(load_json_config::<u32>(&path, "TEST"), 2);
        drop(freeze);
        save_json_config(&path, &4_u32, "TEST").unwrap();
        assert_eq!(load_json_config::<u32>(&path, "TEST"), 4);
    }

    #[test]
    fn committed_restore_rejects_old_runtime_writes_until_exit() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("llm_config.json");
        let backup = root.path().join(".llm_config.json.backup");
        std::fs::write(&backup, "1").unwrap();
        let mut freeze = ConfigWriteFreeze::begin([path.clone()]).unwrap();
        assert_eq!(try_recover_from_backup::<u32>(&path, "TEST"), None);
        assert!(!path.exists());
        std::fs::write(&path, "2").unwrap();
        freeze.keep_until_exit();
        drop(freeze);
        assert!(save_json_config(&path, &1_u32, "TEST").is_err());
        assert_eq!(load_json_config::<u32>(&path, "TEST"), 2);
    }

    #[test]
    fn first_save_keeps_the_same_lock_after_creating_the_directory() {
        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("settings/profile.json");
        let before = get_config_path_lock(&path);
        save_json_config(&path, &42, "TEST").unwrap();
        assert!(Arc::ptr_eq(&before, &get_config_path_lock(&path)));
    }

    #[test]
    fn save_json_config_concurrent_writes_produce_valid_json() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let path = temp_dir.path().join("concurrent_config.json");

        #[derive(Debug, Default, Serialize, serde::Deserialize, PartialEq, Eq)]
        struct ConcurrentData {
            thread_id: usize,
            iteration: usize,
            payload: String,
        }

        let mut handles = Vec::new();
        for tid in 0..10 {
            let path_clone = path.clone();
            handles.push(std::thread::spawn(move || {
                for iter in 0..15 {
                    let data = ConcurrentData {
                        thread_id: tid,
                        iteration: iter,
                        payload: format!("data-from-thread-{}-iter-{}", tid, iter),
                    };
                    save_json_config(&path_clone, &data, "CONCURRENT")
                        .expect("concurrent save must succeed");
                }
            }));
        }

        for h in handles {
            h.join().expect("thread join");
        }

        // Verify that target file exists, is valid JSON, and matches one of the saved structures
        let final_data: ConcurrentData = load_json_config(&path, "CONCURRENT_FINAL");
        assert!(!final_data.payload.is_empty());

        // Ensure no stray temporary or backup files were left behind
        let mut leftovers = Vec::new();
        for entry in std::fs::read_dir(temp_dir.path()).unwrap().flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name != "concurrent_config.json" {
                leftovers.push(name);
            }
        }
        assert!(
            leftovers.is_empty(),
            "Found leftover files from concurrent save: {:?}",
            leftovers
        );
    }

    #[test]
    fn save_json_config_preserves_target_when_replace_blocked() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let path = temp_dir.path().join("preserved_config.json");
        std::fs::create_dir(&path).unwrap();
        let existing = path.join("existing");
        std::fs::write(&existing, "original").unwrap();

        assert!(save_json_config(&path, &42, "PRESERVE").is_err());
        assert_eq!(std::fs::read_to_string(existing).unwrap(), "original");
        assert_eq!(std::fs::read_dir(temp_dir.path()).unwrap().count(), 1);
    }
}
