//! External platform workers and the application services they share.

mod config;
mod conversation;
mod discord;
mod http;
pub(crate) mod lifecycle;
mod line;
mod media;
mod webhook;

use crate::ai::context::AIOrchestrator;
use crate::chat::application::ChatService;
use crate::error::KokoroError;
use crate::imagegen::{ImageGenResult, ImageGenService};
use crate::lifecycle::TaskScope;
use crate::qqbot::runtime::{QQConnection, QQConnectionIssue};
use crate::stt::SttService;
use crate::telegram::TelegramService;
use crate::tts::TtsService;
pub(crate) use config::{
    bot_config_path, load_bot_config, normalize_bot_config_envs, telegram_config_has_user_values,
    PreparedBotConfigCommit,
};
pub use config::{BotConfig, DiscordBotConfig, LineBotConfig, WebhookBotConfig};
pub(crate) use conversation::generate_bot_text_reply;
use lifecycle::BotWorker;
pub(crate) use media::audio_metadata as audio_metadata_for_external;
use serde::Serialize;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::watch;
use tokio::sync::RwLock;
pub(crate) use webhook::handle_generic_webhook;

/// Notifications from external platform workflows, delivered by the application host.
pub(crate) enum BotEvent {
    QqAuthorizationRequested(QqAuthorizationPrompt),
    QqAuthorizationExpired(QqAuthorizationPrompt),
    ImageGenerated {
        result: ImageGenResult,
        character_id: String,
        conversation_id: String,
        client_request_id: String,
    },
}

#[derive(Debug, Clone, Serialize, specta::Type)]
pub(crate) struct QqAuthorizationPrompt {
    pub request_id: String,
    pub user_openid: String,
    pub conversation_kind: String,
    pub group_openid: Option<String>,
}

pub(crate) trait BotEvents: Send + Sync {
    fn emit(&self, event: BotEvent) -> Result<(), String>;
}

impl<F> BotEvents for F
where
    F: Fn(BotEvent) -> Result<(), String> + Send + Sync,
{
    fn emit(&self, event: BotEvent) -> Result<(), String> {
        self(event)
    }
}

/// Application-owned services shared by all external platform workers.
#[derive(Clone)]
pub struct BotChatServices {
    chat: Option<BotChatAccess>,
    pub(crate) stt: Option<SttService>,
    pub(crate) tts: Option<TtsService>,
    imagegen: Option<ImageGenService>,
    pub(crate) events: Arc<dyn BotEvents>,
}

#[derive(Clone)]
pub(crate) struct BotChatAccess {
    pub(crate) service: ChatService,
    pub(crate) orchestrator: Arc<AIOrchestrator>,
}

#[derive(Debug, thiserror::Error)]
#[error("Kokoro Engine chat is unavailable.")]
pub(crate) struct BotChatUnavailable;

impl From<BotChatUnavailable> for KokoroError {
    fn from(error: BotChatUnavailable) -> Self {
        Self::ExternalService(error.to_string())
    }
}

impl BotChatServices {
    pub(crate) fn new(
        chat: Option<(ChatService, Arc<AIOrchestrator>)>,
        stt: Option<SttService>,
        tts: Option<TtsService>,
        imagegen: Option<ImageGenService>,
        events: Arc<dyn BotEvents>,
    ) -> Self {
        Self {
            chat: chat.map(|(service, orchestrator)| BotChatAccess {
                service,
                orchestrator,
            }),
            stt,
            tts,
            imagegen,
            events,
        }
    }

    pub(crate) fn chat(&self) -> Result<&BotChatAccess, BotChatUnavailable> {
        self.chat.as_ref().ok_or(BotChatUnavailable)
    }
}

pub(crate) const MAX_GENERIC_WEBHOOK_BODY_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone)]
pub struct BotRuntimeService {
    config: Arc<RwLock<BotConfig>>,
    config_path: Arc<Path>,
    qq_authorization_broker: crate::qqbot::QQAuthorizationBroker,
    qq: BotWorker,
    qq_connection: watch::Sender<QQConnection>,
    discord: BotWorker,
    http: BotWorker,
}

impl BotRuntimeService {
    pub(crate) fn new(config: BotConfig, work: TaskScope, service: TaskScope) -> Self {
        Self::with_config_path(config, work, service, bot_config_path())
    }

