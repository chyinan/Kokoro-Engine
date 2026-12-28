//! Shared, content-addressed library of self-contained VRM avatars.
mod format;

use crate::error::{KokoroError, KokoroResult};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::fs::{self, File, Metadata};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub(crate) const MAX_MODEL_BYTES: u64 = 256 * 1024 * 1024;
const MAX_INFO_BYTES: u64 = 4096;
pub(crate) const MODEL_FILE: &str = "model.vrm";
const INFO_FILE: &str = "info.json";
static LIBRARY_WRITE: Mutex<()> = Mutex::new(());

// This avatar ships in the executable. Its ID matches any previously imported
// copy, so existing profiles and backups keep pointing at the same model.
pub(crate) const DEFAULT_MODEL_ID: &str = env!("KOKORO_DEFAULT_VRM_ID");
// Display name only. The upstream metadata and the embedded bytes stay intact.
pub(crate) const DEFAULT_MODEL_NAME: &str = "Tsumugi";
#[cfg(not(omit_default_vrm))]
static DEFAULT_MODEL: &[u8] = include_bytes!("../resources/vrm/AvatarSample_A_Kokoro.vrm");
#[cfg(omit_default_vrm)]
static DEFAULT_MODEL: &[u8] = &[];

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, specta::Type)]
pub struct VrmModelInfo {
    pub id: String,
    pub name: String,
    pub version: String,
    // A user library entry cannot declare itself built-in via its info.json.
    #[serde(skip_deserializing, skip_serializing_if = "std::ops::Not::not")]
    pub built_in: bool,
}

fn default_model_info() -> VrmModelInfo {
    VrmModelInfo {
        id: DEFAULT_MODEL_ID.to_owned(),
        name: DEFAULT_MODEL_NAME.to_owned(),
        version: "0.0".to_owned(),
        built_in: true,
    }
}

pub(crate) fn is_valid_model_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn invalid(message: &str) -> KokoroError {
    KokoroError::Validation(message.to_owned())
}

