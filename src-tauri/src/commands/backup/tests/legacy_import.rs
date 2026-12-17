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
async fn editing_a_relocated_memory_survives_restart_reexport_and_repeat_import() {
    let root = tempfile::tempdir().unwrap();
    write_legacy_archive(root.path(), None, false).await;
    let archive = root.path().join("legacy.kokoro");
    let bytes = fs::read(&archive).unwrap();
    let live = root.path().join("live");
    fs::create_dir(&live).unwrap();
    let runtime = bot_import_fixture(&live).await;
    let pool = open_import_pool_without_orchestrator(&live).await.unwrap();
    sqlx::raw_sql(
        "INSERT INTO characters(id,name) VALUES ('other','Local');
         INSERT INTO memories(id,character_id,content,embedding,created_at)
         VALUES (1,'other','other fact',X'',1),(2,'other','second fact',X'',2);",
    )
    .execute(&pool)
    .await
    .unwrap();
    let skip = || bot_import_options(true, ConflictStrategy::Skip);
    assert_eq!(
        import_backup(None, &live, &runtime, &archive, skip())
            .await
            .unwrap()
            .imported_memories,
        2
    );
    let memory = MemoryManager::new(pool.clone());
    memory
        .update_memory(3, "1", "correctedapple 修改后的苹果", 0.87)
        .await
        .unwrap();
    memory
        .update_memory(4, "2", "edited before archival", 0.2)
        .await
        .unwrap();
    memory.delete_memory(4, "2").await.unwrap();
    sqlx::query("DELETE FROM memories WHERE id=2")
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;

    let upgraded = root.path().join("upgraded.kokoro");
    export_data_to_path(&live, &upgraded, None).await.unwrap();
    let second = root.path().join("second");
    fs::create_dir(&second).unwrap();
    let second_runtime = bot_import_fixture(&second).await;
    import_backup(
        None,
        &second,
        &second_runtime,
        &upgraded,
        bot_import_options(true, ConflictStrategy::Overwrite),
    )
    .await
    .unwrap();

    for (directory, service) in [(&live, &runtime), (&second, &second_runtime)] {
        let result = import_backup(None, directory, service, &archive, skip())
            .await
            .unwrap();
        assert_eq!(
            result.imported_memories, 0,
            "the local edit and archive must take precedence"
        );
        let db = open_import_pool_without_orchestrator(directory)
            .await
            .unwrap();
        let memory = MemoryManager::new(db.clone());
        assert_eq!(memory.count_memories("1").await.unwrap(), 1);
        assert_eq!(memory.count_memories("2").await.unwrap(), 0);
        let hit = memory
            .search_memories("correctedapple", 5, "1")
            .await
            .unwrap()
            .remove(0);
        assert_eq!(
            (hit.id, hit.content.as_str(), hit.importance),
            (3, "correctedapple 修改后的苹果", 0.87)
        );
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM memories")
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(count, 3);
        db.close().await;
    }
    assert_eq!(fs::read(archive).unwrap(), bytes);
}

