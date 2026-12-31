//! A deliberately loopback-only host-owned JSON/PCM transport. No connection
//! import, IPC, device, or provider registration. This is the first actual
//! transport seam over the existing compiler, ingress and PCM splitter.
use super::{
    pcm_bridge::{PcmBridge, PcmSlice, MAX_SLICE_BYTES},
    wire::{Evidence, Observation, WireIngress},
    *,
};
use crate::voice_media::{LiveMediaLease, VoiceMediaRegistry};
use futures::{SinkExt, StreamExt};
use std::{
    future::Future,
    net::SocketAddr,
    time::{Duration, Instant},
};
use tokio::net::TcpStream;
use tokio_tungstenite::{
    client_async_with_config,
    tungstenite::{
        client::IntoClientRequest,
        http::{header::AUTHORIZATION, HeaderValue},
        protocol::WebSocketConfig,
        Message, Utf8Bytes,
    },
    WebSocketStream,
};
use tokio_util::sync::CancellationToken;

const MAX_MESSAGE: usize = 4 * MAX_WIRE_AUDIO_BYTES.div_ceil(3) + MAX_TEMPLATE_BYTES;
const MAX_INPUT: usize = MAX_SLICE_BYTES;

/// All fields are supplied by a trusted host after explicit connection, role
/// and media authorization. Deliberately no Debug (a Bearer credential).
pub struct LocalConnection<'a> {
    pub endpoint: SocketAddr,
    pub bearer: Option<&'a str>,
    pub init: InitValues<'a>,
    pub timeout: Duration,
}

#[derive(Debug, PartialEq)]
pub enum LocalEvent {
    /// Exactly one decoded packet held in the splitter. Not receipt of audio.
    Buffered(usize),
    /// Display-only protocol observation; no tool or persistent chat event.
    Metadata(Observation),
    /// Do not read another socket message until this packet is drained.
    Backpressure,
    End,
}

/// Socket ownership does not prove device cleanup. The caller retains its
/// lease and must finish_live_close only after real local owners confirm.
struct CloseFence<'a> {
    registry: &'a VoiceMediaRegistry,
    lease: LiveMediaLease,
}

impl Drop for CloseFence<'_> {
    fn drop(&mut self) {
        self.registry.begin_live_close(&self.lease);
    }
}

pub struct LocalSession<'a> {
    fence: CloseFence<'a>,
    template: &'a CompiledTemplate,
    socket: Option<WebSocketStream<TcpStream>>,
    ingress: WireIngress<'a>,
    pcm: PcmBridge<'a>,
    cancel: CancellationToken,
    timeout: Duration,
    ended: bool,
}

async fn bounded<T>(
    cancel: &CancellationToken,
    deadline: Instant,
    operation: impl Future<Output = Result<T>>,
) -> Result<T> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(invalid("Live transport cancelled")),
        result = tokio::time::timeout_at(deadline.into(), operation) =>
            result.map_err(|_| invalid("Live transport timed out"))?,
    }
}

