//! STT only: absence is different from unverifiable recording-destination settings.
//! Hold the existing path lock across classification and writes; never silently
//! replace a damaged file when opening settings or saving an already-open draft.
use super::{
    config_is_being_restored, get_config_path_lock, read_or_recover_locked, save_json_config_locked,
};
use crate::{
    error::KokoroError,
    stt::config::{SttConfig, SttProviderConfig},
};
use std::{fs, io, path::Path};

fn genuinely_new(path: &Path) -> bool {
    let Some(file) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    // When the parent never existed either, a first save creates it. A dangling
    // parent link or an unreadable existing parent isn't proof of freshness.
    let entries = match fs::read_dir(parent) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return fs::symlink_metadata(parent).is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
        }
        Err(_) => return false,
    };
    let direct = format!("{file}.backup");
    let dot = format!(".{file}.backup");
    let prefix = format!(".{file}.");
    for entry in entries {
        let Ok(entry) = entry else {
            return false;
        };
        let filename = entry.file_name();
        let n = filename.to_string_lossy();
        // Include unreadable and dangling entries. No unrelated file is opened.
        if n == file
            || n == direct
            || n == dot
            || (n.starts_with(&prefix) && n.ends_with(".backup"))
        {
            return false;
        }
    }
    true
}

// Only persisted files must identify the available routes. Keep the public
// SttConfig/IPC defaults unchanged, including the historical active id.
#[derive(serde::Deserialize)]
struct SavedStt {
    providers: Vec<SttProviderConfig>,
    #[serde(flatten)]
    settings: SttConfig,
}

const RECOVERY_ERROR: &str = "Speech input is paused: STT settings could not be read or recovered. Restore stt_config.json from a known-good backup and restart Kokoro. The unreadable settings have not been replaced.";

fn checked_locked(path: &Path) -> Result<SttConfig, KokoroError> {
    match read_or_recover_locked::<SavedStt>(path, "STT") {
        Ok(saved) => Ok(SttConfig {
            providers: saved.providers,
            ..saved.settings
        }),
        Err(error) if error.kind() == io::ErrorKind::NotFound && genuinely_new(path) => {
            Ok(SttConfig::default())
        }
        Err(_) => Err(KokoroError::Config(RECOVERY_ERROR.into())),
    }
}

pub(crate) fn load(path: &Path) -> Result<SttConfig, KokoroError> {
    let lock = get_config_path_lock(path);
    let frozen = lock
        .lock()
        .map_err(|_| KokoroError::Config("Speech settings are unavailable.".into()))?;
    if *frozen {
        return Err(config_is_being_restored());
    }
    checked_locked(path)
}

pub(crate) fn save(path: &Path, config: &SttConfig) -> Result<(), KokoroError> {
    let lock = get_config_path_lock(path);
    let frozen = lock
        .lock()
        .map_err(|_| KokoroError::Config("Speech settings are unavailable.".into()))?;
    if *frozen {
        return Err(config_is_being_restored());
    }
    checked_locked(path)?;
    save_json_config_locked(path, config, "STT")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ConfigWriteFreeze;
    #[test]
    fn restore_freeze_takes_precedence_over_an_apparently_empty_directory() {
        let t = tempfile::tempdir().unwrap();
        let f = t.path().join("stt_config.json");
        let freeze = ConfigWriteFreeze::begin([f.clone()]).unwrap();
        assert!(load(&f).is_err());
        assert!(save(&f, &SttConfig::default()).is_err());
        assert!(!f.exists());
        drop(freeze);
        assert!(load(&f).is_ok());
    }
    #[test]
    fn existing_nonfile_and_failed_write_after_lock_wait_preserve_storage() {
        use std::sync::mpsc;
        use std::time::Duration;
        let t = tempfile::tempdir().unwrap();
        let f = t.path().join("stt_config.json");
        fs::create_dir(&f).unwrap();
        assert!(load(&f).is_err());
        assert!(save(&f, &SttConfig::default()).is_err());
        assert!(f.is_dir());
        fs::remove_dir(&f).unwrap();
        let lock = get_config_path_lock(&f);
        let guard = lock.lock().unwrap();
        std::thread::scope(|s| {
            let (go, started) = mpsc::sync_channel(0);
            let (tx, rx) = mpsc::channel();
            let f2 = f.clone();
            s.spawn(move || {
                go.send(()).unwrap();
                tx.send(save(&f2, &SttConfig::default()).is_err()).unwrap();
            });
            started.recv_timeout(Duration::from_secs(2)).unwrap();
            assert!(rx.try_recv().is_err());
            fs::write(&f, b"damaged during wait").unwrap();
            drop(guard);
            assert!(rx.recv_timeout(Duration::from_secs(2)).unwrap());
        });
        assert_eq!(fs::read(f).unwrap(), b"damaged during wait");
    }
}

#[cfg(test)]
mod recovery;
