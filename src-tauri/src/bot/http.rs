//! Shared HTTP listener for LINE and generic webhooks.

use super::lifecycle::BotIngress;
use super::line::handle_line_webhook;
use super::{
    handle_generic_webhook, BotChatServices, BotChatUnavailable, BotConfig,
    MAX_GENERIC_WEBHOOK_BODY_BYTES,
};
use crate::error::KokoroError;
use bytes::{Buf, BufMut, BytesMut};
use futures::{Stream, StreamExt};
use serde_json::{json, Value};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::sync::RwLock;
use warp::{http::StatusCode, Filter, Reply};

pub(super) fn normalize_path(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return "/".to_string();
    }
    if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{}", trimmed)
    }
}

pub(super) fn json_response(value: Value, status: StatusCode) -> warp::reply::Response {
    warp::reply::with_status(warp::reply::json(&value), status).into_response()
}

pub(super) fn unauthorized(message: &str) -> warp::reply::Response {
    json_response(json!({ "error": message }), StatusCode::UNAUTHORIZED)
}

pub(super) fn bad_request(message: &str) -> warp::reply::Response {
    json_response(json!({ "error": message }), StatusCode::BAD_REQUEST)
}

pub(super) fn server_error(message: &str) -> warp::reply::Response {
    json_response(
        json!({ "error": message }),
        StatusCode::INTERNAL_SERVER_ERROR,
    )
}

pub(super) fn bind_http_bot_server(
    addr: SocketAddr,
    config: Arc<RwLock<BotConfig>>,
    services: BotChatServices,
    ingress: BotIngress,
) -> Result<impl std::future::Future<Output = Result<(), String>> + Send + 'static, String> {
    let stop = ingress.token().clone();
    let route = warp::post()
        .and(warp::path::full())
        .and(warp::header::optional::<String>("authorization"))
        .and(warp::header::optional::<String>("x-line-signature"))
        .and(warp::body::content_length_limit(
            MAX_GENERIC_WEBHOOK_BODY_BYTES as u64,
        ))
        .and(warp::body::stream())
        .and(warp::any().map(move || config.clone()))
        .and(warp::any().map(move || services.clone()))
        .and(warp::any().map(move || ingress.clone()))
        .and_then(handle_http_bot_request)
        .recover(recover_http_bot_rejection);
    let (bound, server) = warp::serve(route)
        .try_bind_with_graceful_shutdown(addr, async move { stop.cancelled().await })
        .map_err(|error| format!("Could not bind Bot HTTP listener at {addr}: {error}"))?;

    tracing::info!(target: "bot::http", "Bot HTTP server listening on {}", bound);
    Ok(async move {
        server.await;
        tracing::info!(target: "bot::http", "Bot HTTP server stopped");
        Ok(())
    })
}

async fn recover_http_bot_rejection(
    rejection: warp::Rejection,
) -> Result<warp::reply::Response, Infallible> {
    let (status, message) = if rejection.find::<warp::reject::PayloadTooLarge>().is_some() {
        (
            StatusCode::PAYLOAD_TOO_LARGE,
            "Webhook body exceeds the configured limit",
        )
    } else if rejection.is_not_found() {
        (StatusCode::NOT_FOUND, "Not found")
    } else {
        (StatusCode::BAD_REQUEST, "Invalid webhook request")
    };
    Ok(json_response(json!({ "error": message }), status))
}

