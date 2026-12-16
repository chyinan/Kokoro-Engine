// pattern: Imperative Shell

use std::fs;
use std::path::{Path, PathBuf};
use tauri::Manager;

use crate::characters::instance_resource::parse_instance_avatar_request;
use crate::distribution::ALLOW_CUSTOM_LIVE2D;
use crate::live2d::BUILTIN_LIVE2D_MODEL_PATH;

const BUILTIN_MODEL_PREFIX: &str = "__builtin__/";

/// Handler for the `live2d://` custom protocol.
///
/// Serves imported models from `{app_data_dir}/live2d_models/` and builtin
/// models from bundled/dev `live2d/` assets so pixi-live2d-display can
/// resolve relative URLs (textures, moc3, motions) correctly.
///
/// URL pattern (Windows):      `http://live2d.localhost/{model_name}/runtime/file.ext`
/// URL pattern (macOS/Linux):  `live2d://localhost/{model_name}/runtime/file.ext`
/// Maps to: `{app_data_dir}/live2d_models/{model_name}/runtime/file.ext`
///
/// Both windows use the same profile directory as the desktop model store.
pub fn handle_live2d_request() -> impl Fn(
    tauri::UriSchemeContext<'_, tauri::Wry>,
    tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>>
       + Send
       + Sync
       + 'static {
    move |ctx, request| {
        let models_dir = match crate::utils::paths::try_app_data_dir() {
            Ok(app_data) => app_data.join("live2d_models"),
            Err(e) => {
                tracing::error!(target: "live2d", "[live2d protocol] Cannot resolve app data dir: {}", e);
                return tauri::http::Response::builder()
                    .status(500)
                    .body(b"Internal Server Error".to_vec())
                    .unwrap();
            }
        };
        let uri = request.uri();
        let path_str = percent_decode(uri.path());

        let clean_path = path_str.strip_prefix('/').unwrap_or(&path_str);
        if path_str.contains("..") || (!ALLOW_CUSTOM_LIVE2D && !is_hiyori_asset(clean_path)) {
            return tauri::http::Response::builder()
                .status(403)
                .body(b"Forbidden".to_vec())
                .unwrap();
        }

        let file_path = match resolve_live2d_file(ctx.app_handle(), &models_dir, clean_path) {
            Ok(Some(path)) => path,
            Ok(None) => {
                tracing::error!(
                    target: "live2d",
                    "[live2d protocol] 404 Not Found: {}",
                    clean_path
                );
                return tauri::http::Response::builder()
                    .status(404)
                    .body(format!("Not Found: {}", clean_path).into_bytes())
                    .unwrap();
            }
            Err(error) => {
                tracing::error!(
                    target: "live2d",
                    "[live2d protocol] Failed to resolve {}: {}",
                    clean_path,
                    error
                );
                return tauri::http::Response::builder()
                    .status(500)
                    .body(b"Internal Server Error".to_vec())
                    .unwrap();
            }
        };

        if !file_path.exists() || !file_path.is_file() {
            tracing::error!(
                target: "live2d",
                "[live2d protocol] 404 Not Found: {} (resolved to {:?})",
                clean_path,
                file_path
            );
            return tauri::http::Response::builder()
                .status(404)
                .body(format!("Not Found: {}", clean_path).into_bytes())
                .unwrap();
        }

        let mime_type = match file_path.extension().and_then(|e| e.to_str()) {
            Some("json") => "application/json",
            Some("moc3") => "application/octet-stream",
            Some("png") => "image/png",
            Some("jpg" | "jpeg") => "image/jpeg",
            Some("webp") => "image/webp",
            _ => "application/octet-stream",
        };

        match fs::read(&file_path) {
            Ok(content) => tauri::http::Response::builder()
                .header("Content-Type", mime_type)
                .header("Access-Control-Allow-Origin", "*")
                .body(content)
                .unwrap(),
            Err(e) => {
                tracing::error!(target: "live2d", "[live2d protocol] Read error for {:?}: {}", file_path, e);
                tauri::http::Response::builder()
                    .status(500)
                    .body(b"Internal Server Error".to_vec())
                    .unwrap()
            }
        }
    }
}

