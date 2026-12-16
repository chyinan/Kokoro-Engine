//! ZIP-level migration checks use disposable databases and the desktop restore path.
use super::super::{
    export_data_to_path, import_backup, open_import_pool_without_orchestrator, preview_backup,
    ConflictStrategy,
};
use super::{bot_import_fixture, bot_import_options};
use crate::ai::memory::MemoryManager;
use sqlx::{sqlite::SqliteConnectOptions, Connection, SqliteConnection};
use std::{fs, io::Write, path::Path};
use zip::write::SimpleFileOptions;

async fn write_legacy_archive(root: &Path, profiles: Option<&str>, stable_ids: bool) {
    let database = root.join("old.db");
    let mut db = SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(&database)
            .create_if_missing(true),
    )
    .await
    .unwrap();
    sqlx::raw_sql(include_str!(
        "../../../../migrations/0001_initial_schema.sql"
    ))
    .execute(&mut db)
    .await
    .unwrap();
    if stable_ids {
        sqlx::query("INSERT INTO characters (id, name) VALUES ('alice','SQLite Alice'),('bob','SQLite Bob')").execute(&mut db).await.unwrap();
    } else {
        sqlx::query("DROP TABLE characters")
            .execute(&mut db)
            .await
            .unwrap();
    }
    for (i, text) in [(1, "sakuraapple 苹果"), (2, "tsukipear 梨")] {
        sqlx::query("INSERT INTO memories (id, content, embedding, created_at, importance, character_id, tier) VALUES (?, ?, ?, 1234, 0.9, ?, 'core')")
            .bind(i).bind(text).bind(bincode::serialize(&vec![1_f32, 0_f32]).unwrap()).bind(i.to_string()).execute(&mut db).await.unwrap();
        sqlx::query("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES (?, ?, 'chat', '1', '1')")
            .bind(format!("chat-{i}")).bind(i.to_string()).execute(&mut db).await.unwrap();
        sqlx::query("INSERT INTO conversation_messages (id, conversation_id, role, content, created_at) VALUES (?, ?, 'user', ?, '1')")
            .bind(i).bind(format!("chat-{i}")).bind(format!("question-{i}")).execute(&mut db).await.unwrap();
    }
    db.close().await.unwrap();
    let mut zip = zip::ZipWriter::new(fs::File::create(root.join("legacy.kokoro")).unwrap());
    let options = SimpleFileOptions::default();
    zip.start_file("manifest.json", options).unwrap();
    zip.write_all(br#"{"version":"1","app_version":"0.1.2","created_at":"2026-01-01T00:00:00Z"}"#)
        .unwrap();
    zip.start_file("kokoro.db", options).unwrap();
    zip.write_all(&fs::read(database).unwrap()).unwrap();
    if let Some(data) = profiles {
        zip.start_file("characters.json", options).unwrap();
        zip.write_all(data.as_bytes()).unwrap();
    }
    zip.finish().unwrap();
}