async fn handle_http_bot_request<B>(
    full_path: warp::path::FullPath,
    authorization: Option<String>,
    line_signature: Option<String>,
    body: impl Stream<Item = Result<B, warp::Error>> + Send,
    config: Arc<RwLock<BotConfig>>,
    services: BotChatServices,
    ingress: BotIngress,
) -> Result<warp::reply::Response, Infallible>
where
    B: Buf + Send,
{
    // A connection that has only sent headers cannot hold listener shutdown
    // open by keeping an incomplete request body in flight.
    let stop = ingress.token();
    let body = match tokio::select! {
        biased;
        _ = stop.cancelled() => return Ok(http_bot_stopping()),
        received = buffer_webhook_body(body) => received,
    } {
        Ok(body) => body,
        Err(StatusCode::PAYLOAD_TOO_LARGE) => {
            return Ok(json_response(
                json!({ "error": "Webhook body exceeds the configured limit" }),
                StatusCode::PAYLOAD_TOO_LARGE,
            ));
        }
        Err(_) => return Ok(bad_request("Invalid webhook request")),
    };
    let Some(_lease) = ingress.admit("Webhook request") else {
        return Ok(http_bot_stopping());
    };
    let cfg = config.read().await;
    let path = full_path.as_str();
    let response = if cfg.line.enabled && path == normalize_path(&cfg.line.webhook_path) {
        let line = cfg.line.clone();
        drop(cfg);
        handle_line_webhook(line, line_signature, body, services).await
    } else if cfg.webhook.enabled && path == normalize_path(&cfg.webhook.endpoint_path) {
        let webhook = cfg.webhook.clone();
        drop(cfg);
        handle_generic_webhook(webhook, authorization, body, &services).await
    } else {
        json_response(json!({ "error": "Not found" }), StatusCode::NOT_FOUND)
    };

    Ok(response)
}

fn http_bot_stopping() -> warp::reply::Response {
    json_response(
        json!({ "error": "Bot HTTP service is shutting down" }),
        StatusCode::SERVICE_UNAVAILABLE,
    )
}

async fn buffer_webhook_body<B: Buf>(
    body: impl Stream<Item = Result<B, warp::Error>>,
) -> Result<bytes::Bytes, StatusCode> {
    tokio::pin!(body);
    let mut bytes = BytesMut::new();
    while let Some(fragment) = body.next().await {
        let fragment = fragment.map_err(|_| StatusCode::BAD_REQUEST)?;
        if bytes.len().saturating_add(fragment.remaining()) > MAX_GENERIC_WEBHOOK_BODY_BYTES {
            return Err(StatusCode::PAYLOAD_TOO_LARGE);
        }
        bytes.put(fragment);
    }
    Ok(bytes.freeze())
}

pub(super) fn bot_error_response(error: &KokoroError) -> warp::reply::Response {
    match error {
        KokoroError::ContentBlocked(code) => json_response(
            json!({ "error": code, "code": KokoroError::CONTENT_BLOCKED_CODE }),
            if matches!(
                code.as_str(),
                crate::moderation::IMAGE_UNAVAILABLE | crate::moderation::TEXT_UNAVAILABLE
            ) {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::UNPROCESSABLE_ENTITY
            },
        ),
        KokoroError::ChatPersistence(message) => json_response(
            json!({ "error": message, "code": KokoroError::CHAT_PERSISTENCE_CODE }),
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
        KokoroError::Chat(message) if message.starts_with("chat_request_conflict") => {
            json_response(json!({"error":message}), StatusCode::CONFLICT)
        }
        KokoroError::Validation(message)
            if message.starts_with("chat_request_already_persisted") =>
        {
            json_response(json!({ "error": message }), StatusCode::CONFLICT)
        }
        KokoroError::Validation(message) => bad_request(message),
        KokoroError::Chat(message) if message.starts_with("chat_shutting_down:") => json_response(
            json!({ "error": message, "code": "chat_shutting_down" }),
            StatusCode::SERVICE_UNAVAILABLE,
        ),
        KokoroError::Chat(message)
            if message.starts_with("Character activation is in progress:")
                || message.contains("chat_turn_busy") =>
        {
            json_response(
                json!({ "error": "Character activation is in progress" }),
                StatusCode::SERVICE_UNAVAILABLE,
            )
        }
        _ => server_error(&error.to_string()),
    }
}

pub(super) fn chat_unavailable(error: BotChatUnavailable) -> warp::reply::Response {
    json_response(
        json!({ "error": error.to_string() }),
        StatusCode::SERVICE_UNAVAILABLE,
    )
}