    pub(crate) fn with_config_path(
        config: BotConfig,
        work: TaskScope,
        service: TaskScope,
        config_path: PathBuf,
    ) -> Self {
        Self {
            config: Arc::new(RwLock::new(normalize_bot_config_envs(config))),
            config_path: config_path.into(),
            qq_authorization_broker: crate::qqbot::QQAuthorizationBroker::default(),
            qq: BotWorker::new("QQ bot", work.clone(), service.clone()),
            qq_connection: watch::channel(QQConnection::Connecting).0,
            discord: BotWorker::new("Discord bot", work.clone(), service.clone()),
            http: BotWorker::new("Bot HTTP server", work, service),
        }
    }

    pub(crate) fn close_ingress(&self) {
        self.qq.close_ingress();
        self.discord.close_ingress();
        self.http.close_ingress();
    }

    pub(crate) async fn shutdown(&self) -> Result<(), String> {
        self.close_ingress();
        let (qq, discord, http) =
            tokio::join!(self.qq.stop(), self.discord.stop(), self.http.stop());
        let errors: Vec<_> = [qq, discord, http]
            .into_iter()
            .filter_map(Result::err)
            .collect();
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join(", "))
        }
    }

    pub async fn is_discord_running(&self) -> bool {
        self.discord.is_running().await
    }

    pub async fn is_qq_started(&self) -> bool {
        self.qq.is_running().await
    }

    pub async fn is_qq_connected(&self) -> bool {
        self.is_qq_started().await
            && matches!(*self.qq_connection.borrow(), QQConnection::Connected)
    }

    pub async fn is_http_running(&self) -> bool {
        self.http.is_running().await
    }

    pub async fn start_enabled(&self, services: BotChatServices) {
        let (qq, discord, http) = {
            let config = self.config.read().await;
            (
                config.qq.enabled,
                config.discord.enabled,
                config.line.enabled || config.webhook.enabled,
            )
        };
        if qq {
            if let Err(error) = self.start_qq(services.clone()).await {
                tracing::error!(target: "bot::qq", "failed to auto-start QQ bot: {}", error);
            }
        }
        if discord {
            if let Err(error) = self.start_discord(services.clone()).await {
                tracing::error!(target: "bot::discord", "failed to auto-start Discord bot: {}", error);
            }
        }
        if http {
            if let Err(error) = self.start_http(services).await {
                tracing::error!(target: "bot::http", "failed to auto-start Bot HTTP server: {}", error);
            }
        }
    }

    pub async fn start_platform(
        &self,
        platform: &str,
        services: BotChatServices,
    ) -> Result<(), String> {
        match platform {
            "qq" => self.start_qq(services).await,
            "discord" => self.start_discord(services).await,
            "line" | "webhook" => self.start_http(services).await,
            other => Err(format!("Unsupported bot platform runtime: {}", other)),
        }
    }

    pub async fn stop_platform(&self, platform: &str) -> Result<(), String> {
        match platform {
            "qq" => self.qq.stop().await,
            "discord" => self.discord.stop().await,
            "line" | "webhook" => self.http.stop().await,
            other => Err(format!("Unsupported bot platform runtime: {}", other)),
        }
    }

    async fn start_qq(&self, services: BotChatServices) -> Result<(), String> {
        let config = self.config.read().await;
        if !config.qq.enabled {
            return Err("QQ bot is not enabled".to_string());
        }
        if !has_secret(&config.qq.app_id, &config.qq.app_id_env) {
            return Err("No QQ AppID configured".to_string());
        }
        if !has_secret(&config.qq.app_secret, &config.qq.app_secret_env) {
            return Err("No QQ AppSecret configured".to_string());
        }

        drop(config);
        let config = self.config.clone();
        let authorization_broker = self.qq_authorization_broker.clone();
        let connection = self.qq_connection.clone();
        self.qq
            .start(move |ingress| {
                connection.send_replace(QQConnection::Connecting);
                Ok(crate::qqbot::run_qq_gateway(
                    config,
                    authorization_broker,
                    services,
                    connection,
                    ingress,
                ))
            })
            .await
    }

    async fn start_discord(&self, services: BotChatServices) -> Result<(), String> {
        let config = self.config.read().await;
        if !config.discord.enabled {
            return Err("Discord bot is not enabled".to_string());
        }
        let token = crate::config::resolve_api_key(
            &config.discord.bot_token,
            &config.discord.bot_token_env,
        )
        .ok_or("No Discord bot token configured")?;
        drop(config);
        let config = self.config.clone();
        self.discord
            .start(move |ingress| {
                Ok(discord::run_discord_gateway(
                    token, config, services, ingress,
                ))
            })
            .await
    }

    async fn start_http(&self, services: BotChatServices) -> Result<(), String> {
        let config = self.config.read().await;
        if !config.line.enabled && !config.webhook.enabled {
            return Err("LINE and Webhook bots are not enabled".to_string());
        }
        let host: IpAddr = config
            .webhook
            .bind_host
            .parse()
            .map_err(|e| format!("Invalid bind host: {}", e))?;
        let addr = SocketAddr::new(host, config.webhook.port);
        drop(config);
        let config = self.config.clone();
        self.http
            .start(move |ingress| http::bind_http_bot_server(addr, config, services, ingress))
            .await
    }
}

