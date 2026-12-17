use super::{
    ensure_profile_for_model, load_saved_model_profile, normalize_relative_model_path,
    profile_path_for_model, require_custom_live2d, save_model_profile, Live2dStore,
};
use crate::distribution::ALLOW_CUSTOM_LIVE2D;
use crate::error::KokoroError;
use serde::Serialize;
use std::fs;
use std::io;
use std::io::Write;
use std::path::{Path, PathBuf};
use tempfile::TempDir;
use zip::write::SimpleFileOptions;

#[derive(Debug, Serialize, specta::Type)]
pub struct Live2dModelInfo {
    /// Human-friendly name (top-level folder name)
    pub name: String,
    /// Relative path to the .model3.json (used for protocol URL)
    pub path: String,
}

impl Live2dStore {
    /// Extract a Live2D character zip package and return the path to the .model3.json file.
    ///
    /// Official Live2D packages have a structure like:
    /// ```text
    /// character_name/
    /// ├── runtime/
    /// │   ├── *.model3.json   ← entry point we need
    /// │   ├── *.moc3
    /// │   ├── *.physics3.json
    /// │   ├── textures/
    /// │   └── motion/
    /// └── (editor files, ReadMe, etc.)
    /// ```
    ///
    /// Extract outside the visible library so failed imports leave no partial model.
    pub(crate) fn import_zip(&self, zip_path: String) -> Result<String, KokoroError> {
        require_custom_live2d().map_err(KokoroError::Validation)?;
        let file = fs::File::open(zip_path).map_err(|error| match error.kind() {
            io::ErrorKind::NotFound => KokoroError::NotFound("Zip file does not exist".into()),
            _ => error.into(),
        })?;
        let mut archive = zip::ZipArchive::new(file)?;
        let workspace = self.import_workspace()?;
        let extracted = workspace.path().join("extracted");

        for i in 0..archive.len() {
            let mut entry = archive.by_index(i)?;
            let Some(path) = entry.enclosed_name() else {
                continue;
            };
            let outpath = extracted.join(path);
            if entry.is_dir() {
                fs::create_dir_all(outpath)?;
            } else {
                if let Some(parent) = outpath.parent() {
                    fs::create_dir_all(parent)?;
                }
                let mut outfile = fs::File::create(&outpath)?;
                io::copy(&mut entry, &mut outfile)?;
            }
        }
        drop(archive);

        let model_json = find_model3_json(&extracted).ok_or_else(|| {
            KokoroError::NotFound("No .model3.json file found in the zip archive".into())
        })?;
        self.install_import(workspace, &model_json, Some(&extracted))
    }

    /// Import the selected entry point, even if the same folder has other models.
    pub(crate) fn import_folder(&self, model_json_path: String) -> Result<String, KokoroError> {
        require_custom_live2d().map_err(KokoroError::Validation)?;
        let model_json = Path::new(&model_json_path);
        if !model_json.is_file() || !model_json_path.ends_with(".model3.json") {
            return Err(KokoroError::NotFound(
                "model3.json file does not exist".into(),
            ));
        }
        self.install_import(self.import_workspace()?, model_json, None)
    }

    fn import_workspace(&self) -> Result<TempDir, KokoroError> {
        fs::create_dir_all(&self.app_data)?;
        Ok(tempfile::Builder::new()
            .prefix("live2d_import_")
            .tempdir_in(&self.app_data)?)
    }

