//! A configured, local-only HTTP synthesizer. Templates describe data, never code or credentials.
//!
//! Before sending an utterance the application must select a local connection (or a role must bind
//! its exact ID). A template alone cannot name a destination. One bounded JSON POST returns either
//! a complete PCM16 WAV or explicitly declared interleaved PCM16LE frames. HTTP chunk boundaries
//! are not audio framing. The transport never runs Python, opens reference files, probes models,
//! or implements token streaming or full-duplex speech.
use super::cache::MAX_CACHED_AUDIO_BYTES;
use super::config::ProviderConfig;
use super::interface::{
    AudioFormat, Gender, ProviderCapabilities, TtsAudioChunk, TtsAudioStream, TtsEngine, TtsError,
    TtsParams, TtsProvider, VoiceProfile,
};
use async_trait::async_trait;
use bytes::Bytes;
use futures::StreamExt;
use reqwest::{header, Client, Response, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{collections::BTreeMap, future::Future, io::Cursor, net::IpAddr, time::Duration};
use tokio::sync::watch;

const TEMPLATE_PREFIX: &str = "template:";
const MAX_AUDIO_SECONDS: usize = 30;
// File-oriented consumers wrap raw audio in the existing canonical 44-byte WAV header.
const MAX_PCM_BYTES: usize = MAX_CACHED_AUDIO_BYTES - 44;
const MAX_PCM_EVENT_BYTES: usize = 16_384;
const WAV_LIMIT: &str = "TTS WAV exceeds the 1,000,000-byte playback limit";
const PCM_LIMIT: &str = "TTS PCM exceeds the playback byte or duration limit";
const MAX_TEXT: usize = 8192;
const MAX_VALUE: usize = 2048;
const MAX_TEMPLATE: usize = 16 * 1024;
const MAX_BODY: usize = 64 * 1024;

pub(crate) fn is_template_id(id: &str) -> bool {
    id.starts_with(TEMPLATE_PREFIX)
}

pub(super) fn voice_connection(voice: Option<&str>) -> Option<&str> {
    let (id, _) = voice?.split_once('/')?;
    is_template_id(id).then_some(id)
}

pub(super) fn check_voice_binding(
    voice: Option<&str>,
    provider: &dyn TtsProvider,
) -> Result<(), TtsError> {
    if voice_connection(voice)
        .is_some_and(|id| !provider.requires_explicit_binding() || id != provider.id())
    {
        return Err(config_error(
            "The selected voice is not bound to this TTS connection",
        ));
    }
    Ok(())
}

fn config_error(message: &str) -> TtsError {
    TtsError::ConfigError(message.into())
}

fn safe_id(s: &str, extra: &[u8]) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || extra.contains(&c))
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
enum Source {
    #[serde(rename = "utterance.text")]
    Text,
    #[serde(rename = "connection.model")]
    Model,
    #[serde(rename = "voice.id")]
    Voice,
    #[serde(rename = "voice.language")]
    Language,
    #[serde(rename = "voice.server_asset")]
    ServerAsset,
    #[serde(rename = "voice.reference_text")]
    ReferenceText,
    #[serde(rename = "voice.reference_language")]
    ReferenceLanguage,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
enum Driver {
    #[serde(rename = "http-json-wav@1")]
    Wav,
    #[serde(rename = "http-json-pcm-s16le@1")]
    Pcm,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct PcmFormat {
    sample_rate: u32,
    channels: u8,
}

impl PcmFormat {
    fn frame_bytes(self) -> usize {
        usize::from(self.channels) * 2
    }

    fn byte_limit(self) -> usize {
        MAX_PCM_BYTES.min(self.sample_rate as usize * MAX_AUDIO_SECONDS * self.frame_bytes())
    }