#[derive(Debug, Serialize, specta::Type)]
pub struct BotStatus {
    pub telegram: BotPlatformStatus,
    pub qq: BotPlatformStatus,
    pub discord: BotPlatformStatus,
    pub line: BotPlatformStatus,
    pub webhook: BotPlatformStatus,
}

#[derive(Debug, Serialize, specta::Type)]
pub struct BotPlatformStatus {
    pub enabled: bool,
    pub configured: bool,
    pub running: bool,
    pub connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_issue: Option<QQConnectionIssue>,
}

fn has_secret(value: &Option<String>, env: &Option<String>) -> bool {
    crate::config::resolve_api_key(value, env).is_some()
}

pub(crate) async fn get_bot_status(
    state: &TelegramService,
    runtime: &BotRuntimeService,
) -> BotStatus {
    let config = runtime.current_config().await;
    let telegram_config = &config.telegram;
    let telegram_running = state.is_running().await;
    let qq_running = runtime.is_qq_started().await;
    let qq_connection = *runtime.qq_connection.borrow();
    let discord_running = runtime.is_discord_running().await;
    let http_running = runtime.is_http_running().await;
    BotStatus {
        telegram: BotPlatformStatus {
            enabled: telegram_config.enabled,
            configured: telegram_config.resolve_bot_token().is_some(),
            running: telegram_running,
            connected: telegram_running,
            connection_issue: None,
        },
        qq: BotPlatformStatus {
            enabled: config.qq.enabled,
            configured: has_secret(&config.qq.app_id, &config.qq.app_id_env)
                && has_secret(&config.qq.app_secret, &config.qq.app_secret_env),
            running: qq_running,
            connected: qq_running && matches!(qq_connection, QQConnection::Connected),
            connection_issue: match qq_connection {
                QQConnection::Failed(issue)
                    if config.qq.enabled
                        && (qq_running || issue == QQConnectionIssue::InvalidCredentials) =>
                {
                    Some(issue)
                }
                _ => None,
            },
        },
        discord: BotPlatformStatus {
            enabled: config.discord.enabled,
            configured: has_secret(&config.discord.bot_token, &config.discord.bot_token_env),
            running: discord_running,
            connected: discord_running,
            connection_issue: None,
        },
        line: BotPlatformStatus {
            enabled: config.line.enabled,
            configured: has_secret(
                &config.line.channel_access_token,
                &config.line.channel_access_token_env,
            ) && has_secret(
                &config.line.channel_secret,
                &config.line.channel_secret_env,
            ),
            running: http_running && config.line.enabled,
            connected: http_running && config.line.enabled,
            connection_issue: None,
        },
        webhook: BotPlatformStatus {
            enabled: config.webhook.enabled,
            configured: !config.webhook.endpoint_path.trim().is_empty(),
            running: http_running && config.webhook.enabled,
            connected: http_running && config.webhook.enabled,
            connection_issue: None,
        },
    }
}

#[cfg(test)]
mod config_transaction_tests;
#[cfg(test)]
mod tests;
