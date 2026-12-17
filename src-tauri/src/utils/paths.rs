use crate::error::KokoroError;
use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};

// This is the profile used by existing installations. Both release channels
// must resolve it independently of their branding and packaging identifiers.
const PROFILE_DIRECTORY: &str = "com.chyin.kokoro";

/// Keep production path semantics; permit an explicit isolated root in debug
/// acceptance runs, where APPDATA does not override Windows Known Folder APIs.
pub fn data_dir() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(root) = std::env::var_os("KOKORO_TEST_DATA_ROOT") {
        let root = PathBuf::from(root);
        assert!(root.is_absolute(), "KOKORO_TEST_DATA_ROOT must be absolute");
        return Some(root);
    }
    dirs_next::data_dir()
}

fn resolve_app_data_dir() -> io::Result<PathBuf> {
    data_dir()
        .map(|root| root.join(PROFILE_DIRECTORY))
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "missing user data directory"))
}

pub(crate) fn try_app_data_dir() -> Result<PathBuf, KokoroError> {
    resolve_app_data_dir().map_err(KokoroError::from)
}

/// Keep the legacy fallback for callers outside desktop startup. The desktop
/// must successfully resolve and lock the profile before any service starts.
pub(crate) fn app_data_dir() -> PathBuf {
    resolve_app_data_dir().unwrap_or_else(|_| PathBuf::from(".").join(PROFILE_DIRECTORY))
}

pub(crate) fn lock_app_data_dir() -> io::Result<File> {
    lock_profile(&resolve_app_data_dir()?)
}

fn lock_profile(directory: &Path) -> io::Result<File> {
    fs::create_dir_all(directory)?;
    // Only the open handle owns the OS lock. Leave the file in place so every
    // contender opens the same file, even after an abrupt process exit.
    let lock = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join(".profile.lock"))?;
    lock.try_lock()?;
    Ok(lock)
}

/// The mod manager and the mod:// handler must serve the same directory.
pub(crate) fn mods_dir() -> PathBuf {
    if cfg!(feature = "steam") {
        return app_data_dir().join("steam-mods");
    }
    #[cfg(debug_assertions)]
    for path in [PathBuf::from("mods"), PathBuf::from("../mods")] {
        if path.is_dir() {
            return path;
        }
    }
    app_data_dir().join("mods")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn production_fallback_keeps_known_folder_semantics() {
        if std::env::var_os("KOKORO_TEST_DATA_ROOT").is_none() {
            assert_eq!(super::data_dir(), dirs_next::data_dir());
        }
    }

    #[test]
    fn both_channels_use_the_existing_profile() {
        if let Some(root) = data_dir() {
            assert_eq!(app_data_dir(), root.join("com.chyin.kokoro"));
            assert_eq!(try_app_data_dir().unwrap(), app_data_dir());
        }
    }

    #[test]
    fn profile_lock_allows_independent_roots_and_preserves_existing_data() {
        let root = tempfile::tempdir().unwrap();
        let profile = root.path().join("profile");
        fs::create_dir(&profile).unwrap();
        fs::write(profile.join("kokoro.db"), "existing").unwrap();
        let _first = lock_profile(&profile).unwrap();
        let _second = lock_profile(&root.path().join("other")).unwrap();
        assert_eq!(fs::read(profile.join("kokoro.db")).unwrap(), b"existing");
    }

    #[test]
    fn profile_lock_is_exclusive_across_processes_and_released_on_exit() {
        const CHILD_DIRECTORY: &str = "KOKORO_PROFILE_LOCK_TEST_DIRECTORY";
        const BUSY: i32 = 42;
        if let Some(directory) = std::env::var_os(CHILD_DIRECTORY) {
            match lock_profile(Path::new(&directory)) {
                // Simulate an abrupt exit without running the handle's destructor.
                Ok(_lock) => std::process::exit(0),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => std::process::exit(BUSY),
                Err(error) => panic!("profile lock failed: {error}"),
            }
        }

        let directory = tempfile::tempdir().unwrap();
        let probe = || {
            std::process::Command::new(std::env::current_exe().unwrap())
                .arg("--exact")
                .arg("utils::paths::tests::profile_lock_is_exclusive_across_processes_and_released_on_exit")
                .env(CHILD_DIRECTORY, directory.path())
                .status()
                .unwrap()
                .code()
        };
        let first = lock_profile(directory.path()).unwrap();
        assert_eq!(probe(), Some(BUSY));
        drop(first);
        assert_eq!(probe(), Some(0));
        lock_profile(directory.path()).unwrap();
    }
}
