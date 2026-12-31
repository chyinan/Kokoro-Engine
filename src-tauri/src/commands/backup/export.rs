//! A single archive writer for automatic and manual backups.

use super::{
    configure_no_follow, copy_database, create_scoped_temp_dir_in, db_path,
    ensure_non_redirected_parent_chain, gather_stats, is_filesystem_redirect,
    load_template_references, open_readonly_pool, open_regular_non_redirected_file,
    package_directory_entries, read_limited_bytes, sanitize_backup_config,
    validate_backup_resource_totals, validate_export_target, BackupManifest, BackupStats,
    CharacterPackageResolver, ExportOptions, ExportResult, LocalCatalogPackageResolver,
    TempDirGuard, BACKUP_FORMAT_VERSION, CONFIG_FILES, MAX_BACKUP_CONFIG_BYTES,
};
use crate::ai::context::acquire_database_operation_read_guard;
use crate::characters::instance_resource::{
    parse_instance_avatar_reference, validate_avatar_bytes, MAX_INSTANCE_AVATAR_BYTES,
};
use crate::characters::validate_package_content;
use crate::error::KokoroError;
use sqlx::{sqlite::SqliteConnectOptions, SqlitePool};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;
use zip::write::SimpleFileOptions;

struct AtomicExportGuard {
    temporary: PathBuf,
    committed: bool,
}

impl AtomicExportGuard {
    fn new(temporary: PathBuf) -> Self {
        Self {
            temporary,
            committed: false,
        }
    }

    fn disarm(&mut self) {
        self.committed = true;
    }
}

impl Drop for AtomicExportGuard {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_file(&self.temporary);
        }
    }
}

fn create_atomic_export_file(path: &Path) -> Result<(AtomicExportGuard, File), KokoroError> {
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        ensure_non_redirected_parent_chain(parent, parent)?;
    }
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let name = path.file_name().ok_or_else(|| {
        KokoroError::Validation("backup export target has no filename".to_string())
    })?;
    let temporary = parent.join(format!(
        ".{}.{}.tmp",
        name.to_string_lossy(),
        Uuid::new_v4()
    ));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    configure_no_follow(&mut options);
    let file = options.open(&temporary).map_err(|error| {
        KokoroError::Io(format!(
            "failed to create temporary backup export {}: {error}",
            temporary.display()
        ))
    })?;
    let metadata = file.metadata().map_err(KokoroError::from)?;
    if is_filesystem_redirect(&metadata) || !metadata.is_file() {
        let _ = fs::remove_file(&temporary);
        return Err(KokoroError::Validation(format!(
            "temporary backup export is not a regular file: {}",
            temporary.display()
        )));
    }
    Ok((AtomicExportGuard::new(temporary), file))
}

fn commit_atomic_export(
    guard: &mut AtomicExportGuard,
    file: File,
    target: &Path,
) -> Result<(), KokoroError> {
    file.sync_all().map_err(|error| {
        KokoroError::Io(format!(
            "failed to sync temporary backup export {}: {error}",
            guard.temporary.display()
        ))
    })?;
    drop(file);
    crate::config::atomic_replace_file(&guard.temporary, target).map_err(|error| {
        KokoroError::Io(format!(
            "failed to atomically replace backup export {}: {error}",
            target.display()
        ))
    })?;
    guard.disarm();
    Ok(())
}

#[derive(Default)]
struct CharacterResources {
    packages: Vec<(String, String)>,
    avatars: Vec<(String, String)>,
}

struct DatabaseSnapshot {
    file: File,
    stats: BackupStats,
    resources: CharacterResources,
    // Drop the open file before removing its private directory on Windows.
    _directory: TempDirGuard,
}

#[derive(Clone, Copy)]
enum ExportMode {
    Manual(ExportOptions),
    Automatic,
}

impl ExportMode {
    fn include_resources(self) -> bool {
        match self {
            Self::Manual(options) => options.include_character_resources,
            Self::Automatic => false,
        }
    }
}

