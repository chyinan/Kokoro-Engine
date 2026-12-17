//! Persisted bot settings, legacy Telegram migration and revision-checked commits.

use super::BotRuntimeService;
use crate::error::KokoroError;
use crate::utils::paths::app_data_dir;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::{OwnedRwLockWriteGuard, RwLock};

pub(crate) const TELEGRAM_BOT_TOKEN_ENV: &str = "TELEGRAM_BOT_TOKEN";
pub(super) const DISCORD_BOT_TOKEN_ENV: &str = "DISCORD_BOT_TOKEN";
pub(super) const LINE_CHANNEL_ACCESS_TOKEN_ENV: &str = "LINE_CHANNEL_ACCESS_TOKEN";
pub(super) const LINE_CHANNEL_SECRET_ENV: &str = "LINE_CHANNEL_SECRET";
pub(super) const WEBHOOK_BEARER_TOKEN_ENV: &str = "KOKORO_WEBHOOK_TOKEN";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(default)]
pub struct BotConfig {
    pub revision: u64,
    pub selected_platform: String,
    pub telegram: crate::telegram::TelegramConfig,
    pub qq: crate::qqbot::QQBotConfig,
    pub discord: DiscordBotConfig,
    pub line: LineBotConfig,
    pub webhook: WebhookBotConfig,
}

impl Default for BotConfig {
    fn default() -> Self {
        Self {
            revision: 0,
            selected_platform: "telegram".to_string(),
            telegram: crate::telegram::TelegramConfig::default(),
            qq: crate::qqbot::QQBotConfig::default(),
            discord: DiscordBotConfig::default(),
            line: LineBotConfig::default(),
            webhook: WebhookBotConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(default)]
pub struct DiscordBotConfig {
    pub enabled: bool,
    pub bot_token: Option<String>,
    pub bot_token_env: Option<String>,
    pub allowed_channel_ids: Vec<String>,
    pub allow_direct_messages: bool,
    pub send_voice_reply: bool,
    pub character_id: Option<String>,
}

impl Default for DiscordBotConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            bot_token: None,
            bot_token_env: Some(DISCORD_BOT_TOKEN_ENV.to_string()),
            allowed_channel_ids: Vec::new(),
            allow_direct_messages: true,
            send_voice_reply: false,
            character_id: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(default)]
pub struct LineBotConfig {
    pub enabled: bool,
    pub channel_access_token: Option<String>,
    pub channel_access_token_env: Option<String>,
    pub channel_secret: Option<String>,
    pub channel_secret_env: Option<String>,
    pub webhook_path: String,
    pub allowed_user_ids: Vec<String>,
    pub character_id: Option<String>,
}

impl Default for LineBotConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            channel_access_token: None,
            channel_access_token_env: Some(LINE_CHANNEL_ACCESS_TOKEN_ENV.to_string()),
            channel_secret: None,
            channel_secret_env: Some(LINE_CHANNEL_SECRET_ENV.to_string()),
            webhook_path: "/line/webhook".to_string(),
            allowed_user_ids: Vec::new(),
            character_id: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(default)]
pub struct WebhookBotConfig {
    pub enabled: bool,
    pub bind_host: String,
    pub port: u16,
    pub endpoint_path: String,
    pub bearer_token: Option<String>,
    pub bearer_token_env: Option<String>,
    pub send_voice_reply: bool,
    pub character_id: Option<String>,
}

impl Default for WebhookBotConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            bind_host: "127.0.0.1".to_string(),
            port: 8787,
            endpoint_path: "/webhook/message".to_string(),
            bearer_token: None,
            bearer_token_env: Some(WEBHOOK_BEARER_TOKEN_ENV.to_string()),
            send_voice_reply: false,
            character_id: None,
        }
    }
}

pub(crate) struct PreparedBotConfigCommit {
    current: OwnedRwLockWriteGuard<BotConfig>,
    next: Option<BotConfig>,
}

impl PreparedBotConfigCommit {
    pub(crate) fn next(&self) -> Option<&BotConfig> {
        self.next.as_ref()
    }

    /// Publish only after the caller has committed the file replacement.
    pub(crate) fn publish(mut self) -> BotConfig {
        if let Some(next) = self.next {
            *self.current = next;
        }
        self.current.clone()
    }
}

impl BotRuntimeService {
    async fn prepare_config(
        &self,
        edit: impl FnOnce(&BotConfig) -> Result<Option<BotConfig>, KokoroError>,
    ) -> Result<PreparedBotConfigCommit, KokoroError> {
        let current = self.config.clone().write_owned().await;
        let mut next = edit(&current)?;
        if let Some(config) = next.as_mut() {
            config.revision = current.revision.checked_add(1).ok_or_else(|| {
                KokoroError::Config("Bot configuration revision is exhausted".to_string())
            })?;
        }
        Ok(PreparedBotConfigCommit { current, next })
    }