    fn install_import(
        &self,
        workspace: TempDir,
        model_json: &Path,
        extracted: Option<&Path>,
    ) -> Result<String, KokoroError> {
        let root = find_model_root(model_json, extracted).ok_or_else(|| {
            KokoroError::NotFound(
                "Cannot find model root directory (no .moc3 file found near .model3.json)".into(),
            )
        })?;
        // Nested ZIP packages keep their directory name. Flat archives and
        // folder imports use the selected model's filename as before.
        let name = match extracted {
            Some(base) if root != base => root
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or_else(|| KokoroError::Validation("Invalid model folder name".into()))?
                .to_owned(),
            _ => model_folder_name_from_model_json(model_json).map_err(KokoroError::Validation)?,
        };
        let name = normalize_model_folder_name(&name).map_err(KokoroError::Validation)?;
        let entry = model_json
            .strip_prefix(&root)
            .map_err(|error| KokoroError::Validation(error.to_string()))?;
        let relative = Path::new(&name)
            .join(entry)
            .to_string_lossy()
            .replace('\\', "/");
        let pending = workspace.path().join("pending");
        let staged = pending.join(&name);
        fs::create_dir(&pending)?;
        if extracted.is_some() {
            fs::rename(root, &staged)?;
        } else {
            if workspace
                .path()
                .canonicalize()?
                .starts_with(root.canonicalize()?)
            {
                return Err(KokoroError::Validation(
                    "The model folder contains the import workspace".into(),
                ));
            }
            copy_dir_recursive(&root, &staged)?;
        }

        // Multiple windows can finish unrelated extractions concurrently.
        // Serialize the final read/replace so a second import never races rollback.
        static INSTALL: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _install = INSTALL
            .lock()
            .map_err(|_| KokoroError::Internal("Live2D import interrupted".into()))?;
        let models = self.models_dir();
        fs::create_dir_all(&models)?;
        let target = match resolve_owned_model(&self.app_data, &name) {
            Ok(target) => target,
            Err(KokoroError::NotFound(_)) => models.join(&name),
            Err(error) => return Err(error),
        };

        // A packaged profile has priority. Preserve custom cues when refreshing
        // the same entry without one, while always rediscovering its capabilities.
        if !profile_path_for_model(&pending, &relative)
            .map_err(KokoroError::Validation)?
            .try_exists()?
        {
            if let Ok(Some(saved)) = load_saved_model_profile(&models, &relative) {
                if saved.model_path == relative {
                    save_model_profile(&pending, &saved).map_err(KokoroError::Internal)?;
                }
            }
        }
        ensure_profile_for_model(&pending, &relative).map_err(KokoroError::Internal)?;
        replace_model_directory(workspace, &staged, &target)?;
        Ok(relative)
    }

    /// List all imported Live2D models found under `{app_data_dir}/live2d_models/`.
    ///
    /// Each top-level subdirectory is treated as a separate model. We search for a
    /// `.model3.json` file inside each subdirectory.
    pub(crate) fn list_models(&self) -> Result<Vec<Live2dModelInfo>, KokoroError> {
        if !ALLOW_CUSTOM_LIVE2D {
            return Ok(Vec::new());
        }
        let models_dir = self.models_dir();

        if !models_dir.exists() {
            return Ok(Vec::new());
        }

        let entries = fs::read_dir(&models_dir)
            .map_err(|e| KokoroError::Internal(format!("Failed to read models dir: {}", e)))?;

        let mut models = Vec::new();

        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }

            let folder_name = match path.file_name().and_then(|n| n.to_str()) {
                Some(name) => name.to_string(),
                None => continue,
            };

