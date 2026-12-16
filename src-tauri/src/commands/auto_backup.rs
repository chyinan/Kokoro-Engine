//! Auto Backup — 定时自动备份记忆数据到指定目录

// pattern: Imperative Shell

use super::backup::{admit_backup_operation, app_data_dir, write_automatic_backup};
use crate::error::KokoroError;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use tauri::AppHandle;

const CONFIG_FILE: &str = "auto_backup_config.json";
const LAST_BACKUP_FILE: &str = "auto_backup_last.txt";
const TIMESTAMP_FORMAT: &str = "%Y%m%d_%H%M%S";
static AUTO_BACKUP_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
pub struct AutoBackupConfig {
    /// 是否启用自动备份
    pub enabled: bool,
    /// 备份文件保存目录
    pub backup_dir: String,
    /// 备份间隔（天），1-7
    pub interval_days: u32,
    /// 是否自动清理旧备份
    pub auto_cleanup: bool,
    /// 保留最近 N 天内的备份，超出则删除
    pub keep_days: u32,
}

impl Default for AutoBackupConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            backup_dir: String::new(),
            interval_days: 1,
            auto_cleanup: false,
            keep_days: 30,
        }
    }
}

fn config_path(app_data: &Path) -> PathBuf {
    app_data.join(CONFIG_FILE)
}

fn load_config(app_data: &Path) -> AutoBackupConfig {
    crate::config::load_json_config(&config_path(app_data), "AUTO_BACKUP")
}

fn save_config_to_disk(app_data: &Path, config: &AutoBackupConfig) -> Result<(), KokoroError> {
    crate::config::save_json_config(&config_path(app_data), config, "AUTO_BACKUP")
}

// ── IPC Commands ──────────────────────────────────

#[tauri::command]
#[specta::specta]
pub async fn get_auto_backup_config(app: AppHandle) -> Result<AutoBackupConfig, KokoroError> {
    let app_data = app_data_dir(&app)?;
    Ok(load_config(&app_data))
}

#[tauri::command]
#[specta::specta]
pub async fn save_auto_backup_config(
    app: AppHandle,
    config: AutoBackupConfig,
) -> Result<(), KokoroError> {
    let app_data = app_data_dir(&app)?;
    save_config_to_disk(&app_data, &config)
}

#[tauri::command]
#[specta::specta]
pub async fn run_auto_backup_now(app: AppHandle) -> Result<String, KokoroError> {
    let _backup = admit_backup_operation(&app, "manual-auto-backup")?;
    let app_data = app_data_dir(&app)?;
    do_backup(&app_data, &load_config(&app_data)).await
}

pub async fn do_backup(app_data: &Path, config: &AutoBackupConfig) -> Result<String, KokoroError> {
    let _guard = AUTO_BACKUP_LOCK.lock().await;
    write_and_rotate(app_data, config).await
}

async fn write_and_rotate(
    app_data: &Path,
    config: &AutoBackupConfig,
) -> Result<String, KokoroError> {
    if config.backup_dir.trim().is_empty() {
        return Err(KokoroError::Validation(
            "Backup directory not set".to_string(),
        ));
    }
    let dir = Path::new(&config.backup_dir);
    fs::create_dir_all(dir)?;
    let timestamp = chrono::Local::now().format(TIMESTAMP_FORMAT);
    let filename = format!("kokoro-auto-{}-{}.kokoro", timestamp, uuid::Uuid::new_v4());
    let out_path = dir.join(filename);
    write_automatic_backup(app_data, &out_path).await?;
    tracing::info!(target: "backup", "[AutoBackup] Backup saved to {}", out_path.display());
    if config.enabled {
        // A JSON integer preserves the original plain Unix timestamp format.
        crate::config::save_json_config(
            &app_data.join(LAST_BACKUP_FILE),
            &chrono::Utc::now().timestamp(),
            "AUTO_BACKUP_LAST",
        )?;
    }
    if config.auto_cleanup {
        cleanup_old_backups(dir, config.keep_days, &out_path);
    }
    Ok(out_path.to_string_lossy().to_string())
}