impl<'a> LocalSession<'a> {
    pub async fn open(
        template: &'a CompiledTemplate,
        registry: &'a VoiceMediaRegistry,
        lease: LiveMediaLease,
        config: LocalConnection<'_>,
        cancel: CancellationToken,
        verify: &'a mut dyn FnMut(Evidence<'_>) -> bool,
    ) -> Result<Self> {
        // No connection attempts unless the trusted host already owns media.
        ensure(
            registry.claim_live_transport(&lease),
            "Live transport already bound or stale",
        )?;
        let fence = CloseFence {
            registry,
            lease: lease.clone(),
        };
        ensure(
            config.endpoint.ip().is_loopback() && config.endpoint.port() != 0,
            "Only explicit numeric loopback endpoints are supported",
        )?;
        ensure(
            !config.timeout.is_zero() && config.timeout <= Duration::from_secs(60),
            "Invalid Live transport timeout",
        )?;
        ensure(
            template.requested_tools() == RequestedTools::None,
            "Live tools are not enabled here",
        )?;
        ensure(
            template.input_format().codec == PcmCodec::S16le,
            "Unsupported Live capture format",
        )?;
        let pcm = PcmBridge::start(registry, lease.clone(), template.output_format())?;
        let deadline = Instant::now() + config.timeout;
        let (mut ingress, init) =
            WireIngress::start(template, registry, lease, config.init, deadline, verify)?;

        // Only compiler-validated fixed path/query, never a server redirect,
        // DNS lookup, imported address, custom header, or automatic retry.
        let mut url = format!("ws://{}{}", config.endpoint, template.path());
        for (index, (key, value)) in template.query().iter().enumerate() {
            url.push(if index == 0 { '?' } else { '&' });
            url.push_str(key);
            url.push('=');
            url.push_str(value);
        }
        let mut request = url
            .into_client_request()
            .map_err(|_| invalid("Invalid Live request"))?;
        if let Some(secret) = config.bearer {
            ensure(
                !secret.is_empty()
                    && secret.len() <= 2048
                    && secret.bytes().all(|byte| byte.is_ascii_graphic()),
                "Invalid Live credential",
            )?;
            let mut value = HeaderValue::from_str(&format!("Bearer {secret}"))
                .map_err(|_| invalid("Invalid Live credential"))?;
            value.set_sensitive(true);
            request.headers_mut().insert(AUTHORIZATION, value);
        }
        let socket_config = WebSocketConfig::default()
            .max_message_size(Some(MAX_MESSAGE))
            .max_frame_size(Some(MAX_MESSAGE))
            .max_write_buffer_size(MAX_MESSAGE * 2);
        let mut socket = bounded(&cancel, deadline, async {
            let tcp = TcpStream::connect(config.endpoint)
                .await
                .map_err(|_| invalid("Live connection failed"))?;
            ensure(
                registry.live_is_current(&fence.lease),
                "Stale Live media lease",
            )?;
            let (socket, _) = client_async_with_config(request, tcp, Some(socket_config))
                .await
                .map_err(|_| invalid("Live WebSocket handshake failed"))?;
            Ok(socket)
        })
        .await?;

        bounded(&cancel, deadline, async {
            ensure(
                registry.live_is_current(&fence.lease),
                "Stale Live media lease",
            )?;
            if let Some(value) = init {
                Self::send(&mut socket, value).await?;
            }
            loop {
                ensure(
                    registry.live_is_current(&fence.lease),
                    "Stale Live media lease",
                )?;
                let raw = Self::read(&mut socket)
                    .await?
                    .ok_or(invalid("Live closed before readiness"))?;
                match ingress.receive(&fence.lease, raw.as_bytes(), Instant::now())? {
                    Observation::Init(value) => {
                        ensure(
                            registry.live_is_current(&fence.lease),
                            "Stale Live media lease",
                        )?;
                        ensure(!cancel.is_cancelled(), "Live transport cancelled")?;
                        Self::send(&mut socket, value).await?
                    }
                    Observation::AwaitConfirmation | Observation::Unmapped => {}
                    Observation::Ready => break Ok(()),
                    _ => break Err(invalid("Live closed before readiness")),
                }
            }
        })
        .await?;
        ensure(!cancel.is_cancelled(), "Live transport cancelled")?;
        ensure(
            registry.live_is_current(&fence.lease),
            "Stale Live media lease",
        )?;

        Ok(Self {
            fence,
            template,
            socket: Some(socket),
            ingress,
            pcm,
            cancel,
            timeout: config.timeout,
            ended: false,
        })
    }

    async fn send(socket: &mut WebSocketStream<TcpStream>, value: Value) -> Result<()> {
        socket
            .send(Message::Text(value.to_string().into()))
            .await
            .map_err(|_| invalid("Live WebSocket send failed"))
    }

    async fn read(socket: &mut WebSocketStream<TcpStream>) -> Result<Option<Utf8Bytes>> {
        loop {
            match socket.next().await {
                Some(Ok(Message::Text(text))) => return Ok(Some(text)),
                Some(Ok(Message::Close(_))) | None => return Ok(None),
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {
                    socket
                        .flush()
                        .await
                        .map_err(|_| invalid("Live WebSocket control failed"))?;
                }
                _ => return Err(invalid("Invalid Live WebSocket message")),
            }
        }
    }

    fn active(&self) -> bool {
        !self.ended
            && !self.cancel.is_cancelled()
            && self.fence.registry.live_is_current(&self.fence.lease)
    }

    fn fence(&mut self) {
        self.ended = true;
        self.fence.registry.begin_live_close(&self.fence.lease);
        self.ingress.stop();
        self.pcm.stop();
    }

    fn terminate(&mut self) {
        self.fence();
        self.socket.take(); // stop the actual network source, not only the lease
    }

    /// Capture receipt is generated and validated upstream, not inferred here.
    /// This method does not capture; only already-authorized bounded PCM is sent.
    pub async fn append(&mut self, pcm: &[u8]) -> Result<()> {
        if !self.active() {
            self.terminate();
            return Err(invalid("Inactive Live transport"));
        }
        let result = async {
            ensure(pcm.len() <= MAX_INPUT, "Oversized Live input frame")?;
            let value = self.template.compile_append(pcm)?;
            bounded(
                &self.cancel,
                Instant::now() + self.timeout,
                Self::send(
                    self.socket
                        .as_mut()
                        .ok_or(invalid("Inactive Live socket"))?,
                    value,
                ),
            )
            .await?;
            ensure(self.active(), "Inactive Live transport")
        }
        .await;
        if result.is_err() {
            self.terminate();
        }
        result
    }

    /// Single host consumer; no background reader or accumulating async queue.
    /// Continues only after all samples of the current packet are handed out.
    pub async fn receive(&mut self) -> Result<LocalEvent> {
        if !self.active() {
            self.terminate();
            return Ok(LocalEvent::End);
        }
        if self.pcm.pending_samples(&self.fence.lease, 0) != 0 {
            return Ok(LocalEvent::Backpressure);
        }
        let result = async {
            let raw = bounded(
                &self.cancel,
                Instant::now() + self.timeout,
                Self::read(
                    self.socket
                        .as_mut()
                        .ok_or(invalid("Inactive Live socket"))?,
                ),
            )
            .await?;
            let Some(raw) = raw else {
                return Ok(LocalEvent::End);
            };
            let observation =
                self.ingress
                    .receive(&self.fence.lease, raw.as_bytes(), Instant::now())?;
            match observation {
                Observation::Pcm { .. } => {
                    ensure(
                        self.pcm.offer(&self.fence.lease, 0, observation)?,
                        "Inactive Live PCM source",
                    )?;
                    Ok(LocalEvent::Buffered(
                        self.pcm.pending_samples(&self.fence.lease, 0),
                    ))
                }
                Observation::PartialText { .. } | Observation::Listen | Observation::Unmapped => {
                    Ok(LocalEvent::Metadata(observation))
                }
                Observation::End | Observation::Stale => Ok(LocalEvent::End),
                _ => Err(invalid("Unexpected Live protocol transition")),
            }
        }
        .await;
        if result.is_ok() && !self.active() {
            self.terminate();
            return Ok(LocalEvent::End);
        }
        if result.is_err() || matches!(result, Ok(LocalEvent::End)) {
            self.terminate();
        }
        result
    }

    /// A trusted serial host may reserve precisely one grant immediately before
    /// each drain. This callback is NOT a capacity snapshot or a played ACK.
    /// The next host integration must bind a real player ticket to this call.
    /// No barge-in generation advance until a provider-specific fence exists:
    /// interrupt the entire connection rather than relabel an in-flight packet.
    pub fn drain(&mut self, reserve: impl FnOnce(usize) -> usize) -> Result<Option<PcmSlice>> {
        if !self.active() {
            self.terminate();
            return Ok(None);
        }
        let maximum = self
            .pcm
            .pending_samples(&self.fence.lease, 0)
            .min(MAX_SLICE_BYTES / 2);
        if maximum == 0 {
            return Ok(None);
        }
        let granted = reserve(maximum);
        // Reservation can run host code that revokes this connection.
        if !self.active() {
            self.terminate();
            return Ok(None);
        }
        if granted > maximum {
            self.terminate();
            return Err(invalid("Invalid Live playout grant"));
        }
        let result = self.pcm.drain(&self.fence.lease, 0, granted);
        if result.is_err() {
            self.terminate();
        }
        if result.is_ok() && !self.active() {
            self.terminate();
            return Ok(None);
        }
        result
    }

    /// Best-effort close-frame emission. Neither this nor a remote receipt
    /// proves that the player's actual device resources have been released.
    pub async fn close(mut self) -> Result<()> {
        self.fence();
        let Some(mut socket) = self.socket.take() else {
            return Ok(());
        };
        bounded(&self.cancel, Instant::now() + self.timeout, async {
            if let Some(value) = self.template.compile_close()? {
                Self::send(&mut socket, value).await?;
            }
            socket
                .close(None)
                .await
                .map_err(|_| invalid("Live WebSocket close failed"))
        })
        .await
    }
}

#[cfg(test)]
#[path = "live_local_socket_tests.rs"]
mod tests;