    fn audio_format(self) -> AudioFormat {
        AudioFormat::PcmS16Le {
            sample_rate: self.sample_rate,
            channels: self.channels,
        }
    }
}

/// The only fields a shareable template can supply. Connection and voice configuration stay local.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Template {
    schema_version: u32,
    id: String,
    revision: String,
    driver: Driver,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pcm: Option<PcmFormat>,
    path: String,
    bindings: BTreeMap<String, Source>,
    #[serde(default)]
    fixed: BTreeMap<String, Value>,
}

impl Template {
    pub(crate) fn parse(value: &Value) -> Result<Self, TtsError> {
        if value.to_string().len() > MAX_TEMPLATE {
            return Err(config_error("TTS template exceeds 16 KiB"));
        }
        let template: Self = serde_json::from_value(value.clone())
            .map_err(|_| config_error("Invalid TTS template fields or bindings"))?;
        if template.schema_version != 1 {
            return Err(config_error("Unsupported TTS template schema"));
        }
        match (template.driver, template.pcm) {
            (Driver::Wav, None) if value.get("pcm").is_none() => {}
            (Driver::Pcm, Some(format))
                if (8_000..=192_000).contains(&format.sample_rate)
                    && matches!(format.channels, 1 | 2) => {}
            _ => {
                return Err(config_error(
                    "PCM templates require a fixed sample rate (8–192 kHz) and 1 or 2 channels; WAV templates must not declare PCM",
                ));
            }
        }
        if !safe_id(&template.id, b"-_.") || !safe_id(&template.revision, b"-_.") {
            return Err(config_error("Invalid TTS template id or revision"));
        }
        let path = template.path.as_str();
        if path.len() > 256
            || !path.starts_with('/')
            || (path != "/"
                && !path[1..].split('/').all(|s| {
                    !s.is_empty()
                        && s != "."
                        && s != ".."
                        && s.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
                }))
        {
            return Err(config_error(
                "TTS template path must be a simple origin-relative route",
            ));
        }
        if template
            .bindings
            .values()
            .filter(|s| **s == Source::Text)
            .count()
            != 1
            || template.bindings.len() + template.fixed.len() > 32
            || template
                .bindings
                .keys()
                .chain(template.fixed.keys())
                .any(|k| !safe_id(k, b"-_"))
            || template
                .fixed
                .keys()
                .any(|k| template.bindings.contains_key(k))
        {
            return Err(config_error(
                "Invalid TTS request mapping: use unique fields and bind utterance.text once",
            ));
        }
        // Backup redaction removes these object keys recursively. Do not admit
        // mappings that would silently change semantics on backup/restore.
        if template
            .bindings
            .keys()
            .chain(template.fixed.keys())
            .any(|key| crate::config::is_backup_secret_key(key))
        {
            return Err(config_error(
                "TTS request field name is reserved by backup secret redaction",
            ));
        }
        if template.fixed.values().any(|v| match v {
            Value::Bool(_) => false,
            // Configs cross JavaScript IPC. Reject integers that the WebView could silently round.
            Value::Number(n) => !n.as_f64().is_some_and(|f| {
                f.is_finite() && (f.fract() != 0.0 || f.abs() <= 9_007_199_254_740_991.0)
            }),
            Value::String(s) => s.len() > MAX_VALUE,
            _ => true,
        }) {
            return Err(config_error(
                "TTS template constants must be bounded scalar values",
            ));
        }
        Ok(template)
    }
}

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct LocalVoice {
    language: Option<String>,
    server_asset: Option<String>,
    server_asset_revision: Option<String>,
    reference_text: Option<String>,
    reference_language: Option<String>,
}

struct Connection {
    id: String,
    template: Template,
    endpoint: Url,
    model: Option<String>,
    default_voice: Option<String>,
    voice: LocalVoice,
}

impl Connection {
    fn parse(config: &ProviderConfig) -> Result<Self, TtsError> {
        if !config
            .id
            .strip_prefix(TEMPLATE_PREFIX)
            .is_some_and(|id| safe_id(id, b"-_"))
        {
            return Err(config_error(
                "Template connection id must be template:<local-id>",
            ));
        }
        if config.api_key.is_some() || config.api_key_env.is_some() {
            return Err(config_error(
                "Local TTS templates do not accept credentials",
            ));
        }
        let template = Template::parse(
            config
                .extra
                .get("template")
                .ok_or_else(|| config_error("Missing TTS template"))?,
        )?;
        let origin = config
            .base_url
            .as_deref()
            .ok_or_else(|| config_error("Missing local TTS origin"))?;
        let mut endpoint =
            Url::parse(origin).map_err(|_| config_error("Invalid local TTS origin"))?;
        // Parse the literal authority as well as the URL. URL normalization alone
        // would silently accept shorthand/numeric hosts and normalized-away paths.
        let authority = origin.strip_prefix("http://").unwrap_or("");
        let authority = authority.strip_suffix('/').unwrap_or(authority);
        let ip = authority
            .parse::<std::net::SocketAddr>()
            .map(|a| a.ip())
            .ok()
            .or_else(|| {
                let bare = authority
                    .strip_prefix('[')
                    .and_then(|s| s.strip_suffix(']'))
                    .unwrap_or(authority);
                bare.parse::<IpAddr>().ok()
            });
        if !ip.is_some_and(|ip| ip.is_loopback()) || endpoint.port() == Some(0) {
            return Err(config_error("Local TTS origin must be HTTP on a loopback IP, without credentials, path, query or fragment"));
        }
        endpoint.set_path(&template.path);
        let voice: LocalVoice = match config.extra.get("voice") {
            None => LocalVoice::default(),
            Some(value) => serde_json::from_value(value.clone())
                .map_err(|_| config_error("Invalid local TTS voice fields"))?,
        };
        if [
            config.model.as_deref(),
            config.default_voice.as_deref(),
            voice.language.as_deref(),
            voice.server_asset.as_deref(),
            voice.server_asset_revision.as_deref(),
            voice.reference_text.as_deref(),
            voice.reference_language.as_deref(),
        ]
        .into_iter()
        .flatten()
        .any(|v| v.len() > MAX_VALUE)
        {
            return Err(config_error(
                "Local TTS model and voice fields are limited to 2048 bytes",
            ));
        }
        Ok(Self {
            id: config.id.clone(),
            template,
            endpoint,
            model: config.model.clone(),
            default_voice: config.default_voice.clone(),
            voice,
        })
    }