async fn snapshot_database(
    source: &Path,
    mode: ExportMode,
) -> Result<Option<DatabaseSnapshot>, KokoroError> {
    if open_regular_non_redirected_file(source, "database")?.is_none() {
        return match mode {
            ExportMode::Manual(_) => Ok(None),
            ExportMode::Automatic => Err(KokoroError::NotFound(
                "Automatic backup requires kokoro.db".into(),
            )),
        };
    }
    let parent = source.parent().unwrap_or_else(|| Path::new("."));
    ensure_non_redirected_parent_chain(parent, parent)?;
    let directory = create_scoped_temp_dir_in(parent, ".kokoro-snapshot")?;
    ensure_non_redirected_parent_chain(directory.path(), directory.path())?;
    let snapshot = directory.path().join("kokoro.db");

    let pool = SqlitePool::connect_with(SqliteConnectOptions::new().filename(source))
        .await
        .map_err(|error| KokoroError::Database(format!("failed to open database: {error}")))?;
    let copied = sqlx::query("VACUUM INTO ?")
        .bind(snapshot.to_string_lossy().into_owned())
        .execute(&pool)
        .await;
    pool.close().await;
    copied.map_err(|error| {
        KokoroError::Database(format!("failed to create database snapshot: {error}"))
    })?;

    // The archive, row counts and resource list must all describe the same
    // committed rows, even if the live character selection changes meanwhile.
    let file = open_regular_non_redirected_file(&snapshot, "database snapshot")?
        .ok_or_else(|| KokoroError::Io("database snapshot was not created".to_string()))?;
    let pool = open_readonly_pool(&snapshot).await?;
    let result = async {
        let integrity: String = sqlx::query_scalar("PRAGMA integrity_check")
            .fetch_one(&pool)
            .await
            .map_err(|error| {
                KokoroError::Database(format!("failed to validate database snapshot: {error}"))
            })?;
        if integrity != "ok" {
            return Err(KokoroError::Database(format!(
                "database snapshot integrity check failed: {integrity}"
            )));
        }
        // A zero-byte or unrelated SQLite file can also pass integrity_check.
        // Automatic retention must only advance for a readable Kokoro snapshot.
        if matches!(mode, ExportMode::Automatic) {
            sqlx::query(
                "SELECT id, content, embedding, created_at, importance FROM memories LIMIT 0",
            )
            .execute(&pool)
            .await?;
        }
        let resources = if mode.include_resources() {
            CharacterResources {
                packages: load_template_references(&pool).await?,
                avatars: sqlx::query_as(
                    "SELECT id, avatar_path FROM characters \
                     WHERE avatar_path LIKE 'character-instance-resource://%/avatar.png'",
                )
                .fetch_all(&pool)
                .await?,
            }
        } else {
            CharacterResources::default()
        };
        Ok((gather_stats(&pool).await, resources))
    }
    .await;
    pool.close().await;
    let (stats, resources) = result?;
    Ok(Some(DatabaseSnapshot {
        file,
        stats,
        resources,
        _directory: directory,
    }))
}