// Older releases used the timestamp alone. The current suffix distinguishes
// two successful backups created in the same second.
fn is_auto_backup_name(name: &str) -> bool {
    let Some(stem) = name
        .strip_prefix("kokoro-auto-")
        .and_then(|name| name.strip_suffix(".kokoro"))
    else {
        return false;
    };
    let timestamp = match stem.split_once('-') {
        Some((timestamp, id)) if id.len() == 36 && uuid::Uuid::parse_str(id).is_ok() => timestamp,
        Some(_) => return false,
        None => stem,
    };
    timestamp.len() == 15
        && chrono::NaiveDateTime::parse_from_str(timestamp, TIMESTAMP_FORMAT).is_ok()
}

fn cleanup_old_backups(dir: &Path, keep_days: u32, current: &Path) {
    if keep_days == 0 {
        return;
    }
    // Compare elapsed durations to support even out-of-range legacy retention periods.
    let retention = Duration::from_secs(u64::from(keep_days) * 86_400);
    let now = SystemTime::now();
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path == current || !entry.file_name().to_str().is_some_and(is_auto_backup_name) {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        let Ok(modified) = metadata.modified() else {
            continue;
        };
        if !metadata.is_file()
            || !now
                .duration_since(modified)
                .is_ok_and(|age| age > retention)
        {
            continue;
        }
        match fs::remove_file(&path) {
            Ok(()) => tracing::info!(target: "backup", "Removed old backup: {}", path.display()),
            Err(error) => {
                tracing::warn!(target: "backup", %error, "Failed to remove old backup: {}", path.display())
            }
        }
    }
}

