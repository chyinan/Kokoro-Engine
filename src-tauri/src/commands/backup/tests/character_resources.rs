use super::super::{
    db_path, import_backup, import_staging_directory, open_import_pool_without_orchestrator,
    restore_committed_runtime, CharacterMerge, ConflictStrategy,
};
use super::{bot_import_fixture, bot_import_options};
use crate::characters::activation::{BackendRuntimeSnapshot, CommittedCharacterRuntime};
use crate::characters::instance_resource::PNG_SIGNATURE;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use zip::write::SimpleFileOptions;

fn fixture_root(temp: &tempfile::TempDir) -> PathBuf {
    // Resolve /var on macOS; on Windows keep the regular drive path for SQLite URLs.
    if cfg!(windows) {
        temp.path().to_owned()
    } else {
        temp.path().canonicalize().unwrap()
    }
}

#[test]
fn resource_staging_uses_the_destination_volume_and_cleans_up() {
    let temp = tempfile::tempdir().unwrap();
    let app_data = fixture_root(&temp).join("app-data");
    let stage = import_staging_directory(&app_data, true).unwrap();
    let path = stage.path().to_path_buf();
    assert_eq!(path.parent(), Some(app_data.as_path()));
    assert!(path.is_dir());
    drop(stage);
    assert!(!path.exists());
}

async fn write_resource_backup(directory: &Path, valid_avatar: bool) {
    let db = open_import_pool_without_orchestrator(directory)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO characters (id, name, template_id, template_version, avatar_path) VALUES
         ('alice', 'Alice', 'private', '1.0.0', 'character-instance-resource://alice/avatar.png'),
         ('bob', 'Bob', 'shared', '1.0.0', 'character-instance-resource://bob/avatar.png'),
         ('carol', 'Carol', 'shared', '1.0.0', 'character-instance-resource://carol/avatar.png')",
    )
    .execute(&db)
    .await
    .unwrap();
    db.close().await;
    let mut zip = zip::ZipWriter::new(fs::File::create(directory.join("archive.kokoro")).unwrap());
    let options = SimpleFileOptions::default();
    zip.start_file("kokoro.db", options).unwrap();
    zip.write_all(&fs::read(db_path(directory)).unwrap())
        .unwrap();
    for id in ["alice", "bob", "carol", "unreferenced"] {
        zip.start_file(
            format!("character-instance-resources/{id}/avatar.png"),
            options,
        )
        .unwrap();
        if valid_avatar || id != "alice" {
            zip.write_all(PNG_SIGNATURE).unwrap();
        }
        zip.write_all(id.as_bytes()).unwrap();
    }
    for id in ["private", "shared"] {
        let root = format!("character-resources/{id}/1.0.0");
        zip.start_file(format!("{root}/character.json"), options)
            .unwrap();
        let manifest = serde_json::json!({
            "schema_version": 1, "engine_version": ">=0.1.0", "id": id, "version": "1.0.0",
            "name": "Fixture", "description": "desc", "author": "team", "license": "CC0",
            "persona": "persona", "greeting": "hello",
        });
        zip.write_all(manifest.to_string().as_bytes()).unwrap();
        zip.start_file(format!("{root}/LICENSE.md"), options)
            .unwrap();
        zip.write_all(b"test license").unwrap();
    }
    zip.finish().unwrap();
}