            // Search for .model3.json inside this model folder
            if let Some(model_json) = find_model3_json(&path) {
                if let Ok(relative) = model_json.strip_prefix(&models_dir) {
                    let relative_str = relative.to_string_lossy().replace('\\', "/");
                    models.push(Live2dModelInfo {
                        name: folder_name,
                        path: relative_str,
                    });
                }
            }
        }

        // Sort by name for consistent ordering
        models.sort_by(|a, b| a.name.cmp(&b.name));

        Ok(models)
    }

    /// Delete an imported Live2D model by its folder name.
    pub(crate) fn delete_model(&self, model_name: String) -> Result<(), KokoroError> {
        require_custom_live2d().map_err(KokoroError::Validation)?;
        let model_path = resolve_owned_model(&self.app_data, &model_name)?;

        if model_path.is_dir() {
            fs::remove_dir_all(&model_path).map_err(|e| {
                KokoroError::Internal(format!("Failed to delete model '{}': {}", model_name, e))
            })?;
        } else {
            fs::remove_file(&model_path).map_err(|e| {
                KokoroError::Internal(format!("Failed to delete model '{}': {}", model_name, e))
            })?;
        }

        Ok(())
    }

    pub(crate) fn rename_model(
        &self,
        model_path: String,
        new_name: String,
    ) -> Result<String, String> {
        require_custom_live2d()?;
        let models_dir = self.models_dir();
        let normalized = normalize_relative_model_path(&model_path)?;
        let old_root = normalized
            .split('/')
            .next()
            .filter(|segment| !segment.is_empty())
            .ok_or_else(|| "Invalid model path".to_string())?;
        let new_root = normalize_model_folder_name(&new_name)?;

        if old_root == new_root {
            return Ok(normalized);
        }

        let old_path = models_dir.join(old_root);
        if !old_path.exists() {
            return Err(format!("Model '{}' not found", old_root));
        }

        let new_path = models_dir.join(&new_root);
        if new_path.exists() {
            return Err(format!("A model named '{}' already exists", new_root));
        }

        fs::rename(&old_path, &new_path)
            .map_err(|e| format!("Failed to rename model folder: {}", e))?;

        let rest = normalized
            .strip_prefix(old_root)
            .unwrap_or("")
            .trim_start_matches('/');
        let new_model_path = if rest.is_empty() {
            new_root.clone()
        } else {
            format!("{}/{}", new_root, rest)
        };

        if let Ok(Some(mut saved_profile)) = load_saved_model_profile(&models_dir, &new_model_path)
        {
            saved_profile.model_path = new_model_path.clone();
            save_model_profile(&models_dir, &saved_profile)?;
        }

        if let Some(active_path) = self.load_active_model_path() {
            let normalized_active = normalize_relative_model_path(&active_path)?;
            if normalized_active == normalized
                || normalized_active.starts_with(&format!("{}/", old_root))
            {
                let active_rest = normalized_active
                    .strip_prefix(old_root)
                    .unwrap_or("")
                    .trim_start_matches('/');
                let next_active = if active_rest.is_empty() {
                    new_root.clone()
                } else {
                    format!("{}/{}", new_root, active_rest)
                };
                self.set_active_model(Some(&next_active))?;
            }
        }

        Ok(new_model_path)
    }

    pub(crate) fn export_model(
        &self,
        model_path: String,
        export_path: String,
    ) -> Result<String, String> {
        require_custom_live2d()?;
        let models_dir = self.models_dir();
        let normalized = normalize_relative_model_path(&model_path)?;
        let root = normalized
            .split('/')
            .next()
            .filter(|segment| !segment.is_empty())
            .ok_or_else(|| "Invalid model path".to_string())?;
        let model_dir = models_dir.join(root);

        if !model_dir.exists() || !model_dir.is_dir() {
            return Err(format!("Model '{}' not found", root));
        }

        let out_path = PathBuf::from(&export_path);
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "Failed to create export directory '{}': {}",
                    parent.display(),
                    e
                )
            })?;
        }

        let file = fs::File::create(&out_path).map_err(|e| {
            format!(
                "Failed to create export file '{}': {}",
                out_path.display(),
                e
            )
        })?;
        let mut zip = zip::ZipWriter::new(file);
        let options =
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

        let export_root = model_dir
            .parent()
            .ok_or_else(|| "Failed to resolve model export root".to_string())?;
        add_dir_to_zip(&mut zip, export_root, &model_dir, options)?;

        zip.finish()
            .map_err(|e| format!("Failed to finish ZIP export: {}", e))?;

        Ok(export_path)
    }
}

fn replace_model_directory(
    workspace: TempDir,
    staged: &Path,
    target: &Path,
) -> Result<(), KokoroError> {
    if !target.try_exists()? {
        return Ok(fs::rename(staged, target)?);
    }

    let previous = workspace.path().join("previous");
    fs::rename(target, &previous)?;
    if let Err(error) = fs::rename(staged, target) {
        if let Err(restore) = fs::rename(&previous, target) {
            // Another process may have taken the destination. Preserve the old model for recovery.
            let _ = workspace.keep();
            return Err(KokoroError::Internal(format!(
                "Live2D import failed ({error}); could not restore the previous model ({restore}). Backup: {}",
                previous.display()
            )));
        }
        return Err(error.into());
    }
    Ok(())
}