#[tokio::test]
async fn old_manual_automatic_and_transitional_backups_preserve_separate_owners() {
    for (profiles, stable_ids) in [
        (None, false),
        (
            Some(
                r#"{"characters":[{"id":1,"name":"Alice","userNickname":"昵称"},{"id":2,"name":"Bob"}]}"#,
            ),
            false,
        ),
        (
            Some(r#"[{"id":1,"name":"Alice"},{"id":2,"name":"Bob"}]"#),
            false,
        ),
        (
            Some(
                r#"{"characters":[{"id":1,"stableId":"alice","name":"Old Alice"},{"id":2,"stableId":"bob","name":"Old Bob"}]}"#,
            ),
            true,
        ),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        write_legacy_archive(root, profiles, stable_ids).await;
        let backup = root.join("legacy.kokoro");
        let bytes = fs::read(&backup).unwrap();
        let preview = preview_backup(&backup).await.unwrap();
        assert_eq!(preview.characters.len(), 2);
        assert!(preview
            .characters
            .iter()
            .all(|c| c.memory_count == 1 && c.conversation_count == 1));
        let owner = if stable_ids { "alice" } else { "1" };
        let name = &preview
            .characters
            .iter()
            .find(|c| c.id == owner)
            .unwrap()
            .name;
        if stable_ids {
            assert_eq!(name, "SQLite Alice");
        } else if profiles.is_some() {
            assert_eq!(name, "Alice");
        }
        let live = root.join("live");
        fs::create_dir(&live).unwrap();
        let runtime = bot_import_fixture(&live).await;
        if profiles.is_none() {
            let pool = open_import_pool_without_orchestrator(&live).await.unwrap();
            sqlx::query("INSERT INTO characters (id,name,persona) VALUES ('1','Local','keep me')")
                .execute(&pool)
                .await
                .unwrap();
            pool.close().await;
        }
        for strategy in [
            ConflictStrategy::Overwrite,
            ConflictStrategy::Skip,
            ConflictStrategy::Overwrite,
        ] {
            let result = import_backup(
                None,
                &live,
                &runtime,
                &backup,
                bot_import_options(true, strategy),
            )
            .await
            .unwrap();
            assert_eq!(
                result.imported_memories,
                if strategy == ConflictStrategy::Skip {
                    0
                } else {
                    2
                }
            );
            assert_eq!(result.skipped_memories, 0);
            let pool = open_import_pool_without_orchestrator(&live).await.unwrap();
            if profiles.is_none() {
                assert_eq!(
                    sqlx::query_scalar::<_, String>("SELECT persona FROM characters WHERE id='1'")
                        .fetch_one(&pool)
                        .await
                        .unwrap(),
                    "keep me"
                );
            }
            let memory = MemoryManager::new(pool.clone());
            let matches = memory
                .search_memories("sakuraapple", 5, owner)
                .await
                .unwrap();
            assert_eq!(matches.len(), 1);
            assert_eq!(matches[0].content, "sakuraapple 苹果");
            assert_eq!(
                matches[0].embedding,
                bincode::serialize(&vec![1_f32, 0_f32]).unwrap()
            );
            assert_eq!(matches[0].tier, "core");
            assert_eq!(matches[0].importance, 0.9);
            assert_eq!(
                memory
                    .count_memories(if stable_ids { "bob" } else { "2" })
                    .await
                    .unwrap(),
                1
            );
            let question: String = sqlx::query_scalar("SELECT m.content FROM conversation_messages m JOIN conversations c ON m.conversation_id=c.id WHERE c.character_id=?")
                .bind(owner).fetch_one(&pool).await.unwrap();
            assert_eq!(question, "question-1");
            pool.close().await;
        }
        assert_eq!(fs::read(backup).unwrap(), bytes);
    }
}

#[tokio::test]
async fn legacy_memories_can_be_exported_and_restored_again_as_a_current_backup() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    write_legacy_archive(
        root,
        Some(
            r#"{"characters":[{"id":1,"name":"Alice","persona":"Author","userNickname":"昵称"}]}"#,
        ),
        false,
    )
    .await;
    let migrated = root.join("migrated");
    let restored = root.join("restored");
    let upgraded = root.join("current.kokoro");
    for (directory, archive) in [
        (&migrated, root.join("legacy.kokoro")),
        (&restored, upgraded.clone()),
    ] {
        fs::create_dir(directory).unwrap();
        let runtime = bot_import_fixture(directory).await;
        let result = import_backup(
            None,
            directory,
            &runtime,
            &archive,
            bot_import_options(true, ConflictStrategy::Overwrite),
        )
        .await
        .unwrap();
        assert_eq!(result.imported_memories, 2);
        let pool = open_import_pool_without_orchestrator(directory)
            .await
            .unwrap();
        let rows = sqlx::query_as::<_, (String, String, String, String, i64)>(
            "SELECT c.name,c.persona,c.user_nickname,m.content,m.first_seen_at
             FROM memories m JOIN characters c ON m.character_id=c.id WHERE c.id='1'",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            rows,
            vec![(
                "Alice".into(),
                "Author".into(),
                "昵称".into(),
                "sakuraapple 苹果".into(),
                1234
            )]
        );
        assert_eq!(
            MemoryManager::new(pool.clone())
                .count_memories("2")
                .await
                .unwrap(),
            1
        );
        pool.close().await;
        if directory == &migrated {
            let export = export_data_to_path(directory, &upgraded, None)
                .await
                .unwrap();
            assert_eq!(export.stats.memories, 2);
            assert_eq!(preview_backup(&upgraded).await.unwrap().characters.len(), 2);
        }
    }
}
