//! Resolve the shipped dynamic runtime before any model initializes.
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[cfg(target_os = "windows")]
const LIBRARY_NAME: &str = "onnxruntime.dll";
#[cfg(any(target_os = "macos", target_os = "ios"))]
const LIBRARY_NAME: &str = "libonnxruntime.dylib";
#[cfg(any(target_os = "linux", target_os = "android"))]
const LIBRARY_NAME: &str = "libonnxruntime.so";

fn bundled_library(
    resources: Option<&Path>,
    executable_dir: Option<&Path>,
    working_dir: Option<&Path>,
) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    let framework = executable_dir
        .filter(|dir| dir.ends_with("Contents/MacOS"))
        .and_then(Path::parent)
        .map(|contents| contents.join("Frameworks").join(LIBRARY_NAME));
    #[cfg(not(target_os = "macos"))]
    let framework: Option<PathBuf> = None;

    [
        framework,
        resources.map(|root| root.join("runtime").join(LIBRARY_NAME)),
        resources.map(|root| root.join(LIBRARY_NAME)),
        executable_dir.map(|root| root.join(LIBRARY_NAME)),
        working_dir.map(|root| root.join(LIBRARY_NAME)),
    ]
    .into_iter()
    .flatten()
    .find(|candidate| {
        candidate
            .metadata()
            .is_ok_and(|metadata| metadata.is_file() && metadata.len() > 0)
    })
}

static BUNDLED_RUNTIME: OnceLock<PathBuf> = OnceLock::new();

pub(crate) fn configure_bundled(resources: Option<&Path>) {
    let explicit = std::env::var_os("ORT_DYLIB_PATH").is_some_and(|path| !path.is_empty());
    if !explicit {
        let executable = std::env::current_exe().ok();
        let working_dir = std::env::current_dir().ok();
        if let Some(path) = bundled_library(
            resources,
            executable.as_deref().and_then(Path::parent),
            working_dir.as_deref(),
        ) {
            tracing::info!(target: "tools", "Using bundled ONNX Runtime: {}", path.display());
            let _ = BUNDLED_RUNTIME.set(path);
        }
    }
    // Tauri's setup has already created other threads. Do not change the
    // process environment here. Register the selected library with ort's
    // process-global loader instead, so moderation and speech alignment also
    // resolve it, without constructing any models during startup.
    #[cfg(not(test))]
    if explicit || BUNDLED_RUNTIME.get().is_some() {
        if let Err(error) = ensure_available() {
            tracing::warn!(target: "tools", %error, "Could not preload ONNX Runtime");
        }
    }
}

// ort 2.0.0-rc.11 can mark its internal OnceLock complete even when the
// dynamic library failed to load. Never retry the native loader in this process
// after an error; callers can safely retry after repairing the installation
// and restarting Kokoro.
fn cached_load(
    cache: &OnceLock<Result<(), String>>,
    load: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    cache.get_or_init(load).clone()
}

#[cfg(not(test))]
pub(crate) fn ensure_available() -> anyhow::Result<()> {
    static LOAD_RESULT: OnceLock<Result<(), String>> = OnceLock::new();
    cached_load(&LOAD_RESULT, || {
        let path = std::env::var_os("ORT_DYLIB_PATH")
            .filter(|path| !path.is_empty())
            .map(PathBuf::from)
            .or_else(|| BUNDLED_RUNTIME.get().cloned())
            .unwrap_or_else(|| PathBuf::from(LIBRARY_NAME));
        // init_from loads the dynamic library fallibly; do not commit a
        // different global environment or construct a model here.
        ort::init_from(&path).map(|_| ()).map_err(|error| {
            let message = format!(
                "ONNX Runtime unavailable ({}): {}. Repair or reinstall Kokoro Engine, then restart it.",
                path.display(),
                error
            );
            tracing::error!(target: "tools", %message);
            message
        })
    })
    .map_err(anyhow::Error::msg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_load_failure_is_cached_instead_of_retried() {
        let cache = OnceLock::new();
        let error = "missing native runtime".to_string();
        assert_eq!(
            cached_load(&cache, || Err(error.clone())),
            Err(error.clone())
        );
        assert_eq!(
            cached_load(&cache, || panic!("failed native load must not be retried")),
            Err(error),
        );
    }

    #[test]
    fn installed_resource_precedes_development_working_directory() {
        let root = tempfile::tempdir().unwrap();
        let resources = root.path().join("resources");
        let app = root.path().join("binary");
        let cwd = root.path().join("working-directory");
        for directory in [&resources.join("runtime"), &app, &cwd] {
            std::fs::create_dir_all(directory).unwrap();
            std::fs::write(directory.join(LIBRARY_NAME), "fixture").unwrap();
        }
        assert_eq!(
            bundled_library(Some(&resources), Some(&app), Some(&cwd)),
            Some(resources.join("runtime").join(LIBRARY_NAME)),
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn installed_framework_precedes_development_fallbacks() {
        let root = tempfile::tempdir().unwrap();
        let contents = root.path().join("Kokoro Engine.app/Contents");
        let framework = contents.join("Frameworks");
        let executable = contents.join("MacOS");
        let resources = contents.join("Resources");
        let cwd = root.path().join("working-directory");

        for directory in [&framework, &executable, &resources, &cwd] {
            std::fs::create_dir_all(directory).unwrap();
            std::fs::write(directory.join(LIBRARY_NAME), "fixture").unwrap();
        }
        assert_eq!(
            bundled_library(Some(&resources), Some(&executable), Some(&cwd)),
            Some(framework.join(LIBRARY_NAME)),
        );
        std::fs::remove_file(framework.join(LIBRARY_NAME)).unwrap();
        assert_eq!(
            bundled_library(Some(&resources), Some(&executable), Some(&cwd)),
            Some(resources.join(LIBRARY_NAME)),
        );
    }

    #[test]
    fn skips_empty_packaged_file_and_preserves_existing_layouts() {
        let root = tempfile::tempdir().unwrap();
        let resources = root.path().join("resources");
        let app = root.path().join("binary");
        for directory in [&resources.join("runtime"), &app] {
            std::fs::create_dir_all(directory).unwrap();
        }
        std::fs::write(resources.join("runtime").join(LIBRARY_NAME), "").unwrap();
        let next_to_exe = app.join(LIBRARY_NAME);
        std::fs::write(&next_to_exe, "fixture").unwrap();
        assert_eq!(
            bundled_library(Some(&resources), Some(&app), None),
            Some(next_to_exe),
        );
        assert_eq!(bundled_library(Some(&resources), None, None), None);
    }
}