fn model_folder_name_from_model_json(model_json: &Path) -> Result<String, String> {
    let stem = model_json
        .file_stem()
        .and_then(|n| n.to_str())
        .map(|name| name.trim())
        .filter(|name| !name.is_empty())
        .ok_or_else(|| "Invalid model file name".to_string())?;
    Ok(stem.strip_suffix(".model3").unwrap_or(stem).to_string())
}

fn normalize_model_folder_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Model name cannot be empty".to_string());
    }
    if Path::new(trimmed).file_name() != Some(std::ffi::OsStr::new(trimmed)) {
        return Err("Invalid model name".to_string());
    }
    if trimmed.contains('/') || trimmed.contains('\\') {
        return Err("Model name cannot contain path separators".to_string());
    }
    Ok(trimmed.to_string())
}

fn resolve_owned_model(app_data_dir: &Path, model_name: &str) -> Result<PathBuf, KokoroError> {
    let normalized = normalize_model_folder_name(model_name).map_err(KokoroError::Validation)?;
    let canonical_app_data = app_data_dir.canonicalize().map_err(|error| {
        KokoroError::Internal(format!("Failed to resolve app data directory: {}", error))
    })?;
    let expected_root = canonical_app_data.join("live2d_models");
    let root_metadata = fs::symlink_metadata(&expected_root).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            KokoroError::NotFound(format!("Model '{}' not found", model_name))
        } else {
            KokoroError::Internal(format!("Failed to inspect Live2D model root: {}", error))
        }
    })?;
    if is_symlink_or_reparse_point(&root_metadata) || !root_metadata.is_dir() {
        return Err(KokoroError::Validation(
            "Live2D model root must be a direct non-redirected app-data directory".to_string(),
        ));
    }
    let canonical_root = expected_root.canonicalize().map_err(|error| {
        KokoroError::Internal(format!("Failed to resolve Live2D model root: {}", error))
    })?;
    if canonical_root != expected_root {
        return Err(KokoroError::Validation(
            "Live2D model root resolves outside its direct app-data location".to_string(),
        ));
    }
    let expected_path = canonical_root.join(&normalized);
    let model_metadata = fs::symlink_metadata(&expected_path).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            KokoroError::NotFound(format!("Model '{}' not found", model_name))
        } else {
            KokoroError::Internal(format!(
                "Failed to inspect Live2D model '{}': {}",
                model_name, error
            ))
        }
    })?;
    if is_symlink_or_reparse_point(&model_metadata) {
        return Err(KokoroError::Validation("Invalid model name".to_string()));
    }
    let canonical_model = expected_path.canonicalize().map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            KokoroError::NotFound(format!("Model '{}' not found", model_name))
        } else {
            KokoroError::Internal(format!(
                "Failed to resolve Live2D model '{}': {}",
                model_name, error
            ))
        }
    })?;

    let is_direct_child = canonical_model.parent() == Some(canonical_root.as_path());
    if !is_direct_child || canonical_model != expected_path {
        return Err(KokoroError::Validation("Invalid model name".to_string()));
    }

    Ok(canonical_model)
}

#[cfg(not(windows))]
fn is_symlink_or_reparse_point(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

#[cfg(windows)]
fn is_symlink_or_reparse_point(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    metadata.file_type().is_symlink()
        || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

/// Walk up from a .model3.json file to find the model root directory.
/// The root is the directory (or an ancestor) that contains a .moc3 file.
fn find_model_root(model_json: &Path, boundary: Option<&Path>) -> Option<PathBuf> {
    model_json
        .parent()?
        .ancestors()
        .take_while(|path| boundary.is_none_or(|base| path.starts_with(base)))
        .find(|path| dir_contains_moc3(path))
        .map(Path::to_path_buf)
}

/// Check if a directory directly contains a .moc3 file.
fn dir_contains_moc3(dir: &std::path::Path) -> bool {
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            if let Some(name) = entry.path().file_name().and_then(|n| n.to_str()) {
                if name.ends_with(".moc3") && entry.path().is_file() {
                    return true;
                }
            }
        }
    }
    false
}