#[tokio::test]
async fn merging_the_same_archive_preserves_local_edits_even_without_an_id_collision() {
    let root = tempfile::tempdir().unwrap();
    write_legacy_archive(
        root.path(),
        Some(r#"[{"id":1,"name":"Alice"},{"id":2,"name":"Bob"}]"#),
        false,
    )
    .await;
    let archive = root.path().join("legacy.kokoro");
    let live = root.path().join("live");
    fs::create_dir(&live).unwrap();
    let pool = open_import_pool_without_orchestrator(&live).await.unwrap();
    sqlx::query("INSERT INTO characters (id,name) VALUES ('target','Alice'),('another','Other')")
        .execute(&pool)
        .await
        .unwrap();
    let runtime = bot_import_fixture(&live).await;
    let merge = |target: &str| {
        let mut options = bot_import_options(true, ConflictStrategy::Skip);
        options.character_merges.push(super::super::CharacterMerge {
            imported_id: "1".into(),
            target_id: target.into(),
        });
        options
    };
    import_backup(None, &live, &runtime, &archive, merge("target"))
        .await
        .unwrap();
    let memory = MemoryManager::new(pool.clone());
    memory
        .update_memory(1, "target", "Local edit", 0.7)
        .await
        .unwrap();
    let repeated = import_backup(None, &live, &runtime, &archive, merge("target"))
        .await
        .unwrap();
    assert_eq!(repeated.imported_memories, 0);
    assert_eq!(memory.count_memories("target").await.unwrap(), 1);
    let separate = import_backup(None, &live, &runtime, &archive, merge("another"))
        .await
        .unwrap();
    assert_eq!(separate.imported_memories, 1);
    assert_eq!(memory.count_memories("another").await.unwrap(), 1);
    assert_eq!(
        memory.list_memories("target", 10, 0).await.unwrap()[0].content,
        "Local edit"
    );
    pool.close().await;
}

#[tokio::test]
async fn upgrading_an_existing_library_recovers_old_edits_with_evidence_only() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    write_legacy_archive(root, None, false).await;
    let archive = root.join("legacy.kokoro");
    let live = root.join("live");
    fs::create_dir(&live).unwrap();
    let runtime = bot_import_fixture(&live).await;
    let db = sqlx::SqlitePool::connect_with(
        SqliteConnectOptions::new()
            .filename(live.join("kokoro.db"))
            .create_if_missing(true),
    )
    .await
    .unwrap();
    let mut old = sqlx::migrate!("./migrations");
    old.migrations.to_mut().retain(|entry| entry.version < 17);
    old.run(&db).await.unwrap();
    sqlx::raw_sql(
        r#"INSERT INTO characters(id,name) VALUES ('other','Other'),('1','Alice'),('2','Bob');
           INSERT INTO memories(id,character_id,content,embedding,created_at,updated_at) VALUES
             (1,'other','local',X'',1,1), (2,'other','other',X'',2,2),
             (3,'1','unrelated same second',X'',1234,1234),
             (4,'1','sakuraapple 苹果',X'',1234,1234),
             (5,'2','edited on a prior version',X'',1234,1235);
           INSERT INTO memory_operations(character_id,memory_id,operation_type,actor,created_at,after_json)
           VALUES ('2',5,'insert_active','memory_pipeline',1234,'{"content":"tsukipear 梨"}');"#,
    ).execute(&db).await.unwrap();
    crate::ai::database_migrations::run(&db).await.unwrap();
    let memory = MemoryManager::new(db.clone());
    memory
        .update_memory(4, "1", "first change", 0.4)
        .await
        .unwrap();
    memory
        .update_memory(4, "1", "newest edit", 0.8)
        .await
        .unwrap();

    for _ in 0..2 {
        let result = import_backup(
            None,
            &live,
            &runtime,
            &archive,
            bot_import_options(true, ConflictStrategy::Skip),
        )
        .await
        .unwrap();
        assert_eq!(result.imported_memories, 0);
    }
    let bound: Vec<(i64, String)> = sqlx::query_as(
        "SELECT id,content FROM memories WHERE import_identity IS NOT NULL ORDER BY id",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(
        bound,
        vec![
            (4, "newest edit".into()),
            (5, "edited on a prior version".into())
        ]
    );
    assert_eq!(memory.count_memories("1").await.unwrap(), 2);
    db.close().await;
}

#[tokio::test]
async fn edited_copy_returning_to_its_original_machine_keeps_the_local_record() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    write_legacy_archive(root, None, false).await;
    let other = root.join("other");
    let source = root.join("source");
    fs::create_dir(&other).unwrap();
    fs::create_dir(&source).unwrap();
    let pool = open_import_pool_without_orchestrator(&other).await.unwrap();
    sqlx::raw_sql("INSERT INTO characters(id,name) VALUES ('existing','Existing');
                   INSERT INTO memories(id,character_id,content,embedding,created_at) VALUES (1,'existing','a',X'',10);")
        .execute(&pool).await.unwrap();
    let runtime = bot_import_fixture(&other).await;
    let skip = || bot_import_options(true, ConflictStrategy::Skip);
    import_backup(None, &other, &runtime, &root.join("legacy.kokoro"), skip())
        .await
        .unwrap();
    MemoryManager::new(pool.clone())
        .update_memory(3, "1", "a distant edit", 0.6)
        .await
        .unwrap();
    pool.close().await;
    let returning = root.join("returning.kokoro");
    export_data_to_path(&other, &returning, None).await.unwrap();
    let pool = open_import_pool_without_orchestrator(&source)
        .await
        .unwrap();
    sqlx::raw_sql("INSERT INTO characters(id,name) VALUES ('1','Alice');
                   INSERT INTO memories(id,character_id,content,embedding,created_at) VALUES (1,'1','sakuraapple 苹果',X'',1234);")
        .execute(&pool).await.unwrap();
    let runtime = bot_import_fixture(&source).await;
    import_backup(None, &source, &runtime, &returning, skip())
        .await
        .unwrap();
    let rows: Vec<(i64, String)> =
        sqlx::query_as("SELECT id,content FROM memories WHERE character_id='1'")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(rows, vec![(1, "sakuraapple 苹果".into())]);
    pool.close().await;
}

#[tokio::test]
async fn newer_archive_can_use_an_id_reserved_by_an_earlier_skip_import() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    let live = root.path().join("destination");
    fs::create_dir(&source).unwrap();
    fs::create_dir(&live).unwrap();
    let archive = root.path().join("history.kokoro");
    let original = open_import_pool_without_orchestrator(&source)
        .await
        .unwrap();
    sqlx::raw_sql(
        "INSERT INTO characters(id,name) VALUES ('incoming','Friend');
         INSERT INTO memories(id,character_id,content,embedding,created_at)
         VALUES (1,'incoming','first',X'',20);",
    )
    .execute(&original)
    .await
    .unwrap();
    let pool = open_import_pool_without_orchestrator(&live).await.unwrap();
    sqlx::raw_sql(
        "INSERT INTO characters(id,name) VALUES ('local','Local');
         INSERT INTO memories(id,character_id,content,embedding,created_at)
         VALUES (1,'local','keep',X'',10);",
    )
    .execute(&pool)
    .await
    .unwrap();
    let runtime = bot_import_fixture(&live).await;
    let import = || {
        import_backup(
            None,
            &live,
            &runtime,
            &archive,
            bot_import_options(true, ConflictStrategy::Skip),
        )
    };
    export_data_to_path(&source, &archive, None).await.unwrap();
    assert_eq!(import().await.unwrap().imported_memories, 1);

    sqlx::query(
        "INSERT INTO memories(id,character_id,content,embedding,created_at,consolidated_from,supersedes)
         VALUES (2,'incoming','second',X'',30,'[1]','[1]')"
    ).execute(&original).await.unwrap();
    original.close().await;
    export_data_to_path(&source, &archive, None).await.unwrap();
    assert_eq!(import().await.unwrap().imported_memories, 1);
    assert_eq!(import().await.unwrap().imported_memories, 0);
    let links: (String, String) =
        sqlx::query_as("SELECT consolidated_from, supersedes FROM memories WHERE content='second'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(links, ("[2]".to_owned(), "[2]".to_owned()));
    let contents: Vec<String> = sqlx::query_scalar("SELECT content FROM memories ORDER BY id")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(contents, ["keep", "first", "second"]);

    sqlx::query("DELETE FROM memories WHERE id=1")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(import().await.unwrap().imported_memories, 0);
    pool.close().await;
}

#[tokio::test]
async fn merging_an_old_owner_keeps_distinct_local_and_incoming_memories_with_the_same_id() {
    let root = tempfile::tempdir().unwrap();
    write_legacy_archive(
        root.path(),
        Some(r#"[{"id":1,"name":"Alice"},{"id":2,"name":"Bob"}]"#),
        false,
    )
    .await;
    let archive = root.path().join("legacy.kokoro");
    let live = root.path().join("live");
    fs::create_dir(&live).unwrap();
    let pool = open_import_pool_without_orchestrator(&live).await.unwrap();
    sqlx::raw_sql(
        "INSERT INTO characters(id,name) VALUES ('local','Alice');
         INSERT INTO memories(id,character_id,content,embedding,created_at) VALUES (1,'local','local fact',X'',1);"
    ).execute(&pool).await.unwrap();
    let runtime = bot_import_fixture(&live).await;
    for expected in [2, 0] {
        let mut options = bot_import_options(true, ConflictStrategy::Skip);
        options.character_merges.push(super::super::CharacterMerge {
            imported_id: "1".into(),
            target_id: "local".into(),
        });
        let result = import_backup(None, &live, &runtime, &archive, options)
            .await
            .unwrap();
        assert_eq!(result.imported_memories, expected);
        let local: Vec<String> = sqlx::query_scalar(
            "SELECT content FROM memories WHERE character_id='local' ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(local, ["local fact", "sakuraapple 苹果"]);
    }
    pool.close().await;
}

#[tokio::test]
async fn skip_keeps_references_and_revision_checks_on_the_moved_memory() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let source = root.join("source");
    let live = root.join("destination");
    fs::create_dir(&source).unwrap();
    fs::create_dir(&live).unwrap();
    let backup = root.join("linked.kokoro");
    let original = open_import_pool_without_orchestrator(&source)
        .await
        .unwrap();
    sqlx::raw_sql(
        r#"INSERT INTO characters(id,name) VALUES ('remote','Source');
           INSERT INTO memories(id,character_id,content,embedding,created_at,updated_at,supersedes,consolidated_from)
              VALUES (1,'remote','old',X'',21,22,NULL,NULL), (4,'remote','new',X'',30,30,'[1]','[1]');
           INSERT INTO memory_candidates(id,character_id,content,canonical_hash,applied_memory_id,created_at)
              VALUES (1,'remote','draft','draft',1,21);
           INSERT INTO memory_evidence(id,character_id,memory_id,candidate_id,source_kind,created_at)
              VALUES (1,'remote',1,1,'chat',21);
           INSERT INTO memory_dream_proposals(id,character_id,proposal_type,status,title,source_memory_ids,
               target_memory_id,source_memory_versions,created_at,updated_at)
              VALUES (1,'remote','conflict_review','pending','pending','[4,1]',1,
                '{"1":{"content_hash":"first","updated_at":22},"4":{"content_hash":"second","updated_at":30}}',31,31);
           INSERT INTO memory_operations(id,character_id,memory_id,operation_type,actor,created_at)
              VALUES (1,'remote',1,'insert_active','pipeline',22);"#,
    ).execute(&original).await.unwrap();
    original.close().await;
    export_data_to_path(&source, &backup, None).await.unwrap();
    let pool = open_import_pool_without_orchestrator(&live).await.unwrap();
    sqlx::raw_sql(
        "INSERT INTO characters(id,name) VALUES ('local','Local');
         INSERT INTO memories(id,character_id,content,embedding,created_at)
              VALUES (1,'local','unrelated',X'',1);",
    )
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;
    let runtime = bot_import_fixture(&live).await;
    for count in [2, 0] {
        let result = import_backup(
            None,
            &live,
            &runtime,
            &backup,
            bot_import_options(true, ConflictStrategy::Skip),
        )
        .await
        .unwrap();
        assert_eq!(result.imported_memories, count);
        let pool = open_import_pool_without_orchestrator(&live).await.unwrap();
        let links: Vec<i64> = sqlx::query_scalar(
            "SELECT memory_id FROM memory_operations UNION ALL SELECT memory_id FROM memory_evidence
             UNION ALL SELECT applied_memory_id FROM memory_candidates
             UNION ALL SELECT target_memory_id FROM memory_dream_proposals
             UNION ALL SELECT json_extract(supersedes,'$[0]') FROM memories WHERE id=4
             UNION ALL SELECT json_extract(consolidated_from,'$[0]') FROM memories WHERE id=4"
        ).fetch_all(&pool).await.unwrap();
        assert_eq!(links, vec![5; 6]);
        let (sources, versions): (String, String) = sqlx::query_as(
            "SELECT source_memory_ids, source_memory_versions FROM memory_dream_proposals WHERE id=1"
        ).fetch_one(&pool).await.unwrap();
        assert_eq!(sources, "[4,5]");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&versions).unwrap(),
            serde_json::json!({
                "5":{"content_hash":"first","updated_at":22},"4":{"content_hash":"second","updated_at":30}
            })
        );
        pool.close().await;
    }
}

#[tokio::test]
async fn skip_relocates_foreign_memory_ids_once_without_touching_the_archive() {
    let root = tempfile::tempdir().unwrap();
    write_legacy_archive(root.path(), None, false).await;
    let archive = root.path().join("legacy.kokoro");
    let bytes = fs::read(&archive).unwrap();
    let live = root.path().join("live");
    fs::create_dir(&live).unwrap();
    let runtime = bot_import_fixture(&live).await;
    let pool = open_import_pool_without_orchestrator(&live).await.unwrap();
    sqlx::query("INSERT INTO characters (id,name) VALUES ('local','Local')")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO memories (id,content,embedding,created_at,character_id) VALUES
        (1,'local one',X'',1,'local'), (2,'local two',X'',2,'local')",
    )
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;

    for expected in [2, 0] {
        let result = import_backup(
            None,
            &live,
            &runtime,
            &archive,
            bot_import_options(true, ConflictStrategy::Skip),
        )
        .await
        .unwrap();
        assert_eq!(result.imported_memories, expected);
        assert_eq!(result.skipped_memories, 0);
        let pool = open_import_pool_without_orchestrator(&live).await.unwrap();
        let rows: Vec<(i64, String, String)> =
            sqlx::query_as("SELECT id,character_id,content FROM memories ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            rows,
            vec![
                (1, "local".into(), "local one".into()),
                (2, "local".into(), "local two".into()),
                (3, "1".into(), "sakuraapple 苹果".into()),
                (4, "2".into(), "tsukipear 梨".into()),
            ]
        );
        let memory = MemoryManager::new(pool.clone());
        assert_eq!(
            memory.search_memories("sakuraapple", 5, "1").await.unwrap()[0].id,
            3
        );
        assert_eq!(
            memory.search_memories("tsukipear", 5, "2").await.unwrap()[0].id,
            4
        );
        pool.close().await;
    }
    assert_eq!(fs::read(archive).unwrap(), bytes);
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