fn write_character_resources<W: Write + Seek>(
    zip: &mut zip::ZipWriter<W>,
    options: SimpleFileOptions,
    app_data: &Path,
    resources: CharacterResources,
) -> Result<(), KokoroError> {
    let resolver = LocalCatalogPackageResolver::new(app_data.join("characters"));
    // Import counts each distinct package and each managed instance avatar.
    // Validate against its exact limits before the temporary archive is committed.
    let package_count = resources.packages.len() + resources.avatars.len();
    let mut file_count = 0;
    let mut total_bytes = 0;
    validate_backup_resource_totals(package_count, file_count, total_bytes)?;
    for (template_id, template_version) in resources.packages {
        let package = resolver
            .resolve_exact(&template_id, &template_version)
            .map_err(KokoroError::Validation)?
            .ok_or_else(|| {
                KokoroError::Validation(format!(
                    "character package {template_id}@{template_version} is not installed"
                ))
            })?;
        let mut entries =
            package_directory_entries(&package.package_dir).map_err(KokoroError::Validation)?;
        validate_package_content(&entries)
            .map_err(|error| KokoroError::Validation(error.to_string()))?;
        entries.sort_by(|left, right| left.path.cmp(&right.path));
        for entry in entries.into_iter().filter(|entry| !entry.is_directory) {
            file_count += 1;
            total_bytes += entry.uncompressed_size;
            validate_backup_resource_totals(package_count, file_count, total_bytes)?;
            let source = package.package_dir.join(&entry.path);
            let archive_path = format!(
                "character-resources/{}/{}/{}",
                template_id,
                template_version,
                entry.path.to_string_lossy().replace('\\', "/")
            );
            zip.start_file(&archive_path, options)
                .map_err(|error| KokoroError::Internal(format!("ZIP error: {error}")))?;
            ensure_non_redirected_parent_chain(
                &package.package_dir,
                source.parent().unwrap_or(&package.package_dir),
            )?;
            let input = open_regular_non_redirected_file(&source, "character resource")?
                .ok_or_else(|| {
                    KokoroError::Validation(format!(
                        "character resource disappeared during export: {}",
                        source.display()
                    ))
                })?;
            // Check the actual bytes, not just the directory snapshot. If a file
            // changes size during the copy, do not publish an unrestorable archive.
            let copied = std::io::copy(&mut input.take(entry.uncompressed_size + 1), zip)?;
            if copied != entry.uncompressed_size {
                return Err(KokoroError::Validation(format!(
                    "character resource changed size during export: {}",
                    source.display()
                )));
            }
        }
    }
    for (instance_id, reference) in resources.avatars {
        if parse_instance_avatar_reference(&reference) != Some(instance_id.as_str()) {
            return Err(KokoroError::Validation(format!(
                "invalid managed avatar reference for character {instance_id}"
            )));
        }
        let source = app_data
            .join("character-instance-resources")
            .join(&instance_id)
            .join("avatar.png");
        zip.start_file(
            format!("character-instance-resources/{instance_id}/avatar.png"),
            options,
        )
        .map_err(|error| KokoroError::Internal(format!("ZIP error: {error}")))?;
        ensure_non_redirected_parent_chain(
            app_data,
            source.parent().ok_or_else(|| {
                KokoroError::Validation("managed avatar source has no parent".to_string())
            })?,
        )?;
        let input = open_regular_non_redirected_file(&source, "managed avatar resource")?
            .ok_or_else(|| {
                KokoroError::Validation(format!(
                    "managed avatar resource disappeared during export: {}",
                    source.display()
                ))
            })?;
        let bytes = read_limited_bytes(input, MAX_INSTANCE_AVATAR_BYTES as u64, "managed avatar")?;
        validate_avatar_bytes(&bytes)
            .map_err(|error| KokoroError::Validation(error.to_string()))?;
        file_count += 1;
        total_bytes += bytes.len() as u64;
        validate_backup_resource_totals(package_count, file_count, total_bytes)?;
        zip.write_all(&bytes)?;
    }
    Ok(())
}

pub(super) async fn write_backup(
    app_data: &Path,
    out_path: &Path,
    options: ExportOptions,
) -> Result<ExportResult, KokoroError> {
    write_archive(app_data, out_path, ExportMode::Manual(options)).await
}

pub(in crate::commands) async fn write_automatic_backup(
    app_data: &Path,
    out_path: &Path,
) -> Result<ExportResult, KokoroError> {
    write_archive(app_data, out_path, ExportMode::Automatic).await
}