fn redirected(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

fn checked_directory(path: &Path) -> KokoroResult<PathBuf> {
    let metadata = fs::symlink_metadata(path)?;
    if redirected(&metadata) || !metadata.is_dir() {
        return Err(invalid("Invalid VRM library directory"));
    }
    Ok(path.canonicalize()?)
}

fn child_directory(parent: &Path, name: &str) -> KokoroResult<PathBuf> {
    let path = parent.join(name);
    if checked_directory(&path)? != path {
        return Err(invalid("VRM directory is outside its parent"));
    }
    Ok(path)
}

fn library(app_data: &Path) -> KokoroResult<PathBuf> {
    child_directory(&checked_directory(app_data)?, "vrm_models")
}

fn model_directory(app_data: &Path, id: &str) -> KokoroResult<PathBuf> {
    if !is_valid_model_id(id) {
        return Err(invalid("Invalid VRM model ID"));
    }
    child_directory(&library(app_data)?, id)
}

fn regular_file(path: &Path, limit: u64) -> KokoroResult<Metadata> {
    let metadata = fs::symlink_metadata(path)?;
    if redirected(&metadata) || !metadata.is_file() || !(1..=limit).contains(&metadata.len()) {
        return Err(invalid("Invalid or oversized VRM file"));
    }
    Ok(metadata)
}

fn read_bounded(path: &Path, limit: u64) -> KokoroResult<Vec<u8>> {
    let metadata = regular_file(path, limit)?;
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    let opened = file.metadata()?;
    if !opened.is_file() || redirected(&opened) || opened.len() != metadata.len() {
        return Err(invalid("VRM file changed while opening"));
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != metadata.len() {
        return Err(invalid("VRM file changed while reading"));
    }
    Ok(bytes)
}

fn read_info(directory: &Path, id: &str) -> KokoroResult<VrmModelInfo> {
    let bytes = read_bounded(&directory.join(INFO_FILE), MAX_INFO_BYTES)?;
    let info: VrmModelInfo = serde_json::from_slice(&bytes)?;
    if info.id != id || info.name.trim().is_empty() {
        return Err(invalid("Inconsistent VRM model metadata"));
    }
    Ok(info)
}

fn model_id(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Check packaged bytes with the same parser/limit as a manual import before
/// the catalog publishes them. The content ID is never interpreted as a path.
pub(crate) fn verify_packaged_model(path: &Path, expected: &str) -> KokoroResult<()> {
    let bytes = read_bounded(path, MAX_MODEL_BYTES)?;
    check_expected_model(&bytes, Some(expected))?;
    format::inspect(&bytes)?;
    Ok(())
}

fn check_expected_model(bytes: &[u8], expected: Option<&str>) -> KokoroResult<String> {
    let id = model_id(bytes);
    if expected.is_some_and(|expected| expected != id) {
        return Err(invalid("model.vrm does not match runtime.vrm_model"));
    }
    Ok(id)
}

pub(crate) fn import_model(app_data: &Path, path: &Path) -> KokoroResult<VrmModelInfo> {
    import_model_matching(app_data, path, None)
}

pub(crate) fn import_model_matching(
    app_data: &Path, path: &Path, expected: Option<&str>,
) -> KokoroResult<VrmModelInfo> {
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("vrm"))
    {
        return Err(invalid("Select a .vrm file"));
    }
    let bytes = read_bounded(path, MAX_MODEL_BYTES)?;
    let id = check_expected_model(&bytes, expected)?;
    if !cfg!(omit_default_vrm) && bytes == DEFAULT_MODEL {
        return Ok(default_model_info());
    }
    if cfg!(omit_default_vrm) && id == DEFAULT_MODEL_ID {
        return Err(invalid("vrm_model_built_in"));
    }
    let (title, version) = format::inspect(&bytes)?;
    let name = title
        .as_deref()
        .or_else(|| path.file_stem()?.to_str())
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("VRM")
        .chars()
        .take(128)
        .collect();
    let info = VrmModelInfo {
        id,
        name,
        version,
        built_in: false,
    };

    fs::create_dir_all(app_data)?;
    fs::create_dir_all(checked_directory(app_data)?.join("vrm_models"))?;
    let root = library(app_data)?;
    let target = root.join(&info.id);
    let guard = LIBRARY_WRITE.lock().unwrap_or_else(|e| e.into_inner());
    if target.try_exists()? {
        let directory = model_directory(app_data, &info.id)?;
        let installed = read_info(&directory, &info.id)?;
        let file = directory.join(MODEL_FILE);
        if file.try_exists()? {
            // A renamed copy keeps the existing display name. Verify the
            // installed payload outside the write lock before reusing it.
            drop(guard);
            drop(bytes);
            read_model(app_data, &info.id)?;
        } else {
            // Repair an incomplete entry without replacing unrelated files.
            let mut staging = tempfile::NamedTempFile::new_in(&root)?;
            staging.write_all(&bytes)?;
            staging.as_file().sync_all()?;
            if model_directory(app_data, &info.id)? != directory {
                return Err(invalid("VRM directory changed while repairing"));
            }
            staging
                .persist_noclobber(file)
                .map_err(|error| error.error)?;
        }
        return Ok(installed);
    }

    // Stage both files on the destination volume and publish them together.
    let staging = tempfile::tempdir_in(&root)?;
    for (file, contents) in [
        (MODEL_FILE, bytes.as_slice()),
        (INFO_FILE, serde_json::to_vec(&info)?.as_slice()),
    ] {
        let mut output = File::create_new(staging.path().join(file))?;
        output.write_all(contents)?;
        output.sync_all()?;
    }
    if library(app_data)? != root || checked_directory(staging.path())?.parent() != Some(&root) {
        return Err(invalid("VRM library changed while importing"));
    }
    fs::rename(staging.path(), target)?;
    Ok(info)
}

pub(crate) fn list_models(app_data: &Path) -> KokoroResult<Vec<VrmModelInfo>> {
    let mut models = Vec::new();
    if !cfg!(omit_default_vrm) {
        models.push(default_model_info());
    }
    let builtin_count = models.len();
    if !app_data.join("vrm_models").try_exists()? {
        return Ok(models);
    }
    let root = library(app_data)?;
    for entry in fs::read_dir(&root)? {
        let name = entry?.file_name();
        let Some(id) = name.to_str().filter(|id| is_valid_model_id(id)) else {
            continue;
        };
        if builtin_count > 0 && id == DEFAULT_MODEL_ID {
            continue;
        }
        // Ignore staging folders and isolate broken entries. Opening settings
        // only reads the small metadata file, never the model's binary payload.
        match child_directory(&root, id).and_then(|dir| {
            regular_file(&dir.join(MODEL_FILE), MAX_MODEL_BYTES)?;
            read_info(&dir, id)
        }) {
            Ok(info) => models.push(info),
            Err(error) => tracing::warn!(target: "vrm", %id, %error, "Skipping unavailable avatar"),
        }
    }
    models[builtin_count..].sort_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
    Ok(models)
}

pub(crate) fn read_model(app_data: &Path, id: &str) -> KokoroResult<Cow<'static, [u8]>> {
    if !cfg!(omit_default_vrm) && id == DEFAULT_MODEL_ID {
        return Ok(Cow::Borrowed(DEFAULT_MODEL));
    }
    let path = model_directory(app_data, id)?.join(MODEL_FILE);
    let bytes = read_bounded(&path, MAX_MODEL_BYTES)?;
    if model_id(&bytes) != id {
        return Err(invalid("VRM model does not match its content ID"));
    }
    format::inspect(&bytes)?;
    Ok(Cow::Owned(bytes))
}

pub(crate) fn delete_model(app_data: &Path, id: &str) -> KokoroResult<()> {
    if id == DEFAULT_MODEL_ID {
        return Err(invalid("vrm_model_built_in"));
    }
    let _guard = LIBRARY_WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let directory = model_directory(app_data, id)?;
    read_info(&directory, id)?;
    regular_file(&directory.join(MODEL_FILE), MAX_MODEL_BYTES)?;
    if fs::read_dir(&directory)?.count() != 2 {
        return Err(invalid("Unexpected files in VRM model directory"));
    }
    // Remove only the two known files. The user's original model is external.
    fs::remove_file(directory.join(MODEL_FILE))?;
    fs::remove_file(directory.join(INFO_FILE))?;
    fs::remove_dir(directory)?;
    Ok(())
}

#[cfg(test)]
mod tests;