/// Serves managed character avatars from the app data directory.
pub fn handle_character_instance_resource_request() -> impl Fn(
    tauri::UriSchemeContext<'_, tauri::Wry>,
    tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>>
       + Send
       + Sync
       + 'static {
    move |_ctx, request| {
        let app_data = match crate::utils::paths::try_app_data_dir() {
            Ok(path) => path,
            Err(error) => {
                tracing::error!(target: "characters", "[avatar protocol] Cannot resolve app data dir: {}", error);
                return tauri::http::Response::builder()
                    .status(500)
                    .body(b"Internal Server Error".to_vec())
                    .unwrap();
            }
        };
        let uri = request.uri();
        if uri.host().is_none() {
            return tauri::http::Response::builder()
                .status(400)
                .body(b"Bad Request".to_vec())
                .unwrap();
        }
        let decoded_path = percent_decode(uri.path());
        let Some((instance_id, relative)) =
            parse_instance_avatar_request(uri.host(), &decoded_path)
        else {
            return tauri::http::Response::builder()
                .status(403)
                .body(b"Forbidden".to_vec())
                .unwrap();
        };

        let root = app_data.join("character-instance-resources");
        match fs::symlink_metadata(&root) {
            Ok(metadata) if is_filesystem_redirect(&metadata) || !metadata.is_dir() => {
                tracing::error!(target: "characters", "[avatar protocol] unsafe resource root: {}", root.display());
                return tauri::http::Response::builder()
                    .status(403)
                    .body(b"Forbidden".to_vec())
                    .unwrap();
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return tauri::http::Response::builder()
                    .status(404)
                    .body(b"Not Found".to_vec())
                    .unwrap();
            }
            Err(error) => {
                tracing::error!(target: "characters", "[avatar protocol] resource root metadata error: {}", error);
                return tauri::http::Response::builder()
                    .status(500)
                    .body(b"Internal Server Error".to_vec())
                    .unwrap();
            }
        }
        let candidate = root.join(instance_id).join(relative);
        if !candidate.exists() || !candidate.is_file() {
            return tauri::http::Response::builder()
                .status(404)
                .body(b"Not Found".to_vec())
                .unwrap();
        }
        if let Err(error) = ensure_within_root(&root, &candidate) {
            tracing::error!(target: "characters", "[avatar protocol] unsafe path: {}", error);
            return tauri::http::Response::builder()
                .status(403)
                .body(b"Forbidden".to_vec())
                .unwrap();
        }

        match fs::read(candidate) {
            Ok(content) => tauri::http::Response::builder()
                .header("Content-Type", "image/png")
                .header("Access-Control-Allow-Origin", "*")
                .header("Cache-Control", "no-store")
                .body(content)
                .unwrap(),
            Err(error) => {
                tracing::error!(target: "characters", "[avatar protocol] Read error: {}", error);
                tauri::http::Response::builder()
                    .status(500)
                    .body(b"Internal Server Error".to_vec())
                    .unwrap()
            }
        }
    }
}

/// Limit the fixed edition to the shipped model and the files it declares,
/// even if a different model is placed alongside it in the resources folder.
fn is_hiyori_asset(clean_path: &str) -> bool {
    use serde_json::Value;
    use std::collections::HashSet;
    use std::sync::LazyLock;

    static ASSETS: LazyLock<HashSet<String>> = LazyLock::new(|| {
        let model: Value = serde_json::from_str(include_str!(
            "../../../public/live2d/hiyori/hiyori_pro_t11.model3.json"
        ))
        .expect("bundled Hiyori manifest");
        let mut assets = HashSet::from([BUILTIN_LIVE2D_MODEL_PATH.to_owned()]);
        let mut pending = vec![&model["FileReferences"]];
        while let Some(value) = pending.pop() {
            match value {
                Value::Object(fields) => pending.extend(fields.values()),
                Value::Array(items) => pending.extend(items),
                Value::String(file) if file.contains('.') => {
                    assets.insert(format!("__builtin__/hiyori/{file}"));
                }
                _ => {}
            }
        }
        assets
    });
    ASSETS.contains(clean_path)
}