async fn write_archive(
    app_data: &Path,
    out_path: &Path,
    mode: ExportMode,
) -> Result<ExportResult, KokoroError> {
    let _database_operation_guard = acquire_database_operation_read_guard().await;
    ensure_non_redirected_parent_chain(app_data, app_data)?;
    validate_export_target(app_data, out_path)?;
    let snapshot = snapshot_database(&db_path(app_data), mode).await?;
    let (mut export_guard, file) = create_atomic_export_file(out_path)?;
    let mut zip = zip::ZipWriter::new(file);
    let zip_options =
        SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    let manifest = BackupManifest {
        version: BACKUP_FORMAT_VERSION.to_string(),
        created_at: chrono::Utc::now().to_rfc3339(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        includes_character_resources: mode.include_resources(),
    };
    let manifest_json = serde_json::to_string_pretty(&manifest)
        .map_err(|e| KokoroError::Internal(format!("Serialize error: {e}")))?;
    zip.start_file("manifest.json", zip_options)
        .map_err(|e| KokoroError::Internal(format!("ZIP error: {e}")))?;
    zip.write_all(manifest_json.as_bytes())?;

    let mut stats = BackupStats::default();
    if let Some(snapshot) = snapshot {
        zip.start_file("kokoro.db", zip_options)
            .map_err(|e| KokoroError::Internal(format!("ZIP error: {e}")))?;
        copy_database(snapshot.file, &mut zip)?;
        stats = snapshot.stats;
        if mode.include_resources() {
            write_character_resources(&mut zip, zip_options, app_data, snapshot.resources)?;
        }
    }

    for name in CONFIG_FILES {
        if super::ignore_backup_config(name) {
            continue;
        }
        let cfg_path = app_data.join(name);
        if let Some(mut input) = open_regular_non_redirected_file(&cfg_path, "config")? {
            let content = String::from_utf8(read_limited_bytes(
                &mut input,
                MAX_BACKUP_CONFIG_BYTES,
                "config",
            )?)
            .map_err(|error| KokoroError::Validation(format!("config is not UTF-8: {error}")))?;
            let content = sanitize_backup_config(&content, name)?;
            let entry = format!("configs/{}", name);
            zip.start_file(&entry, zip_options)
                .map_err(|e| KokoroError::Internal(format!("ZIP error: {}", e)))?;
            zip.write_all(content.as_bytes())
                .map_err(KokoroError::from)?;
            stats.configs += 1;
        }
    }

    let file = zip
        .finish()
        .map_err(|e| KokoroError::Internal(format!("ZIP finish error: {}", e)))?;
    commit_atomic_export(&mut export_guard, file, out_path)?;

    Ok(ExportResult {
        path: out_path.to_string_lossy().into_owned(),
        size_bytes: fs::metadata(out_path).map(|m| m.len()).unwrap_or(0),
        stats,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn resource_references_stay_with_the_snapshot_when_the_live_database_changes() {
        let temp = tempfile::tempdir().unwrap();
        let database = db_path(temp.path());
        let pool = SqlitePool::connect_with(
            SqliteConnectOptions::new()
                .filename(&database)
                .create_if_missing(true),
        )
        .await
        .unwrap();
        sqlx::query("CREATE TABLE characters (id TEXT, template_id TEXT, template_version TEXT, avatar_path TEXT)")
            .execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO characters VALUES ('alice','cat','1.0.0','character-instance-resource://alice/avatar.png')")
            .execute(&pool).await.unwrap();
        let snapshot = snapshot_database(
            &database,
            ExportMode::Manual(ExportOptions {
                include_character_resources: true,
            }),
        )
        .await
        .unwrap()
        .unwrap();
        sqlx::query("DELETE FROM characters")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            snapshot.resources.packages,
            vec![("cat".to_string(), "1.0.0".to_string())]
        );
        assert_eq!(
            snapshot.resources.avatars,
            vec![(
                "alice".to_string(),
                "character-instance-resource://alice/avatar.png".to_string()
            )]
        );
        pool.close().await;
    }

    #[tokio::test]
    async fn resource_export_respects_restore_limit_and_preserves_previous_archive() {
        let temp = tempfile::tempdir().unwrap();
        let root = if cfg!(windows) {
            temp.path().to_path_buf()
        } else {
            temp.path().canonicalize().unwrap()
        };
        let app_data = root.join("app-data");
        fs::create_dir(&app_data).unwrap();
        let database = db_path(&app_data);
        let pool = SqlitePool::connect_with(
            SqliteConnectOptions::new()
                .filename(&database)
                .create_if_missing(true),
        )
        .await
        .unwrap();
        sqlx::query("CREATE TABLE characters (id TEXT PRIMARY KEY, template_id TEXT, template_version TEXT, avatar_path TEXT)")
            .execute(&pool).await.unwrap();

        // A complete 1×1 RGBA PNG, so the test does not depend on an asset download.
        const PNG: &[u8] = &[
            137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1,
            8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 96, 96, 96,
            248, 15, 0, 1, 4, 1, 0, 95, 229, 195, 75, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
        ];
        let target = root.join("backup.kokoro");
        let mode = ExportMode::Manual(ExportOptions {
            include_character_resources: true,
        });
        for i in 0..=super::super::MAX_BACKUP_RESOURCE_PACKAGES {
            let id = format!("character-{i}");
            let avatar_dir = app_data.join("character-instance-resources").join(&id);
            fs::create_dir_all(&avatar_dir).unwrap();
            fs::write(avatar_dir.join("avatar.png"), PNG).unwrap();
            sqlx::query("INSERT INTO characters(id, avatar_path) VALUES (?, ?)")
                .bind(&id)
                .bind(format!("character-instance-resource://{id}/avatar.png"))
                .execute(&pool)
                .await
                .unwrap();
            if i + 1 == super::super::MAX_BACKUP_RESOURCE_PACKAGES {
                write_archive(&app_data, &target, mode).await.unwrap();
                let restored =
                    super::super::stage_character_resources(&target, &root.join("restored"))
                        .unwrap();
                assert_eq!(restored.instance_ids.len(), i + 1);
            }
        }
        let previous_archive = fs::read(&target).unwrap();
        let error = write_archive(&app_data, &target, mode).await.unwrap_err();
        assert!(error.to_string().contains("package count"), "{error}");
        assert_eq!(fs::read(&target).unwrap(), previous_archive);
        pool.close().await;
    }
}