    fn body(&self, text: &str, params: &TtsParams) -> Result<Vec<u8>, TtsError> {
        if text.trim().is_empty() || text.len() > MAX_TEXT {
            return Err(config_error(
                "TTS utterance must be non-empty and at most 8192 UTF-8 bytes",
            ));
        }
        let selected_voice = match params.voice.as_deref() {
            Some(id) if is_template_id(id) => Some(
                id.strip_prefix(&format!("{}/", self.id))
                    .ok_or_else(|| config_error("Voice belongs to another TTS connection"))?,
            ),
            selected => selected.or(self.default_voice.as_deref()),
        };
        let mut fields: Map<String, Value> = self.template.fixed.clone().into_iter().collect();
        for (key, source) in &self.template.bindings {
            let binding = match source {
                Source::Text => Some(text),
                Source::Model => self.model.as_deref(),
                Source::Voice => selected_voice,
                Source::Language => self.voice.language.as_deref(),
                Source::ServerAsset => self.voice.server_asset.as_deref(),
                Source::ReferenceText => self.voice.reference_text.as_deref(),
                Source::ReferenceLanguage => self.voice.reference_language.as_deref(),
            }
            .filter(|v| !v.trim().is_empty() && (*source == Source::Text || v.len() <= MAX_VALUE))
            .ok_or_else(|| {
                config_error(&format!(
                    "Missing or invalid local binding for TTS request field '{key}'"
                ))
            })?;
            fields.insert(key.clone(), Value::String(binding.into()));
        }
        let body =
            serde_json::to_vec(&fields).map_err(|_| config_error("Invalid TTS request data"))?;
        if body.len() > MAX_BODY {
            return Err(config_error("TTS JSON request exceeds 64 KiB"));
        }
        Ok(body)
    }
}

fn validate_wav(bytes: &[u8]) -> Result<(), TtsError> {
    let bad = || {
        TtsError::SynthesisFailed("Expected one complete, non-empty mono or stereo PCM16 WAV (8–192 kHz, at most 30 seconds)".into())
    };
    if !bytes.starts_with(b"RIFF")
        || bytes.get(8..12) != Some(b"WAVE")
        || bytes
            .get(4..8)
            .and_then(|b| b.try_into().ok())
            .map(u32::from_le_bytes)
            .map(u64::from)
            != Some(bytes.len().saturating_sub(8) as u64)
    {
        return Err(bad());
    }
    let reader = hound::WavReader::new(Cursor::new(bytes)).map_err(|_| bad())?;
    let spec = reader.spec();
    if spec.sample_format != hound::SampleFormat::Int
        || spec.bits_per_sample != 16
        || !matches!(spec.channels, 1 | 2)
        || !(8_000..=192_000).contains(&spec.sample_rate)
        || reader.duration() == 0
        || reader.duration() > MAX_AUDIO_SECONDS as u32 * spec.sample_rate
    {
        return Err(bad());
    }
    let data_len = u64::from(reader.len()) * 2;
    // hound leaves the cursor at the data chunk payload. Validate its physical
    // length as well: 16 valid bits in padded 32-bit storage is not PCM16.
    let data = reader.into_inner().position() as usize;
    let declared = bytes
        .get(data.saturating_sub(4)..data)
        .and_then(|v| v.try_into().ok())
        .map(u32::from_le_bytes)
        .map(u64::from);
    if declared != Some(data_len) || data as u64 + data_len > bytes.len() as u64 {
        return Err(bad());
    }
    Ok(())
}

/// Validate template connections before persisting a settings edit; never change or probe a running service here.
pub(super) fn validate_connections(configs: &[ProviderConfig]) -> Result<(), TtsError> {
    let template_ids: std::collections::HashSet<_> = configs
        .iter()
        .filter(|c| c.provider_type == "template_wav")
        .map(|c| c.id.as_str())
        .collect();
    let mut seen = std::collections::HashSet::new();
    for c in configs {
        if template_ids.contains(c.id.as_str()) && !seen.insert(&c.id) {
            return Err(config_error(
                "A local TTS template connection ID must not collide with another provider",
            ));
        }
        if c.provider_type == "template_wav" {
            Connection::parse(c)?;
        }
    }
    Ok(())
}

fn synthesis_error(message: &str) -> TtsError {
    TtsError::SynthesisFailed(message.into())
}

fn failed(error: reqwest::Error) -> TtsError {
    if error.is_timeout() {
        TtsError::Timeout("Local TTS request timed out".into())
    } else {
        synthesis_error("Local TTS request could not be completed")
    }
}

/// The same cancellable request/response read is used by complete WAV and raw PCM.
async fn request_io<T>(
    cancel: &mut Option<watch::Receiver<bool>>,
    operation: impl Future<Output = Result<T, reqwest::Error>>,
) -> Result<T, TtsError> {
    if let Some(cancel) = cancel {
        tokio::select! {
            biased;
            _ = cancel.wait_for(|flag| *flag) => Err(TtsError::Cancelled),
            result = operation => result.map_err(failed),
        }
    } else {
        operation.await.map_err(failed)
    }
}

struct BoundedResponse {
    response: Response,
    cancel: Option<watch::Receiver<bool>>,
    limit: usize,
    limit_message: &'static str,
    received: usize,
}

impl BoundedResponse {
    fn cancelled(&self) -> bool {
        self.cancel.as_ref().is_some_and(|cancel| *cancel.borrow())
    }