/// Recursively copy a directory and all its contents.
fn copy_dir_recursive(src: &std::path::Path, dst: &std::path::Path) -> io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        let metadata = fs::symlink_metadata(&src_path)?;
        if is_symlink_or_reparse_point(&metadata) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Redirected Live2D model entry",
            ));
        }
        if metadata.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            fs::copy(&src_path, &dst_path)?;
        }
    }
    Ok(())
}

fn add_dir_to_zip(
    zip: &mut zip::ZipWriter<fs::File>,
    base_dir: &std::path::Path,
    current_dir: &std::path::Path,
    options: SimpleFileOptions,
) -> Result<(), String> {
    let entries = fs::read_dir(current_dir).map_err(|e| {
        format!(
            "Failed to read directory '{}': {}",
            current_dir.display(),
            e
        )
    })?;

    for entry in entries {
        let entry = entry.map_err(|e| format!("Failed to read directory entry: {}", e))?;
        let path = entry.path();
        let relative = path
            .strip_prefix(base_dir)
            .map_err(|e| format!("Failed to compute ZIP entry path: {}", e))?;
        let name = relative.to_string_lossy().replace('\\', "/");

        if path.is_dir() {
            let dir_name = format!("{}/", name);
            zip.add_directory(&dir_name, options)
                .map_err(|e| format!("Failed to add directory '{}' to ZIP: {}", dir_name, e))?;
            add_dir_to_zip(zip, base_dir, &path, options)?;
        } else {
            zip.start_file(&name, options)
                .map_err(|e| format!("Failed to add file '{}' to ZIP: {}", name, e))?;
            let bytes = fs::read(&path)
                .map_err(|e| format!("Failed to read file '{}': {}", path.display(), e))?;
            zip.write_all(&bytes)
                .map_err(|e| format!("Failed to write file '{}' to ZIP: {}", name, e))?;
        }
    }

    Ok(())
}

