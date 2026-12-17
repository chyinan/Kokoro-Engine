//! Adapt pre-template backups in their disposable SQLite copy. Both preview
//! and restore must see the same owners before the normal character routing.
use super::{
    read_limited_bytes, table_columns, IMPORT_CHARACTER_SCOPED_TABLES, MAX_BACKUP_RESOURCE_BYTES,
};
use crate::error::KokoroError;
use serde::Deserialize;
use sqlx::{sqlite::SqliteConnectOptions, Connection, SqliteConnection};
use std::{collections::HashSet, fs::File, path::Path};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyCharacter {
    id: serde_json::Value,
    stable_id: Option<String>,
    name: String,
    persona: Option<String>,
    #[serde(alias = "user_nickname")]
    user_nickname: Option<String>,
    #[serde(alias = "source_format")]
    source_format: Option<String>,
    #[serde(alias = "created_at")]
    created_at: Option<i64>,
    #[serde(alias = "updated_at")]
    updated_at: Option<i64>,
}

#[derive(Deserialize)]
struct CharacterList {
    characters: Vec<LegacyCharacter>,
}

fn read_profiles(backup: &Path) -> Result<Vec<LegacyCharacter>, KokoroError> {
    let mut archive = zip::ZipArchive::new(File::open(backup)?)
        .map_err(|e| KokoroError::Validation(format!("Invalid archive: {e}")))?;
    let entry = match archive.by_name("characters.json") {
        Ok(entry) => entry,
        Err(zip::result::ZipError::FileNotFound) => return Ok(Vec::new()),
        Err(error) => return Err(KokoroError::Validation(error.to_string())),
    };
    // Old exports may include base64 avatars. Decode only profile fields.
    let data = read_limited_bytes(
        entry,
        MAX_BACKUP_RESOURCE_BYTES,
        "legacy character profiles",
    )?;
    let parsed = if data.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'[') {
        serde_json::from_slice(&data)
    } else {
        serde_json::from_slice::<CharacterList>(&data).map(|list| list.characters)
    };
    parsed.map_err(|e| KokoroError::Validation(format!("Invalid characters.json: {e}")))
}

pub(super) async fn prepare(
    database: &Path,
    backup: &Path,
) -> Result<HashSet<String>, KokoroError> {
    let mut db =
        SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(database)).await?;
    let columns = table_columns(&mut db, None, "characters").await?;
    // From the template era onward SQLite alone is authoritative, including deletions.
    if columns.contains("template_id") {
        return Ok(HashSet::new());
    }
    let profiles = read_profiles(backup)?;
    let mut tx = db.begin().await?;
    let mut scoped_tables = Vec::new();
    for table in IMPORT_CHARACTER_SCOPED_TABLES {
        if table_columns(&mut tx, None, table)
            .await?
            .contains("character_id")
        {
            scoped_tables.push(*table);
        }
    }
    if columns.is_empty() {
        sqlx::query(
            "CREATE TABLE characters (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, persona TEXT NOT NULL DEFAULT '',
                user_nickname TEXT NOT NULL DEFAULT 'User', source_format TEXT NOT NULL DEFAULT 'manual',
                created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0
            )",
        ).execute(&mut *tx).await?;
    }

    for profile in profiles {
        let old_id = match profile.id {
            serde_json::Value::Number(id) if id.is_u64() => id.to_string(),
            serde_json::Value::String(id) if !id.trim().is_empty() => id,
            _ => {
                return Err(KokoroError::Validation(
                    "Invalid legacy character id".into(),
                ))
            }
        };
        let id = profile
            .stable_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| old_id.clone());
        // Never overwrite a SQLite profile with an older IndexedDB copy.
        sqlx::query(
            "INSERT OR IGNORE INTO characters
             (id, name, persona, user_nickname, source_format, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(profile.name)
        .bind(profile.persona.unwrap_or_default())
        .bind(profile.user_nickname.as_deref().unwrap_or("User"))
        .bind(profile.source_format.as_deref().unwrap_or("manual"))
        .bind(profile.created_at.unwrap_or_default())
        .bind(
            profile
                .updated_at
                .or(profile.created_at)
                .unwrap_or_default(),
        )
        .execute(&mut *tx)
        .await?;

        // The IndexedDB → SQLite transition kept numeric owners on some history rows.
        if old_id != id && old_id.parse::<u64>().is_ok() {
            let has_owner: bool =
                sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM characters WHERE id = ?)")
                    .bind(&old_id)
                    .fetch_one(&mut *tx)
                    .await?;
            if !has_owner {
                for table in &scoped_tables {
                    sqlx::query(&format!(
                        "UPDATE {table} SET character_id = ? WHERE character_id = ?"
                    ))
                    .bind(&id)
                    .bind(&old_id)
                    .execute(&mut *tx)
                    .await?;
                }
            }
        }
    }

    // Automatic exports predate embedded profiles. Retain a separate, selectable
    // instance per historical owner, even when no name or persona was archived.
    let mut placeholders = HashSet::new();
    for table in ["memories", "conversations"] {
        if !scoped_tables.contains(&table) {
            continue;
        }
        let owners: Vec<String> = sqlx::query_scalar(&format!(
            "SELECT DISTINCT character_id FROM {table}
             WHERE character_id NOT IN (SELECT id FROM characters)"
        ))
        .fetch_all(&mut *tx)
        .await?;
        for id in owners {
            // In transitional databases only numeric and default IDs predate
            // SQLite. A missing stable ID still means a deleted character.
            if !columns.is_empty() && id != "default" && id.parse::<u64>().is_err() {
                continue;
            }
            sqlx::query("INSERT INTO characters (id, name) VALUES (?, ?)")
                .bind(&id)
                .bind(format!("Kokoro · {id}"))
                .execute(&mut *tx)
                .await?;
            placeholders.insert(id);
        }
    }
    tx.commit().await?;
    db.close().await?;
    Ok(placeholders)
}