    async fn chunk(&mut self) -> Result<Option<Bytes>, TtsError> {
        let chunk = request_io(&mut self.cancel, self.response.chunk()).await?;
        if let Some(chunk) = &chunk {
            if chunk.len() > self.limit - self.received {
                return Err(synthesis_error(self.limit_message));
            }
            self.received += chunk.len();
        }
        Ok(chunk)
    }
}

fn exact_header(
    headers: &header::HeaderMap,
    name: header::HeaderName,
    expected: &[u8],
    required: bool,
) -> bool {
    let mut values = headers.get_all(name).iter();
    match values.next() {
        Some(value) => value.as_bytes().eq_ignore_ascii_case(expected) && values.next().is_none(),
        None => !required,
    }
}

fn validate_pcm_headers(response: &Response, format: PcmFormat) -> Result<(), TtsError> {
    // A raw stream has no internal length/header. Partial-range responses cannot be
    // identified as a complete sentence by examining the body bytes alone.
    if response.status() != StatusCode::OK || response.headers().contains_key(header::CONTENT_RANGE)
    {
        return Err(synthesis_error("Expected a full HTTP 200 PCM response"));
    }
    let headers = response.headers();
    if !exact_header(headers, header::CONTENT_TYPE, b"audio/pcm", true) {
        return Err(synthesis_error(
            "Expected Content-Type: audio/pcm without parameters",
        ));
    }
    if !exact_header(headers, header::CONTENT_ENCODING, b"identity", false) {
        return Err(synthesis_error(
            "Encoded PCM response bodies are not supported",
        ));
    }
    // HTTP dechunking does not decode arbitrary preceding transfer codings.
    // Do not feed such bytes to raw PCM playback, or accept ambiguous framing.
    if !exact_header(headers, header::TRANSFER_ENCODING, b"chunked", false)
        || (headers.contains_key(header::TRANSFER_ENCODING)
            && headers.contains_key(header::CONTENT_LENGTH))
    {
        return Err(synthesis_error(
            "Unsupported or conflicting PCM response framing",
        ));
    }
    if response
        .content_length()
        .is_some_and(|bytes| bytes == 0 || bytes % format.frame_bytes() as u64 != 0)
    {
        return Err(synthesis_error("Expected non-empty, whole PCM frames"));
    }
    Ok(())
}

/// Keep one bounded network chunk plus at most one incomplete sample frame.
/// Group tiny HTTP fragments (~20 ms nominal minimum, except at clean EOF) so a
/// one-byte-fragmenting server cannot create hundreds of thousands of IPC events.
struct PcmStream {
    response: BoundedResponse,
    format: PcmFormat,
    pending: Bytes,
    carry: Vec<u8>,
    eof: bool,
}

impl PcmStream {
    async fn next(mut self) -> Result<Option<(TtsAudioChunk, Self)>, TtsError> {
        if self.response.cancelled() {
            return Err(TtsError::Cancelled);
        }
        if self.eof {
            return Ok(None);
        }

        let frame_bytes = self.format.frame_bytes();
        let min_bytes = (self.format.sample_rate as usize / 50) * frame_bytes;
        let mut data = std::mem::take(&mut self.carry);
        loop {
            if self.response.cancelled() {
                return Err(TtsError::Cancelled);
            }
            if !self.pending.is_empty() {
                let n = self.pending.len().min(MAX_PCM_EVENT_BYTES - data.len());
                data.extend_from_slice(&self.pending.split_to(n));
                if data.len() >= min_bytes {
                    let aligned = data.len() - data.len() % frame_bytes;
                    self.carry = data.split_off(aligned);
                    break;
                }
            }

            match self.response.chunk().await? {
                Some(chunk) => self.pending = chunk,
                None => {
                    if self.response.received == 0 || !data.len().is_multiple_of(frame_bytes) {
                        return Err(synthesis_error(
                            "Empty PCM response or incomplete frame at EOF",
                        ));
                    }
                    if data.is_empty() {
                        return Ok(None);
                    }
                    self.eof = true;
                    break;
                }
            }
        }

        Ok(Some((
            TtsAudioChunk {
                data,
                format: Some(self.format.audio_format()),
                response_id: None,
            },
            self,
        )))
    }
}

pub(super) struct TemplateWav {
    connection: Connection,
    client: Client,
}

impl TemplateWav {
    pub(super) fn new(config: &ProviderConfig) -> Result<Self, TtsError> {
        let connection = Connection::parse(config)?;
        let builder = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30));
        // Do not let a future reqwest compression feature hide a content encoding
        // or erase a Content-Length before strict raw-PCM header validation.
        let builder = if connection.template.pcm.is_some() {
            builder.no_gzip().no_brotli().no_deflate().no_zstd()
        } else {
            builder
        };
        let client = builder
            .build()
            .map_err(|_| config_error("Unable to create local TTS client"))?;
        Ok(Self { connection, client })
    }

    async fn stream(
        &self,
        text: &str,
        params: TtsParams,
        mut cancel: Option<watch::Receiver<bool>>,
    ) -> Result<TtsAudioStream, TtsError> {
        // Retain the original request-level biased cancellation, including when
        // the cancellation sender is already gone, before validating the body.
        if cancel
            .as_ref()
            .is_some_and(|rx| *rx.borrow() || rx.has_changed().is_err())
        {
            return Err(TtsError::Cancelled);
        }
        let body = self.connection.body(text, &params)?;
        let pcm = self.connection.template.pcm;
        let mut request = self
            .client
            .post(self.connection.endpoint.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .body(body);
        if pcm.is_some() {
            request = request
                .header(header::ACCEPT, "audio/pcm")
                .header(header::ACCEPT_ENCODING, "identity");
        }
        let response = request_io(&mut cancel, request.send()).await?;
        if !response.status().is_success() {
            return Err(TtsError::SynthesisFailed(format!(
                "Local TTS returned HTTP {}",
                response.status().as_u16()
            )));
        }
        let (limit, limit_message) = pcm.map_or((MAX_CACHED_AUDIO_BYTES, WAV_LIMIT), |format| {
            (format.byte_limit(), PCM_LIMIT)
        });
        if response.content_length().is_some_and(|n| n > limit as u64) {
            return Err(synthesis_error(limit_message));
        }
        if let Some(format) = pcm {
            validate_pcm_headers(&response, format)?;
        }
        let mut response = BoundedResponse {
            response,
            cancel,
            limit,
            limit_message,
            received: 0,
        };
        if let Some(format) = pcm {
            return Ok(Box::pin(futures::stream::try_unfold(
                PcmStream {
                    response,
                    format,
                    pending: Bytes::new(),
                    carry: Vec::new(),
                    eof: false,
                },
                PcmStream::next,
            )));
        }

        // Preserve the existing WAV contract: publish one complete validated document.
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            data.extend_from_slice(&chunk);
        }
        validate_wav(&data)?;
        Ok(Box::pin(futures::stream::once(async move {
            Ok(TtsAudioChunk {
                data,
                format: Some(AudioFormat::Wav),
                response_id: None,
            })
        })))
    }
}