fn find_model3_json(dir: &std::path::Path) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    let mut dirs = Vec::new();

    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if name.ends_with(".model3.json") {
                    return Some(path);
                }
            }
        } else if path.is_dir() {
            dirs.push(path);
        }
    }

    // Recurse into subdirectories
    for sub in dirs {
        if let Some(found) = find_model3_json(&sub) {
            return Some(found);
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_zip(path: &Path, files: &[(&str, &str)]) {
        let mut zip = zip::ZipWriter::new(fs::File::create(path).unwrap());
        for &(name, body) in files {
            zip.start_file(name, SimpleFileOptions::default()).unwrap();
            zip.write_all(body.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
    }

    #[cfg(feature = "steam")]
    #[test]
    fn fixed_model_edition_protects_the_shared_library() {
        let temp = tempfile::tempdir().unwrap();
        let store = Live2dStore::new(temp.path().join("app"));
        let library = store.models_dir().join("pico");
        fs::create_dir_all(&library).unwrap();
        let entry = library.join("pico.model3.json");
        fs::write(&entry, "{}").unwrap();
        fs::write(library.join("pico.moc3"), "original").unwrap();
        let archive = temp.path().join("model.zip");
        write_zip(
            &archive,
            &[("pico.model3.json", "{}"), ("pico.moc3", "new")],
        );
        assert!(store.list_models().unwrap().is_empty());
        assert!(matches!(
            store.import_zip(archive.to_string_lossy().into_owned()),
            Err(KokoroError::Validation(_))
        ));
        assert!(matches!(
            store.import_folder(entry.to_string_lossy().into_owned()),
            Err(KokoroError::Validation(_))
        ));
        let model = "pico/pico.model3.json";
        assert!(store.rename_model(model.into(), "new".into()).is_err());
        assert!(store
            .export_model(model.into(), archive.to_string_lossy().into_owned())
            .is_err());
        assert!(store.delete_model("pico".into()).is_err());
        assert_eq!(
            fs::read_to_string(library.join("pico.moc3")).unwrap(),
            "original"
        );
    }

    #[cfg(not(feature = "steam"))]
    fn assert_workspace_clean(store: &Live2dStore) {
        assert_eq!(fs::read_dir(&store.app_data).unwrap().count(), 1);
        assert_eq!(store.list_models().unwrap().len(), 1);
    }

    #[cfg(not(feature = "steam"))]
    #[test]
    fn rejected_folder_and_zip_reimports_preserve_the_installed_model() {
        let temp = tempfile::tempdir().unwrap();
        let store = Live2dStore::new(temp.path().join("app"));
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        let entry = source.join("pico.model3.json");
        fs::write(&entry, "{}").unwrap();
        fs::write(source.join("pico.moc3"), "original").unwrap();
        let path = store
            .import_folder(entry.to_string_lossy().into_owned())
            .unwrap();
        assert_eq!(path, "pico/pico.model3.json");

        fs::write(&entry, "{").unwrap();
        assert!(store
            .import_folder(entry.to_string_lossy().into_owned())
            .is_err());
        assert_eq!(
            fs::read_to_string(store.models_dir().join(&path)).unwrap(),
            "{}"
        );
        assert_workspace_clean(&store);

        let archive = temp.path().join("new.zip");
        write_zip(
            &archive,
            &[("pico.model3.json", "{"), ("pico.moc3", "invalid")],
        );
        assert!(store
            .import_zip(archive.to_string_lossy().into_owned())
            .is_err());
        assert_eq!(
            fs::read_to_string(store.models_dir().join("pico/pico.moc3")).unwrap(),
            "original"
        );
        assert_workspace_clean(&store);

        write_zip(
            &archive,
            &[
                ("pico.model3.json", "{}"),
                ("pico.moc3", "replacement"),
                (".kokoro-live2d-profile.json", "not json"),
            ],
        );
        assert!(store
            .import_zip(archive.to_string_lossy().into_owned())
            .is_err());
        assert_eq!(
            fs::read_to_string(store.models_dir().join("pico/pico.moc3")).unwrap(),
            "original"
        );
        assert_workspace_clean(&store);
    }

    #[cfg(not(feature = "steam"))]
    #[test]
    fn zip_refresh_keeps_custom_cues_and_rebuilds_capabilities_before_replacement() {
        let temp = tempfile::tempdir().unwrap();
        let store = Live2dStore::new(temp.path().join("app"));
        let archive = temp.path().join("model.zip");
        let import = || {
            store
                .import_zip(archive.to_string_lossy().into_owned())
                .unwrap()
        };
        write_zip(
            &archive,
            &[
                ("pico.moc3", "first"),
                ("pico.model3.json", "{}"),
                ("obsolete", "old"),
            ],
        );
        let path = import();
        let mut profile = store.profile(&path).unwrap();
        profile
            .semantic_cue_map
            .insert("tap".into(), "smile".into());
        store.save_profile(profile).unwrap();

        write_zip(
            &archive,
            &[
                ("pico/pico.moc3", "second"),
                ("pico/pico.model3.json", r#"{"HitAreas":[{"Name":"Head"}]}"#),
            ],
        );
        assert_eq!(import(), path);
        let refreshed = store.profile(&path).unwrap();
        assert_eq!(refreshed.model_path, path);
        assert_eq!(refreshed.available_hit_areas, ["Head"]);
        assert_eq!(refreshed.semantic_cue_map["tap"], "smile");
        assert!(!store.models_dir().join("pico/obsolete").exists());
        assert_workspace_clean(&store);
    }

    #[test]
    fn failed_directory_promotion_restores_the_previous_model() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir_in(temp.path()).unwrap();
        let target = temp.path().join("pico");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("pico.moc3"), "original").unwrap();
        let missing = workspace.path().join("missing");
        assert!(replace_model_directory(workspace, &missing, &target).is_err());
        assert_eq!(
            fs::read_to_string(target.join("pico.moc3")).unwrap(),
            "original"
        );
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 1);
    }

    #[test]
    fn deletion_resolves_only_a_direct_owned_model() {
        let temp = tempfile::tempdir().expect("temp dir");
        let models_dir = temp.path().join("live2d_models");
        let model_dir = models_dir.join("pico");
        fs::create_dir_all(&model_dir).expect("model dir");

        let resolved =
            resolve_owned_model(temp.path(), "pico").expect("direct model should resolve");

        assert_eq!(resolved, model_dir.canonicalize().expect("canonical model"));
    }

    #[test]
    fn deletion_reports_a_missing_model_without_falling_outside_the_root() {
        let temp = tempfile::tempdir().expect("temp dir");
        let models_dir = temp.path().join("live2d_models");
        fs::create_dir_all(&models_dir).expect("models dir");

        let error =
            resolve_owned_model(temp.path(), "missing").expect_err("missing model should fail");

        assert!(matches!(error, KokoroError::NotFound(_)));
    }

    #[test]
    fn deletion_rejects_traversal_and_sibling_prefix_paths() {
        let temp = tempfile::tempdir().expect("temp dir");
        let models_dir = temp.path().join("live2d_models");
        let sibling = temp.path().join("live2d_models_backup");
        fs::create_dir_all(&models_dir).expect("models dir");
        fs::create_dir_all(&sibling).expect("sibling dir");

        for candidate in [
            "..",
            "../live2d_models_backup",
            "pico/../../live2d_models_backup",
        ] {
            let error =
                resolve_owned_model(temp.path(), candidate).expect_err("traversal should fail");
            assert!(matches!(error, KokoroError::Validation(_)));
        }
        assert!(sibling.exists());
    }

    #[cfg(unix)]
    #[test]
    fn deletion_rejects_a_symlink_to_an_outside_directory() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().expect("temp dir");
        let models_dir = temp.path().join("live2d_models");
        let outside = temp.path().join("outside");
        fs::create_dir_all(&models_dir).expect("models dir");
        fs::create_dir_all(&outside).expect("outside dir");
        symlink(&outside, models_dir.join("escape")).expect("symlink");

        let error =
            resolve_owned_model(temp.path(), "escape").expect_err("outside symlink should fail");
        assert!(matches!(error, KokoroError::Validation(_)));
        assert!(outside.exists());
    }

    #[cfg(unix)]
    #[test]
    fn deletion_rejects_a_redirected_models_root() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().expect("temp dir");
        let outside = temp.path().join("outside");
        fs::create_dir_all(outside.join("victim")).expect("outside model");
        symlink(&outside, temp.path().join("live2d_models")).expect("root symlink");

        let error = resolve_owned_model(temp.path(), "victim")
            .expect_err("redirected model root should fail");

        assert!(matches!(error, KokoroError::Validation(_)));
        assert!(outside.join("victim").exists());
    }

    #[cfg(windows)]
    #[test]
    fn deletion_rejects_a_redirected_models_root_junction() {
        use std::process::Command;

        let temp = tempfile::tempdir().expect("temp dir");
        let outside = temp.path().join("outside");
        let models_dir = temp.path().join("live2d_models");
        fs::create_dir_all(outside.join("victim")).expect("outside model");
        let output = Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&models_dir)
            .arg(&outside)
            .output()
            .expect("create junction");
        assert!(
            output.status.success(),
            "mklink /J failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );

        let error = resolve_owned_model(temp.path(), "victim")
            .expect_err("redirected model root should fail");

        assert!(matches!(error, KokoroError::Validation(_)));
        assert!(outside.join("victim").exists());
        fs::remove_dir(&models_dir).expect("remove junction without touching target");
    }
}