    async fn commit_config(
        &self,
        edit: impl FnOnce(&BotConfig) -> Result<Option<BotConfig>, KokoroError>,
    ) -> Result<BotConfig, KokoroError> {
        let commit = self.prepare_config(edit).await?;
        // Keep the write lock through atomic replacement and publication.
        if let Some(next) = commit.next() {
            save_bot_config_file_to_path(&self.config_path, next)?;
        }
        Ok(commit.publish())
    }

    pub(crate) async fn prepare_restored_config(
        &self,
        skip_existing: bool,
        restore: impl FnOnce(&BotConfig) -> Result<Option<BotConfig>, KokoroError>,
    ) -> Result<PreparedBotConfigCommit, KokoroError> {
        self.prepare_config(|current| {
            if skip_existing && self.config_path.exists() {
                return Ok(None);
            }
            restore(current).map(|next| next.map(normalize_bot_config_envs))
        })
        .await
    }

    pub(crate) fn config_path(&self) -> &Path {
        &self.config_path
    }

    async fn commit_config_at_revision(
        &self,
        expected_revision: u64,
        edit: impl FnOnce(&BotConfig) -> BotConfig,
    ) -> Result<BotConfig, KokoroError> {
        self.commit_config(|current| {
            if expected_revision != current.revision {
                return Err(KokoroError::BotConfigConflict(
                    "Bot configuration changed; reload settings before saving".to_string(),
                ));
            }
            Ok(Some(edit(current)))
        })
        .await
    }

    pub async fn save_config(&self, config: BotConfig) -> Result<BotConfig, KokoroError> {
        let _lease = self
            .qq
            .admit_control("save Bot configuration")
            .map_err(KokoroError::ExternalService)?;
        self.commit_config_at_revision(config.revision, |_| normalize_bot_config_envs(config))
            .await
    }

    pub(crate) async fn current_telegram_config(&self) -> (u64, crate::telegram::TelegramConfig) {
        let current = self.config.read().await;
        (current.revision, current.telegram.clone())
    }

    pub(crate) async fn save_telegram_config(
        &self,
        expected_revision: u64,
        config: crate::telegram::TelegramConfig,
    ) -> Result<BotConfig, KokoroError> {
        self.commit_config_at_revision(expected_revision, |current| {
            let mut next = current.clone();
            next.telegram = normalize_telegram_config_env(config);
            next
        })
        .await
    }

    pub(crate) fn shared_config(&self) -> Arc<RwLock<BotConfig>> {
        self.config.clone()
    }

    pub async fn current_config(&self) -> BotConfig {
        self.config.read().await.clone()
    }

    pub async fn respond_to_qq_authorization(
        &self,
        request_id: &str,
        user_openid: &str,
        group_openid: Option<&str>,
        approved: bool,
    ) -> Result<(u64, Option<String>, Option<String>), KokoroError> {
        let _lease = self
            .qq
            .admit_control("QQ authorization decision")
            .map_err(KokoroError::ExternalService)?;
        let request_id = request_id.trim();
        let user_openid = user_openid.trim();
        if request_id.is_empty() || request_id.len() > 256 {
            return Err(KokoroError::ExternalService(
                "invalid QQ authorization request ID".to_string(),
            ));
        }
        if user_openid.is_empty()
            || user_openid.len() > 128
            || !user_openid.chars().all(|character| {
                character.is_ascii_alphanumeric() || matches!(character, '_' | '-')
            })
        {
            return Err(KokoroError::ExternalService(
                "invalid QQ user OpenID".to_string(),
            ));
        }
        let group_openid = group_openid
            .map(str::trim)
            .filter(|value| !value.is_empty());
        if group_openid.is_some_and(|value| {
            value.len() > 128
                || !value.chars().all(|character| {
                    character.is_ascii_alphanumeric() || matches!(character, '_' | '-')
                })
        }) {
            return Err(KokoroError::ExternalService(
                "invalid QQ group OpenID".to_string(),
            ));
        }

        let decision_tx = self
            .qq_authorization_broker
            .take(request_id, user_openid, group_openid)
            .await
            .ok_or_else(|| {
                KokoroError::ExternalService("QQ authorization request is no longer pending".into())
            })?;

        let mut approved_user_openid = None;
        let mut approved_group_openid = None;
        let revision = if approved {
            let result = self
                .commit_config(|current| {
                    let mut next = current.clone();
                    if let Some(group_openid) = group_openid {
                        approved_group_openid = Some(group_openid.to_string());
                        if !next
                            .qq
                            .allowed_group_openids
                            .iter()
                            .any(|allowed| allowed == group_openid)
                        {
                            next.qq.allowed_group_openids.push(group_openid.to_string());
                        }
                    }
                    if group_openid.is_none() || !next.qq.allowed_user_openids.is_empty() {
                        approved_user_openid = Some(user_openid.to_string());
                        if !next
                            .qq
                            .allowed_user_openids
                            .iter()
                            .any(|allowed| allowed == user_openid)
                        {
                            next.qq.allowed_user_openids.push(user_openid.to_string());
                        }
                    }
                    Ok((next != *current).then_some(next))
                })
                .await;
            match result {
                Ok(saved) => saved.revision,
                Err(error) => {
                    let _ = decision_tx.send(false);
                    return Err(error);
                }
            }
        } else {
            self.qq_authorization_broker
                .mark_rejected(user_openid, group_openid)
                .await;
            self.config.read().await.revision
        };
        let _ = decision_tx.send(approved);
        Ok((revision, approved_user_openid, approved_group_openid))
    }
}