async fn run_if_due(app_data: &Path) -> Result<(), KokoroError> {
    // Check the schedule inside the same lock as the export and timestamp.
    let _guard = AUTO_BACKUP_LOCK.lock().await;
    let config = load_config(app_data);
    if !config.enabled || config.backup_dir.trim().is_empty() {
        return Ok(());
    }
    let last = match fs::read_to_string(app_data.join(LAST_BACKUP_FILE)) {
        Ok(value) => value.trim().parse::<i64>().ok(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    if let Some(last) = last {
        let elapsed = chrono::Utc::now().timestamp().saturating_sub(last);
        let interval = i64::from(config.interval_days.max(1)) * 86_400;
        if (0..interval).contains(&elapsed) {
            return Ok(());
        }
    }
    write_and_rotate(app_data, &config).await?;
    Ok(())
}

/// 由 heartbeat 调用：检查是否需要执行自动备份
pub async fn check_and_run(app_handle: &AppHandle) {
    let Ok(_backup) = admit_backup_operation(app_handle, "scheduled-auto-backup") else {
        return;
    };
    let Ok(app_data) = app_data_dir(app_handle) else {
        return;
    };
    if let Err(error) = run_if_due(&app_data).await {
        tracing::error!(target: "backup", %error, "Automatic backup failed");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::{sqlite::SqliteConnectOptions, Connection, SqliteConnection};

    fn scheduled_backup(root: &Path) -> (PathBuf, PathBuf) {
        let app_data = root.join("app-data");
        let backups = root.join("backups");
        fs::create_dir(&backups).unwrap();
        save_config_to_disk(
            &app_data,
            &AutoBackupConfig {
                enabled: true,
                backup_dir: backups.to_string_lossy().into_owned(),
                interval_days: 0,
                auto_cleanup: true,
                keep_days: 1,
            },
        )
        .unwrap();
        (app_data, backups)
    }

    fn expired_file(directory: &Path, name: &str) -> PathBuf {
        let path = directory.join(name);
        fs::write(&path, b"previous backup").unwrap();
        filetime::set_file_mtime(&path, filetime::FileTime::from_unix_time(1, 0)).unwrap();
        path
    }

    #[tokio::test]
    async fn missing_or_unusable_database_preserves_history_and_schedule() {
        let temp = tempfile::tempdir().unwrap();
        let (app_data, backups) = scheduled_backup(temp.path());
        let previous = expired_file(&backups, "kokoro-auto-20240101_120000.kokoro");
        let marker = app_data.join(LAST_BACKUP_FILE);
        fs::write(&marker, "1").unwrap();
        let database = app_data.join("kokoro.db");
        for data in [None, Some(b"".as_slice()), Some(b"broken".as_slice())] {
            if let Some(bytes) = data {
                fs::write(&database, bytes).unwrap();
            }
            assert!(run_if_due(&app_data).await.is_err());
            assert_eq!(fs::read(&previous).unwrap(), b"previous backup");
            assert_eq!(fs::read_to_string(&marker).unwrap(), "1");
            assert_eq!(fs::read_dir(&backups).unwrap().count(), 1);
        }
    }

    #[tokio::test]
    async fn concurrent_heartbeats_write_once_and_explicit_backups_get_distinct_files() {
        let temp = tempfile::tempdir().unwrap();
        let (app_data, backups) = scheduled_backup(temp.path());
        let previous = expired_file(&backups, "kokoro-auto-20240101_120000.kokoro");
        let mut db = SqliteConnection::connect_with(
            &SqliteConnectOptions::new()
                .filename(app_data.join("kokoro.db"))
                .create_if_missing(true),
        )
        .await
        .unwrap();
        sqlx::raw_sql(include_str!("../../migrations/0001_initial_schema.sql"))
            .execute(&mut db)
            .await
            .unwrap();
        db.close().await.unwrap();
        fs::write(app_data.join(LAST_BACKUP_FILE), i64::MIN.to_string()).unwrap();
        tokio::try_join!(run_if_due(&app_data), run_if_due(&app_data)).unwrap();
        assert!(!previous.exists());
        assert_eq!(fs::read_dir(&backups).unwrap().count(), 1);
        let timestamp = fs::read_to_string(app_data.join(LAST_BACKUP_FILE)).unwrap();
        assert!(timestamp.parse::<i64>().unwrap() > 0);

        let config = load_config(&app_data);
        let (first, second) =
            tokio::try_join!(do_backup(&app_data, &config), do_backup(&app_data, &config)).unwrap();
        assert_ne!(first, second);
        run_if_due(&app_data).await.unwrap();
        assert_eq!(fs::read_dir(&backups).unwrap().count(), 3);
        for entry in fs::read_dir(&backups).unwrap() {
            let path = entry.unwrap().path();
            assert!(is_auto_backup_name(
                path.file_name().unwrap().to_str().unwrap()
            ));
            let mut archive = zip::ZipArchive::new(fs::File::open(path).unwrap()).unwrap();
            assert!(archive.by_name("kokoro.db").unwrap().size() > 0);
        }
    }

    #[test]
    fn retention_recognizes_generated_names_and_handles_extreme_legacy_values() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let current = expired_file(dir, "kokoro-auto-20240101_120000.kokoro");
        let generated = expired_file(
            dir,
            &format!(
                "kokoro-auto-20240102_120000-{}.kokoro",
                uuid::Uuid::new_v4()
            ),
        );
        let personal = expired_file(dir, "kokoro-auto-personal.kokoro");
        let renamed = expired_file(dir, "kokoro-auto-20240102_120000-keep.kokoro");
        for days in [0, u32::MAX, 1_000_000] {
            cleanup_old_backups(dir, days, &current);
            assert!(generated.exists());
        }
        cleanup_old_backups(dir, 1, &current);
        assert!(!generated.exists());
        assert!(current.exists() && personal.exists() && renamed.exists());
    }

    #[test]
    fn auto_backup_config_recovers_the_saved_schedule_after_an_interrupted_write() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path();
        let settings = AutoBackupConfig {
            enabled: true,
            backup_dir: "saved-backups".into(),
            interval_days: 4,
            ..Default::default()
        };
        save_config_to_disk(app_data, &settings).unwrap();
        let path = config_path(app_data);
        std::fs::rename(&path, app_data.join(format!(".{CONFIG_FILE}.backup"))).unwrap();

        let restored = load_config(app_data);
        assert!(restored.enabled);
        assert_eq!(restored.backup_dir, settings.backup_dir);
        assert_eq!(restored.interval_days, 4);
        assert!(path.is_file());
    }
}