fn resolve_live2d_file(
    app_handle: &tauri::AppHandle,
    models_dir: &Path,
    clean_path: &str,
) -> Result<Option<PathBuf>, String> {
    if let Some(builtin_path) = clean_path.strip_prefix(BUILTIN_MODEL_PREFIX) {
        return resolve_builtin_live2d_file(app_handle, builtin_path);
    }

    let file_path = models_dir.join(clean_path);
    if !file_path.exists() {
        return Ok(None);
    }

    ensure_within_root(models_dir, &file_path)?;
    Ok(Some(file_path))
}

fn resolve_builtin_live2d_file(
    app_handle: &tauri::AppHandle,
    clean_path: &str,
) -> Result<Option<PathBuf>, String> {
    for root in builtin_live2d_roots(app_handle) {
        let candidate = root.join(clean_path);
        if !candidate.exists() {
            continue;
        }

        ensure_within_root(&root, &candidate)?;
        return Ok(Some(candidate));
    }

    Ok(None)
}

fn builtin_live2d_roots(app_handle: &tauri::AppHandle) -> Vec<PathBuf> {
    let mut roots = Vec::new();

    if let Ok(resource_dir) = app_handle.path().resource_dir() {
        roots.push(resource_dir.join("live2d"));
    }

    if !ALLOW_CUSTOM_LIVE2D {
        #[cfg(debug_assertions)]
        roots.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("../public/live2d"));
        return roots;
    }

    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd.join("public").join("live2d"));
        roots.push(cwd.join("dist").join("live2d"));

        if let Some(parent) = cwd.parent() {
            roots.push(parent.join("public").join("live2d"));
            roots.push(parent.join("dist").join("live2d"));
        }
    }

    roots
}

fn ensure_within_root(root: &Path, candidate: &Path) -> Result<(), String> {
    let canonical_root = root.canonicalize().map_err(|error| {
        format!(
            "Failed to canonicalize root '{}': {}",
            root.display(),
            error
        )
    })?;
    let canonical_candidate = candidate.canonicalize().map_err(|error| {
        format!(
            "Failed to canonicalize file '{}': {}",
            candidate.display(),
            error
        )
    })?;

    if canonical_candidate.starts_with(&canonical_root) {
        Ok(())
    } else {
        Err(format!(
            "Resolved path '{}' escapes root '{}'",
            canonical_candidate.display(),
            canonical_root.display()
        ))
    }
}

#[cfg(windows)]
fn is_filesystem_redirect(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_filesystem_redirect(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

/// Decode percent-encoded characters in a URL path.
fn percent_decode(s: &str) -> String {
    let mut result = Vec::new();
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(byte) =
                u8::from_str_radix(std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or(""), 16)
            {
                result.push(byte);
                i += 3;
                continue;
            }
        }
        result.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&result).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_model_protocol_serves_only_the_bundled_hiyori_assets() {
        for file in [
            BUILTIN_LIVE2D_MODEL_PATH,
            "__builtin__/hiyori/hiyori_pro_t11.moc3",
            "__builtin__/hiyori/motion/hiyori_m10.motion3.json",
            "__builtin__/hiyori/hiyori_pro_t11.2048/texture_01.png",
        ] {
            assert!(is_hiyori_asset(file), "{file}");
        }
        for file in [
            "user/avatar.model3.json",
            "__builtin__/haru/haru_greeter_t03.model3.json",
            "__builtin__/hiyori/other.model3.json",
            "__builtin__/hiyori/motion/custom.motion3.json",
        ] {
            assert!(!is_hiyori_asset(file), "{file}");
        }
    }
}