#[async_trait]
impl TtsProvider for TemplateWav {
    fn id(&self) -> String {
        self.connection.id.clone()
    }
    fn requires_explicit_binding(&self) -> bool {
        true
    }
    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            supports_streaming: self.connection.template.pcm.is_some(),
            ..ProviderCapabilities::default()
        }
    }
    fn output_format(&self) -> Option<AudioFormat> {
        Some(
            self.connection
                .template
                .pcm
                .map_or(AudioFormat::Wav, PcmFormat::audio_format),
        )
    }
    fn sentence_concurrency(&self) -> usize {
        1
    }
    fn voices(&self) -> Vec<VoiceProfile> {
        self.connection
            .default_voice
            .as_deref()
            .into_iter()
            .map(|voice| VoiceProfile {
                voice_id: format!("{}/{voice}", self.connection.id),
                provider_id: self.connection.id.clone(),
                name: voice.to_owned(),
                gender: Gender::Neutral,
                language: self
                    .connection
                    .voice
                    .language
                    .clone()
                    .unwrap_or_else(|| "und".into()),
                // The existing IPC enum groups local synthesizers under Vits; this is not model discovery.
                engine: TtsEngine::Vits,
                extra_params: Default::default(),
            })
            .collect()
    }
    fn cacheable(&self) -> bool {
        !self
            .connection
            .template
            .bindings
            .values()
            .any(|s| *s == Source::ServerAsset)
            || self
                .connection
                .voice
                .server_asset_revision
                .as_deref()
                .is_some_and(|r| !r.trim().is_empty())
    }

    fn cache_key_salt(&self) -> Option<String> {
        serde_json::to_string(&(
            self.connection.endpoint.as_str(),
            &self.connection.template,
            &self.connection.model,
            &self.connection.default_voice,
            &self.connection.voice,
        ))
        .ok()
    }
    async fn is_available(&self) -> bool {
        true
    } // Configured locally; do not probe on listing or routing.
    async fn synthesize(&self, text: &str, params: TtsParams) -> Result<Vec<u8>, TtsError> {
        let mut stream = self.stream(text, params, None).await?;
        // Move the first chunk (the complete document for WAV); collect only for
        // byte-oriented consumers. TtsService wraps raw PCM into WAV for files.
        let mut audio = stream
            .next()
            .await
            .transpose()?
            .map_or_else(Vec::new, |chunk| chunk.data);
        while let Some(chunk) = stream.next().await {
            audio.extend_from_slice(&chunk?.data);
        }
        Ok(audio)
    }
    async fn synthesize_stream(
        &self,
        text: &str,
        params: TtsParams,
    ) -> Result<TtsAudioStream, TtsError> {
        self.stream(text, params, None).await
    }
    async fn synthesize_stream_for_request(
        &self,
        text: &str,
        params: TtsParams,
        _id: &str,
        cancel: watch::Receiver<bool>,
    ) -> Result<TtsAudioStream, TtsError> {
        self.stream(text, params, Some(cancel)).await
    }
}

#[cfg(test)]
mod tests;