#[tokio::test]
async fn restore_promotes_only_the_resources_of_accepted_profiles() {
    let temp = tempfile::tempdir().unwrap();
    let root = fixture_root(&temp);
    write_resource_backup(&root, true).await;
    for strategy in [ConflictStrategy::Overwrite, ConflictStrategy::Skip] {
        let live = root.join(strategy.as_str());
        fs::create_dir(&live).unwrap();
        let runtime = bot_import_fixture(&live).await;
        let db = open_import_pool_without_orchestrator(&live).await.unwrap();
        sqlx::query(
            "INSERT INTO characters (id,name) VALUES ('alice','Local'), ('bob','Local Bob')",
        )
        .execute(&db)
        .await
        .unwrap();
        db.close().await;
        let assets = live.join("character-instance-resources");
        fs::create_dir_all(assets.join("alice")).unwrap();
        let local_avatar = assets.join("alice/avatar.png");
        let original = [PNG_SIGNATURE, b"local"].concat();
        fs::write(&local_avatar, &original).unwrap();
        let mut options = bot_import_options(true, strategy);
        if strategy == ConflictStrategy::Overwrite {
            options.ignored_characters = vec!["alice".to_owned(), "bob".to_owned()];
        }
        let result = import_backup(None, &live, &runtime, &root.join("archive.kokoro"), options)
            .await
            .unwrap();
        assert_eq!(result.imported_characters, 1);
        assert_eq!(fs::read(&local_avatar).unwrap(), original);
        assert!(!assets.join("bob").exists());
        assert!(!assets.join("unreferenced").exists());
        assert!(!live.join("characters/private").exists());
        assert!(live
            .join("characters/shared/1.0.0/character.json")
            .is_file());
        assert_eq!(
            fs::read(assets.join("carol/avatar.png")).unwrap(),
            [PNG_SIGNATURE, b"carol"].concat()
        );
    }
}

#[tokio::test]
async fn ignored_resources_still_require_archive_validation() {
    let temp = tempfile::tempdir().unwrap();
    let root = fixture_root(&temp);
    write_resource_backup(&root, false).await;
    let live = root.join("live");
    fs::create_dir(&live).unwrap();
    let runtime = bot_import_fixture(&live).await;
    let mut options = bot_import_options(true, ConflictStrategy::Overwrite);
    options.ignored_characters = vec!["alice".to_owned()];
    let error = import_backup(None, &live, &runtime, &root.join("archive.kokoro"), options)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("avatar"), "{error}");
    assert!(!live.join("character-instance-resources").exists());
    assert!(!live.join("characters").exists());
}

#[tokio::test]
async fn ignored_and_merged_profiles_cannot_replace_an_existing_local_runtime() {
    let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
    let mut tx = pool.begin().await.unwrap();
    sqlx::raw_sql(
        "CREATE TABLE characters (id TEXT PRIMARY KEY, name TEXT);
         INSERT INTO characters VALUES ('alice', 'Local Alice'), ('bob', 'Local Bob');
         ATTACH DATABASE ':memory:' AS import_db;
         CREATE TABLE import_db.character_activation_runtime (
             singleton INTEGER PRIMARY KEY, revision INTEGER, runtime_json TEXT
         );",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    let snapshot = CommittedCharacterRuntime {
        revision: 2,
        runtime: BackendRuntimeSnapshot {
            character_id: "alice".into(),
            current_conversation_id: None,
            ..Default::default()
        },
        target_conversation_id: String::new(),
    };
    sqlx::query("INSERT INTO import_db.character_activation_runtime VALUES (1,2,?)")
        .bind(serde_json::to_string(&snapshot).unwrap())
        .execute(&mut *tx)
        .await
        .unwrap();
    let normal = bot_import_options(true, ConflictStrategy::Overwrite);
    let mut ignored = bot_import_options(true, ConflictStrategy::Overwrite);
    ignored.ignored_characters.push("alice".into());
    let mut merged = bot_import_options(true, ConflictStrategy::Overwrite);
    merged.character_merges.push(CharacterMerge {
        imported_id: "alice".into(),
        target_id: "bob".into(),
    });
    for (options, expected) in [(normal, 1), (ignored, 0), (merged, 0)] {
        restore_committed_runtime(&mut tx, &options).await.unwrap();
        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM main.character_activation_runtime")
                .fetch_one(&mut *tx)
                .await
                .unwrap();
        assert_eq!(count, expected);
    }
}