pub(crate) fn bot_config_path() -> PathBuf {
    app_data_dir().join("bot_config.json")
}

fn legacy_telegram_config_path() -> PathBuf {
    app_data_dir().join("telegram_config.json")
}

fn load_legacy_telegram_config(
    path: &Path,
) -> Result<Option<crate::telegram::TelegramConfig>, KokoroError> {
    match std::fs::read_to_string(path) {
        Ok(content) => {
            let config = serde_json::from_str::<crate::telegram::TelegramConfig>(&content)
                .map_err(|error| {
                    KokoroError::Config(format!(
                        "Failed to parse legacy Telegram config {}: {}",
                        path.display(),
                        error
                    ))
                })?;
            tracing::debug!(target: "config", "[TELEGRAM] Loaded config from {}", path.display());
            Ok(Some(config))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(KokoroError::Config(format!(
            "Failed to read legacy Telegram config {}: {}",
            path.display(),
            error
        ))),
    }
}

pub(crate) fn telegram_config_has_user_values(config: &crate::telegram::TelegramConfig) -> bool {
    config.enabled
        || config
            .bot_token
            .as_ref()
            .is_some_and(|token| !token.is_empty())
        || !config.allowed_chat_ids.is_empty()
        || config.send_voice_reply
        || config
            .character_id
            .as_ref()
            .is_some_and(|character_id| !character_id.is_empty())
}

fn remove_legacy_telegram_config(path: &Path) -> Result<(), KokoroError> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(KokoroError::Config(format!(
            "Failed to remove legacy Telegram config {}: {}",
            path.display(),
            error
        ))),
    }
}

pub(crate) fn normalize_telegram_config_env(
    mut config: crate::telegram::TelegramConfig,
) -> crate::telegram::TelegramConfig {
    config.bot_token_env = Some(TELEGRAM_BOT_TOKEN_ENV.to_string());
    config
}

pub(crate) fn normalize_bot_config_envs(mut config: BotConfig) -> BotConfig {
    config.telegram = normalize_telegram_config_env(config.telegram);
    config.qq.app_id_env = Some(crate::qqbot::config::QQ_APP_ID_ENV.to_string());
    config.qq.app_secret_env = Some(crate::qqbot::config::QQ_APP_SECRET_ENV.to_string());
    config.discord.bot_token_env = Some(DISCORD_BOT_TOKEN_ENV.to_string());
    config.line.channel_access_token_env = Some(LINE_CHANNEL_ACCESS_TOKEN_ENV.to_string());
    config.line.channel_secret_env = Some(LINE_CHANNEL_SECRET_ENV.to_string());
    config.webhook.bearer_token_env = Some(WEBHOOK_BEARER_TOKEN_ENV.to_string());
    config
}

pub(crate) fn load_bot_config() -> BotConfig {
    let path = bot_config_path();
    let legacy_path = legacy_telegram_config_path();
    load_bot_config_from_paths(&path, &legacy_path)
}

pub(super) fn load_bot_config_from_paths(path: &Path, legacy_path: &Path) -> BotConfig {
    let mut config: BotConfig = crate::config::load_json_config(path, "BOT");
    let mut migrated = false;

    // A committed revision can intentionally clear every Telegram field, including after recovery.
    if config.revision == 0 && !telegram_config_has_user_values(&config.telegram) {
        match load_legacy_telegram_config(legacy_path) {
            Ok(Some(legacy_telegram)) => {
                config.telegram = legacy_telegram;
                migrated = true;
            }
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(
                    target: "bot",
                    "failed to load legacy telegram_config.json for migration: {}",
                    error
                );
            }
        }
    }

    let config = normalize_bot_config_envs(config);
    if migrated {
        if let Err(error) = save_bot_config_file_to_path(path, &config) {
            tracing::warn!(
                target: "bot",
                "failed to migrate telegram_config.json into bot_config.json: {}",
                error
            );
        } else if let Err(error) = remove_legacy_telegram_config(legacy_path) {
            tracing::warn!(
                target: "bot",
                "failed to remove migrated telegram_config.json: {}",
                error
            );
        } else {
            tracing::info!(
                target: "bot",
                "migrated telegram_config.json into bot_config.json"
            );
        }
    }

    config
}

pub(super) fn save_bot_config_file_to_path(
    path: &Path,
    config: &BotConfig,
) -> Result<(), KokoroError> {
    crate::config::save_json_config(path, config, "BOT")
}
