use super::azure::AzureTtsProvider;
use super::browser::BrowserTTSProvider;
use super::cache::{CacheKey, TtsCache, MAX_CACHED_AUDIO_BYTES};
use super::cloud_base::CloudTTSProvider;
use super::config::{ProviderConfig, TtsSystemConfig};
use super::edge::EdgeTtsProvider;
use super::interface::{
    AudioFormat, ProviderCapabilities, TtsAudioChunk, TtsAudioStream, TtsError, TtsParams,
    TtsProvider, VoiceProfile,
};
use super::local_gpt_sovits::LocalGPTSoVITSProvider;
use super::local_vits::LocalVITSProvider;
use super::omnivoice::OmniVoiceProvider;
use super::openai::OpenAITtsProvider;
use super::openai_realtime::OpenAIRealtimeTtsProvider;
use super::queue::TtsQueue;
use super::router::TtsRouter;
use super::voice_registry::VoiceRegistry;
use crate::lifecycle::TaskScope;

use crate::ai::context::AIOrchestrator;
use crate::chat::runtime::ChatPlaybackScope;
use crate::error::KokoroError;
use crate::hooks::{HookEvent, HookPayload, HookRuntime, TtsHookPayload};
use futures::StreamExt;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::Arc;
use tokio::sync::{watch, Mutex, RwLock};

const MAX_CANCELLED_TTS_REQUESTS: usize = 128;

pub(crate) trait TtsPlayback: Send + Sync {
    fn emit(&self, event: TtsPlaybackEvent) -> Result<(), String>;
}

pub(crate) enum TtsPlaybackEvent {
    Start(TtsStartEvent),
    Audio(TtsAudioEvent),
    End(TtsEndEvent),
    Error(TtsErrorEvent),
    BrowserDelegate(TtsBrowserDelegateEvent),
}

#[derive(Clone, Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "tts:start")]
pub(crate) struct TtsStartEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) media_lease: Option<String>,
    pub(crate) request_id: String,
    text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    chat_scope: Option<ChatPlaybackScope>,
}

#[derive(Clone, Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "tts:audio")]
pub(crate) struct TtsAudioEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) media_lease: Option<String>,
    request_id: String,
    sentence_id: usize,
    sequence: u64,
    response_id: Option<String>,
    format: Option<AudioFormat>,
    data: Vec<u8>,
}

#[derive(Clone, Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "tts:end")]
pub(crate) struct TtsEndEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) media_lease: Option<String>,
    request_id: String,
    text: String,
    status: TtsFinishStatus,
}

#[derive(Clone, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
enum TtsFinishStatus {
    Completed,
    Cancelled,
    Error,
}

#[derive(Clone, Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "tts:error")]
pub(crate) struct TtsErrorEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) media_lease: Option<String>,
    request_id: String,
    error: String,
}

#[derive(Clone, Serialize, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "tts:browser-delegate")]
pub(crate) struct TtsBrowserDelegateEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) media_lease: Option<String>,
    request_id: String,
    sentence_id: usize,
    text: String,
    voice: Option<String>,
    speed: Option<f32>,
    pitch: Option<f32>,
}

// ── Provider Status (for frontend queries) ─────────────

#[derive(Clone, Serialize, specta::Type)]
pub struct ProviderStatus {
    pub id: String,
    pub available: bool,
    pub capabilities: ProviderCapabilities,
}

// ── TtsService ─────────────────────────────────────────

#[derive(Clone)]
pub struct TtsService {
    snapshot_gate: Arc<RwLock<()>>,
    committed_config: Arc<RwLock<TtsSystemConfig>>,
    providers: Arc<RwLock<HashMap<String, Arc<dyn TtsProvider>>>>,
    default_provider: Arc<RwLock<Option<String>>>,
    voice_registry: Arc<RwLock<VoiceRegistry>>,
    cache: Arc<RwLock<TtsCache>>,
    requests: Arc<Mutex<TtsRequests>>,
    _queue: Arc<TtsQueue>,
    process_scope: Option<TaskScope>,
    cache_enabled: bool,
}

struct PreparedTtsConfig {
    providers: HashMap<String, Arc<dyn TtsProvider>>,
    default_provider: Option<String>,
    voice_registry: VoiceRegistry,
}

#[derive(Clone)]
pub(crate) struct TtsExecutionSnapshot {
    provider_id: String,
    provider: Option<Arc<dyn TtsProvider>>,
    params: TtsParams,
}
impl std::fmt::Debug for TtsExecutionSnapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TtsExecutionSnapshot")
            .finish_non_exhaustive()
    }
}
impl PartialEq for TtsExecutionSnapshot {
    fn eq(&self, other: &Self) -> bool {
        self.provider_id == other.provider_id
            && match (&self.provider, &other.provider) {
                (Some(left), Some(right)) => Arc::ptr_eq(left, right),
                (None, None) => true,
                _ => false,
            }
            && serde_json::to_value(&self.params).ok() == serde_json::to_value(&other.params).ok()
    }
}
impl Eq for TtsExecutionSnapshot {}
impl TtsExecutionSnapshot {
    fn provider(&self) -> Result<&Arc<dyn TtsProvider>, String> {
        let provider = self.provider.as_ref().ok_or_else(|| {
            format!(
                "TTS provider {} was unavailable when this turn started",
                self.provider_id
            )
        })?;
        super::template_wav::check_voice_binding(self.params.voice.as_deref(), provider.as_ref())
            .map_err(|e| e.to_string())?;
        Ok(provider)
    }

    pub(crate) async fn synthesize(&self, text: &str) -> Result<Vec<u8>, String> {
        check_speech_text(text).await?;
        let provider = self.provider()?;
        let output_format = provider.output_format();
        let mut stream = provider
            .synthesize_stream(text, self.params.clone())
            .await
            .map_err(|error| error.to_string())?;
        let mut audio = Vec::new();
        while let Some(chunk) = stream.next().await {
            audio.extend_from_slice(&chunk.map_err(|error| error.to_string())?.data);
        }
        match output_format {
            Some(AudioFormat::PcmS16Le {
                sample_rate,
                channels,
            }) => wrap_pcm_s16le_as_wav(&audio, sample_rate, channels),
            _ => Ok(audio),
        }
    }
}

struct ActiveTtsRequest {
    request_id: String,
    cancel: watch::Sender<bool>,
}

#[derive(Default)]
struct TtsRequests {
    active: Option<ActiveTtsRequest>,
    cancelled: VecDeque<String>,
}

impl Default for TtsService {
    fn default() -> Self {
        Self::new()
    }
}

impl TtsService {
    pub(crate) async fn execution_snapshot(
        &self,
        speech: Option<&crate::characters::activation::ResolvedTts>,
        profile: Option<&crate::characters::manifest::CharacterTtsProfile>,
    ) -> Option<Arc<TtsExecutionSnapshot>> {
        let _snapshot = self.snapshot_gate.read().await;
        let resolved = if let Some(profile) = profile {
            Some(crate::characters::activation::resolve_tts(
                Some(profile),
                &*self.committed_config.read().await,
                &[],
            ))
        } else {
            None
        };
        self.capture_execution_snapshot(resolved.as_ref().or(speech))
            .await
    }

    /// Resolve the bound role's speech policy and provider under the same config gate.
    pub(crate) async fn role_execution_snapshot(
        &self,
        profile: &crate::characters::manifest::CharacterTtsProfile,
    ) -> (
        crate::characters::activation::ResolvedTts,
        Option<Arc<TtsExecutionSnapshot>>,
    ) {
        let _snapshot = self.snapshot_gate.read().await;
        let speech = crate::characters::activation::resolve_tts(
            Some(profile),
            &*self.committed_config.read().await,
            &crate::characters::activation::allowlisted_local_tts_presets(),
        );
        let snapshot = self.capture_execution_snapshot(Some(&speech)).await;
        (speech, snapshot)
    }

    /// Caller holds snapshot_gate so config resolution and provider capture agree.
    async fn capture_execution_snapshot(
        &self,
        speech: Option<&crate::characters::activation::ResolvedTts>,
    ) -> Option<Arc<TtsExecutionSnapshot>> {
        use crate::characters::activation::ResolvedTtsMode;
        if speech.is_some_and(|speech| {
            matches!(
                speech.mode,
                ResolvedTtsMode::TextOnly | ResolvedTtsMode::LocalPresetConfirmation
            )
        }) {
            return None;
        }
        let browser = speech.is_some_and(|speech| speech.mode == ResolvedTtsMode::Browser);
        let id = match speech.and_then(|speech| speech.provider_id.clone()) {
            Some(id) => id,
            None if browser => "browser".into(),
            None => self.default_provider.read().await.clone()?,
        };
        let provider = self.providers.read().await.get(&id).cloned().or_else(|| {
            // Browser speech is a fixed frontend delegation even if no Rust
            // provider was registered. Never resolve it again after the model.
            browser.then(|| Arc::new(BrowserTTSProvider::new()) as Arc<dyn TtsProvider>)
        });
        let params = TtsParams {
            voice: speech.and_then(|speech| speech.voice.clone()),
            speed: speech
                .and_then(|speech| speech.speed)
                .map(|value| value as f32),
            pitch: speech
                .and_then(|speech| speech.pitch)
                .map(|value| value as f32),
            ..Default::default()
        };
        Some(Arc::new(TtsExecutionSnapshot {
            provider_id: id,
            provider,
            params,
        }))
    }
    pub fn new() -> Self {
        Self {
            snapshot_gate: Arc::default(),
            committed_config: Arc::default(),
            providers: Arc::new(RwLock::new(HashMap::new())),
            default_provider: Arc::new(RwLock::new(None)),
            voice_registry: Arc::new(RwLock::new(VoiceRegistry::new())),
            cache: Arc::new(RwLock::new(TtsCache::new(500, 3600))),
            requests: Arc::new(Mutex::new(TtsRequests::default())),
            _queue: Arc::new(TtsQueue::new(3)),
            process_scope: None,
            cache_enabled: true,
        }
    }

    /// Initialize TtsService from a config, building and registering all providers.
    pub async fn init_from_config(config: &TtsSystemConfig) -> Self {
        Self::initialize(config, None).await
    }

    pub(crate) async fn init_from_config_with_scope(
        config: &TtsSystemConfig,
        scope: TaskScope,
    ) -> Self {
        Self::initialize(config, Some(scope)).await
    }

    async fn initialize(config: &TtsSystemConfig, process_scope: Option<TaskScope>) -> Self {
        let service = Self {
            snapshot_gate: Arc::default(),
            committed_config: Arc::new(RwLock::new(config.clone())),
            providers: Arc::new(RwLock::new(HashMap::new())),
            default_provider: Arc::new(RwLock::new(config.default_provider.clone())),
            voice_registry: Arc::new(RwLock::new(VoiceRegistry::new())),
            cache: Arc::new(RwLock::new(TtsCache::new(
                config.cache.max_entries,
                config.cache.ttl_secs,
            ))),
            requests: Arc::new(Mutex::new(TtsRequests::default())),
            _queue: Arc::new(TtsQueue::new(config.queue.max_concurrent)),
            process_scope,
            cache_enabled: config.cache.enabled,
        };

        let template_config = super::template_wav::validate_connections(&config.providers);
        if let Err(error) = &template_config {
            tracing::warn!(target: "tts", "Template TTS configuration not loaded: {error}");
        }
        for provider_config in &config.providers {
            if template_config.is_err()
                && (provider_config.provider_type == "template_wav"
                    || config.providers.iter().any(|candidate| {
                        candidate.provider_type == "template_wav"
                            && candidate.id == provider_config.id
                    }))
            {
                continue;
            }
            if !provider_config.enabled {
                tracing::info!(target: "tts", "Skipping disabled provider: {}", provider_config.id);
                continue;
            }

            match service.build_provider(provider_config).await {
                Some(provider) => {
                    tracing::info!(target: "tts", "Registering provider: {}", provider_config.id);
                    service.register_provider(provider).await;
                }
                None => {
                    tracing::error!(
                        target: "tts",
                        "Failed to build provider '{}' (type: {}). Check config and API keys.",
                        provider_config.id, provider_config.provider_type
                    );
                }
            }
        }

        service
    }

    /// Build a provider from config.
    async fn build_provider(&self, config: &ProviderConfig) -> Option<Arc<dyn TtsProvider>> {
        match config.provider_type.as_str() {
            "template_wav" => super::template_wav::TemplateWav::new(config)
                .ok()
                .map(|p| Arc::new(p) as Arc<dyn TtsProvider>),
            "headtts" => Some(Arc::new(super::head_tts::HeadTts::new(config))),
            "openai" => {
                OpenAITtsProvider::from_config(config).map(|p| Arc::new(p) as Arc<dyn TtsProvider>)
            }
            "openai_realtime" => OpenAIRealtimeTtsProvider::from_config(config)
                .map(|p| Arc::new(p) as Arc<dyn TtsProvider>),
            "edge_tts" => EdgeTtsProvider::from_config(config)
                .await
                .map(|p| Arc::new(p) as Arc<dyn TtsProvider>),
            "browser" => {
                BrowserTTSProvider::from_config(config).map(|p| Arc::new(p) as Arc<dyn TtsProvider>)
            }
            "local_vits" => {
                LocalVITSProvider::from_config(config).map(|p| Arc::new(p) as Arc<dyn TtsProvider>)
            }
            "gpt_sovits" => LocalGPTSoVITSProvider::from_config(config)
                .map(|p| Arc::new(p) as Arc<dyn TtsProvider>),
            "omnivoice" => OmniVoiceProvider::from_config(config).map(|provider| {
                Arc::new(provider.with_scope(self.process_scope.clone())) as Arc<dyn TtsProvider>
            }),
            "azure" => {
                AzureTtsProvider::from_config(config).map(|p| Arc::new(p) as Arc<dyn TtsProvider>)
            }
            "elevenlabs" => CloudTTSProvider::elevenlabs_style(config)
                .map(|p| Arc::new(p) as Arc<dyn TtsProvider>),
            other => {
                tracing::error!(target: "tts", "Unknown provider type: {}", other);
                None
            }
        }
    }

    /// Register a provider and its voices.
    pub async fn register_provider(&self, provider: Arc<dyn TtsProvider>) {
        let _snapshot = self.snapshot_gate.write().await;
        let id = provider.id();
        let voices = provider.voices();

        // Register voices
        {
            let mut registry = self.voice_registry.write().await;
            registry.register_all(voices);
        }

        // Set as default if it's the first one and no default is configured
        {
            let providers = self.providers.read().await;
            if !provider.requires_explicit_binding()
                && providers
                    .values()
                    .all(|existing| existing.requires_explicit_binding())
            {
                let mut default = self.default_provider.write().await;
                if default.is_none() {
                    *default = Some(id.clone());
                }
            }
        }

        let mut providers = self.providers.write().await;
        providers.insert(id, provider);
    }

    /// Main synthesis method with cache → queue → route → synthesize pipeline.
    pub(crate) async fn speak(
        &self,
        playback: &dyn TtsPlayback,
        hooks: Option<&HookRuntime>,
        text: String,
        provider_id: Option<String>,
        params: Option<TtsParams>,
        request_id: String,
    ) -> Result<(), String> {
        check_speech_text(&text).await?;
        let Some(cancel) = self.register_request(&request_id).await else {
            return Ok(());
        };

        let result = self
            .speak_request(
                playback,
                hooks,
                text,
                provider_id,
                params.unwrap_or_default(),
                request_id,
                &cancel,
                None,
                None,
            )
            .await;

        let mut requests = self.requests.lock().await;
        if requests
            .active
            .as_ref()
            .is_some_and(|current| current.cancel.same_channel(&cancel))
        {
            requests.active = None;
        }
        result
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn speak_snapshot(
        &self,
        playback: &dyn TtsPlayback,
        hooks: Option<&HookRuntime>,
        text: String,
        request_id: String,
        snapshot: Arc<TtsExecutionSnapshot>,
        scope: &ChatPlaybackScope,
        selection: &AIOrchestrator,
    ) -> Result<(), String> {
        check_speech_text(&text).await?;
        let cancel = {
            let Ok(_activation) = selection.enter_chat_turn() else {
                return Ok(());
            };
            let _selection = selection.selection.conversation_switch_lock.lock().await;
            if !scope.matches_selection(selection).await {
                return Ok(());
            }
            // Only short in-memory registration is covered. A late A request cannot
            // replace a B request registered after the selection changed.
            let Some(cancel) = self.register_request(&request_id).await else {
                return Ok(());
            };
            cancel
        };
        let result = self
            .speak_request(
                playback,
                hooks,
                text,
                None,
                snapshot.params.clone(),
                request_id,
                &cancel,
                Some(&snapshot),
                Some((scope, selection)),
            )
            .await;
        let mut requests = self.requests.lock().await;
        if requests
            .active
            .as_ref()
            .is_some_and(|current| current.cancel.same_channel(&cancel))
        {
            requests.active = None;
        }
        result
    }

    pub async fn cancel_request(&self, request_id: Option<&str>) -> bool {
        let mut requests = self.requests.lock().await;
        if let Some(current) = requests
            .active
            .as_ref()
            .filter(|current| request_id.is_none_or(|id| id == current.request_id))
        {
            current.cancel.send_replace(true);
            return true;
        }

        let Some(request_id) = request_id else {
            return false;
        };
        if !requests.cancelled.iter().any(|id| id == request_id) {
            if requests.cancelled.len() >= MAX_CANCELLED_TTS_REQUESTS {
                requests.cancelled.pop_front();
            }
            requests.cancelled.push_back(request_id.to_string());
        }
        true
    }

    async fn register_request(&self, request_id: &str) -> Option<watch::Sender<bool>> {
        let mut requests = self.requests.lock().await;
        if let Some(index) = requests.cancelled.iter().position(|id| id == request_id) {
            requests.cancelled.remove(index);
            return None;
        }

        let cancel = watch::Sender::new(false);
        if let Some(previous) = requests.active.replace(ActiveTtsRequest {
            request_id: request_id.to_owned(),
            cancel: cancel.clone(),
        }) {
            previous.cancel.send_replace(true);
        }
        Some(cancel)
    }

    async fn publish_playback_start(
        &self,
        cancel: &watch::Sender<bool>,
        emit_start: impl FnOnce(&str) -> Result<(), String>,
    ) -> Result<bool, String> {
        let requests = self.requests.lock().await;
        let Some(current) = requests
            .active
            .as_ref()
            .filter(|current| current.cancel.same_channel(cancel) && !*cancel.borrow())
        else {
            return Ok(false);
        };
        let request_id = &current.request_id;
        // A replacement or cancellation must wait until ownership and tts:start are published.
        emit_start(request_id)?;
        Ok(true)
    }

    #[allow(clippy::too_many_arguments)]
    async fn speak_request(
        &self,
        playback: &dyn TtsPlayback,
        hooks: Option<&HookRuntime>,
        text: String,
        preferred_provider_id: Option<String>,
        params: TtsParams,
        request_id: String,
        cancellation: &watch::Sender<bool>,
        snapshot: Option<&TtsExecutionSnapshot>,
        chat_scope: Option<(&ChatPlaybackScope, &AIOrchestrator)>,
    ) -> Result<(), String> {
        let mut cancel = cancellation.subscribe();
        let (route, provider) = if let Some(snapshot) = snapshot {
            let provider = snapshot.provider()?.clone();
            (
                super::router::RouteResult {
                    provider_id: snapshot.provider_id.clone(),
                    score: 1.0,
                },
                provider,
            )
        } else {
            let router = TtsRouter::new(self.providers.clone(), self.default_provider.clone());
            let route = router
                .select_provider_for_voice(
                    preferred_provider_id.as_deref(),
                    params.required_capabilities.as_ref(),
                    params.voice.as_deref(),
                )
                .await
                .map_err(|error| error.to_string())?;
            let provider = self
                .providers
                .read()
                .await
                .get(&route.provider_id)
                .cloned()
                .ok_or_else(|| format!("Provider {} not found", route.provider_id))?;

            super::template_wav::check_voice_binding(params.voice.as_deref(), provider.as_ref())
                .map_err(|e| e.to_string())?;
            (route, provider)
        };

        if *cancel.borrow() {
            return Ok(());
        }

        if let Some(hooks) = hooks {
            hooks
                .emit_best_effort(
                    &HookEvent::BeforeTtsPlay,
                    &HookPayload::Tts(TtsHookPayload {
                        text: text.clone(),
                        provider_id: Some(route.provider_id.clone()),
                    }),
                )
                .await;
        }

        if let Some((scope, selection)) = chat_scope {
            if !scope.is_selected(selection).await {
                return Ok(());
            }
        }
        if !self
            .publish_playback_start(cancellation, |request_id| {
                playback.emit(TtsPlaybackEvent::Start(TtsStartEvent {
                    media_lease: None,
                    request_id: request_id.to_owned(),
                    text: text.clone(),
                    chat_scope: chat_scope.map(|(scope, _)| scope.clone()),
                }))
            })
            .await?
        {
            return Ok(());
        }

        let sentences: Vec<(usize, String)> = split_sentences(&text)
            .into_iter()
            .map(str::to_string)
            .filter(|sentence| !sentence.trim().is_empty())
            .enumerate()
            .map(|(index, sentence)| (index + 1, sentence))
            .collect();
        let concurrency = provider.sentence_concurrency().max(1);
        let provider_id = route.provider_id.clone();
        let provider_for_stream = provider.clone();
        let provider_output_format = provider.output_format();
        let params_for_stream = params.clone();
        let request_for_stream = request_id.clone();
        let cancel_template = cancel.clone();
        let service = self.clone();

        let mut sentences = futures::stream::iter(sentences)
            .map(move |(sentence_id, sentence)| {
                let params = params_for_stream.clone();
                let provider = provider_for_stream.clone();
                let provider_id = provider_id.clone();
                let request_id = request_for_stream.clone();
                let mut sentence_cancel = cancel_template.clone();
                let service = service.clone();
                async move {
                    if *sentence_cancel.borrow() {
                        return Err(TtsError::Cancelled);
                    }

                    let cache_key = if service.cache_enabled && provider.cacheable() {
                        let cache_key = CacheKey::new(
                            &sentence,
                            params.voice.as_deref().unwrap_or_default(),
                            &provider_id,
                            params.speed,
                            params.pitch,
                            cache_variant_hash(provider.as_ref(), &params).as_deref(),
                        );
                        let cached = service.cache.write().await.get(&cache_key);
                        if let Some(audio) = cached {
                            let chunk = TtsAudioChunk {
                                data: audio,
                                format: provider.output_format(),
                                response_id: None,
                            };
                            let stream = futures::stream::once(async move { Ok(chunk) });
                            return Ok((
                                sentence_id,
                                sentence,
                                Some(Box::pin(stream) as TtsAudioStream),
                                None,
                            ));
                        }
                        Some(cache_key)
                    } else {
                        None
                    };

                    let provider_cancel = sentence_cancel.clone();
                    let stream_result = tokio::select! {
                        _ = wait_until_cancelled(&mut sentence_cancel) => Err(TtsError::Cancelled),
                        result = provider.synthesize_stream_for_request(
                            &sentence,
                            params.clone(),
                            &request_id,
                            provider_cancel,
                        ) => result,
                    };
                    match stream_result {
                        Ok(stream) => Ok((sentence_id, sentence, Some(stream), cache_key)),
                        Err(TtsError::BrowserDelegate) => Ok((sentence_id, sentence, None, None)),
                        Err(error) => Err(error),
                    }
                }
            })
            .buffered(concurrency);

        let mut sequence = 0_u64;
        let mut synthesis_error: Option<String> = None;
        let mut cancelled = false;
        'sentences: while let Some(result) = sentences.next().await {
            if *cancel.borrow()
                || match chat_scope {
                    Some((scope, selection)) => !scope.is_selected(selection).await,
                    None => false,
                }
            {
                cancelled = true;
                provider.cancel_request(&request_id).await;
                break;
            }
            match result {
                Ok((sentence_id, _sentence, Some(mut audio_stream), cache_key)) => {
                    let mut cache_fill = cache_key.map(|key| (key, Vec::new()));
                    loop {
                        tokio::select! {
                            _ = wait_until_cancelled(&mut cancel) => {
                                cancelled = true;
                                provider.cancel_request(&request_id).await;
                                break;
                            }
                            chunk = audio_stream.next() => {
                                match chunk {
                                    Some(Ok(chunk)) if chunk.data.is_empty() => continue,
                                    Some(Ok(chunk)) => {
                                        if let Some((scope, selection)) = chat_scope {
                                            if !scope.is_selected(selection).await {
                                                cancelled = true;
                                                provider.cancel_request(&request_id).await;
                                                break;
                                            }
                                        }
                                        if let Some((_, audio)) = &mut cache_fill {
                                            if chunk.data.len() <= MAX_CACHED_AUDIO_BYTES - audio.len() {
                                                audio.extend_from_slice(&chunk.data);
                                            } else {
                                                // Drop the prefix and never cache a suffix of this sentence.
                                                cache_fill = None;
                                            }
                                        }
                                        sequence += 1;
                                        if let Err(error) = playback.emit(TtsPlaybackEvent::Audio(TtsAudioEvent {
                                            media_lease: None,
                                            request_id: request_id.clone(),
                                            sentence_id,
                                            sequence,
                                            response_id: chunk.response_id,
                                            format: chunk.format.or_else(|| provider_output_format.clone()),
                                            data: chunk.data,
                                        })) {
                                            synthesis_error = Some(format!("failed to deliver TTS audio: {error}"));
                                            provider.cancel_request(&request_id).await;
                                            break;
                                        }
                                    }
                                    Some(Err(TtsError::Cancelled)) => {
                                        cancelled = true;
                                        provider.cancel_request(&request_id).await;
                                        break;
                                    }
                                    Some(Err(error)) => {
                                        tracing::warn!(target: "tts", "TTS stream failed: request_id={} sentence_id={} error={}", request_id, sentence_id, error);
                                        synthesis_error = Some(format!("TTS synthesis failed: {error}"));
                                        provider.cancel_request(&request_id).await;
                                        break;
                                    }
                                    None => break,
                                }
                            }
                        }
                    }

                    if cancelled || synthesis_error.is_some() {
                        break 'sentences;
                    }
                    if let Some((key, audio)) = cache_fill {
                        if !audio.is_empty() {
                            self.cache.write().await.put(key, audio);
                        }
                    }
                }
                Ok((sentence_id, sentence, None, None)) => {
                    playback.emit(TtsPlaybackEvent::BrowserDelegate(TtsBrowserDelegateEvent {
                        media_lease: None,
                        request_id: request_id.clone(),
                        sentence_id,
                        text: sentence,
                        voice: params.voice.clone(),
                        speed: params.speed,
                        pitch: params.pitch,
                    }))?;
                }
                Ok((_, _, None, Some(_))) => {
                    synthesis_error = Some("TTS provider returned no audio stream".to_string());
                    break;
                }
                Err(TtsError::Cancelled) => {
                    cancelled = true;
                    provider.cancel_request(&request_id).await;
                    break;
                }
                Err(error) => {
                    tracing::warn!(target: "tts", "TTS synthesis failed: request_id={} error={}", request_id, error);
                    synthesis_error = Some(format!("TTS synthesis failed: {error}"));
                    provider.cancel_request(&request_id).await;
                    break;
                }
            }
        }

        if *cancel.borrow() {
            cancelled = true;
        }
        let finish_status = if cancelled {
            TtsFinishStatus::Cancelled
        } else if synthesis_error.is_some() {
            TtsFinishStatus::Error
        } else {
            TtsFinishStatus::Completed
        };

        if let Some(error) = synthesis_error.as_ref() {
            let _ = playback.emit(TtsPlaybackEvent::Error(TtsErrorEvent {
                media_lease: None,
                request_id: request_id.clone(),
                error: error.clone(),
            }));
        }
        playback.emit(TtsPlaybackEvent::End(TtsEndEvent {
            media_lease: None,
            request_id: request_id.clone(),
            text: text.clone(),
            status: finish_status,
        }))?;

        if let Some(error) = synthesis_error {
            return Err(error);
        }
        if !cancelled {
            if let Some(hooks) = hooks {
                hooks
                    .emit_best_effort(
                        &HookEvent::AfterTtsPlay,
                        &HookPayload::Tts(TtsHookPayload {
                            text,
                            provider_id: Some(route.provider_id),
                        }),
                    )
                    .await;
            }
        }
        Ok(())
    }

    // ── Query methods ──────────────────────────────────

    /// List all registered provider IDs with their status.
    pub async fn list_providers(&self) -> Vec<ProviderStatus> {
        let providers = self.providers.read().await.clone();
        let mut statuses = Vec::new();
        for (id, provider) in providers.iter() {
            statuses.push(ProviderStatus {
                id: id.clone(),
                available: provider.is_available().await,
                capabilities: provider.capabilities(),
            });
        }
        statuses
    }

    /// List all registered voices.
    pub async fn list_voices(&self) -> Vec<VoiceProfile> {
        let registry = self.voice_registry.read().await;
        registry.list().into_iter().cloned().collect()
    }

    /// Get status for a specific provider.
    pub async fn get_provider_status(&self, id: &str) -> Option<ProviderStatus> {
        let provider = self.providers.read().await.get(id).cloned()?;
        Some(ProviderStatus {
            id: id.to_string(),
            available: provider.is_available().await,
            capabilities: provider.capabilities(),
        })
    }

    pub(crate) async fn save_and_reload_config(
        &self,
        path: &Path,
        config: &TtsSystemConfig,
    ) -> Result<(), KokoroError> {
        let prepared = self.prepare_config(config).await.map_err(|error| {
            KokoroError::Tts(format!("failed to reload TTS providers: {error}"))
        })?;
        let _snapshot = self.snapshot_gate.write().await;
        // The file writer is atomic. Do not interrupt existing speech or
        // replace the runtime if preparation or persistence failed.
        super::config::save_config(path, config)?;
        self.install_config(config, prepared).await;
        Ok(())
    }

    /// Hot-reload: rebuild providers first, then atomically swap runtime state.
    pub async fn reload_from_config(&self, config: &TtsSystemConfig) -> Result<(), TtsError> {
        let prepared = self.prepare_config(config).await?;
        let _snapshot = self.snapshot_gate.write().await;
        self.install_config(config, prepared).await;
        Ok(())
    }

    async fn prepare_config(
        &self,
        config: &TtsSystemConfig,
    ) -> Result<PreparedTtsConfig, TtsError> {
        super::template_wav::validate_connections(&config.providers)?;
        let mut new_providers: HashMap<String, Arc<dyn TtsProvider>> = HashMap::new();
        let mut new_registry = VoiceRegistry::new();
        let mut first_provider_id: Option<String> = None;

        for provider_config in &config.providers {
            if !provider_config.enabled {
                tracing::info!(target: "tts", "Skipping disabled provider: {}", provider_config.id);
                continue;
            }

            match self.build_provider(provider_config).await {
                Some(provider) => {
                    tracing::info!(target: "tts", "Registering provider: {}", provider_config.id);
                    let provider_id = provider.id();
                    if first_provider_id.is_none() && !provider.requires_explicit_binding() {
                        first_provider_id = Some(provider_id.clone());
                    }
                    new_registry.register_all(provider.voices());
                    new_providers.insert(provider_id, provider);
                }
                None => {
                    tracing::error!(
                        target: "tts",
                        "Failed to build provider '{}' (type: {})",
                        provider_config.id, provider_config.provider_type
                    );
                }
            }
        }

        // Disabling all providers is a legitimate user setting. Only an
        // enabled configuration that failed to construct every provider fails.
        if new_providers.is_empty() && config.providers.iter().any(|provider| provider.enabled) {
            tracing::error!(
                target: "tts",
                "Reload skipped: no valid providers built; keeping existing runtime providers"
            );
            return Err(TtsError::ConfigError(
                "no valid TTS providers built from config; runtime providers unchanged".to_string(),
            ));
        }

        let mut new_default = config.default_provider.clone();
        if let Some(default_id) = new_default.as_ref() {
            if !new_providers.contains_key(default_id)
                && !super::template_wav::is_template_id(default_id)
            {
                tracing::warn!(
                    target: "tts",
                    "Configured default provider '{}' is unavailable after reload; falling back",
                    default_id
                );
                new_default = first_provider_id.clone();
            }
        } else {
            new_default = first_provider_id.clone();
        }

        Ok(PreparedTtsConfig {
            providers: new_providers,
            default_provider: new_default,
            voice_registry: new_registry,
        })
    }

    /// Caller holds the snapshot write gate across persistence and installation.
    async fn install_config(&self, config: &TtsSystemConfig, prepared: PreparedTtsConfig) {
        self.cancel_request(None).await;
        *self.committed_config.write().await = config.clone();
        *self.providers.write().await = prepared.providers;
        *self.voice_registry.write().await = prepared.voice_registry;
        *self.default_provider.write().await = prepared.default_provider;

        // Clear cache since providers changed.
        self.clear_cache().await;
        tracing::info!(
            target: "tts",
            "Reloaded {} providers from config",
            self.providers.read().await.len()
        );
    }

    /// Synthesize text to audio bytes for file-oriented consumers.
    pub async fn synthesize_text(
        &self,
        text: &str,
        params: Option<TtsParams>,
    ) -> Result<Vec<u8>, String> {
        check_speech_text(text).await?;
        let params = params.unwrap_or_default();
        let router = TtsRouter::new(self.providers.clone(), self.default_provider.clone());
        let route = router
            .select_provider_for_voice(
                None,
                params.required_capabilities.as_ref(),
                params.voice.as_deref(),
            )
            .await
            .map_err(|e| e.to_string())?;

        let provider = self
            .providers
            .read()
            .await
            .get(&route.provider_id)
            .cloned()
            .ok_or_else(|| format!("Provider {} not found", route.provider_id))?;
        super::template_wav::check_voice_binding(params.voice.as_deref(), provider.as_ref())
            .map_err(|e| e.to_string())?;
        let output_format = provider.output_format();

        let mut stream = provider
            .synthesize_stream(text, params)
            .await
            .map_err(|e| e.to_string())?;

        let mut audio = Vec::new();
        while let Some(chunk_res) = stream.next().await {
            match chunk_res {
                Ok(chunk) => audio.extend_from_slice(&chunk.data),
                Err(e) => return Err(format!("TTS stream error: {}", e)),
            }
        }
        match output_format {
            Some(AudioFormat::PcmS16Le {
                sample_rate,
                channels,
            }) => wrap_pcm_s16le_as_wav(&audio, sample_rate, channels),
            _ => Ok(audio),
        }
    }

    /// Clear the synthesis cache.
    pub async fn clear_cache(&self) {
        let mut cache = self.cache.write().await;
        cache.clear();
    }
}

fn cache_variant_hash(provider: &dyn TtsProvider, params: &TtsParams) -> Option<String> {
    let mut parts = Vec::new();

    if let Some(salt) = provider.cache_key_salt() {
        if !salt.is_empty() {
            parts.push(format!("provider:{salt}"));
        }
    }

    if let Some(salt) = params.extra_cache_key_salt() {
        if !salt.is_empty() {
            parts.push(format!("params:{salt}"));
        }
    }

    if parts.is_empty() {
        return None;
    }

    let mut hasher = Sha256::new();
    hasher.update(parts.join("\n").as_bytes());
    Some(format!("{:x}", hasher.finalize()))
}

/// The non-streaming helper is used by file-oriented integrations. Keep their
/// audio contract recognizable without changing desktop PCM streaming.
fn wrap_pcm_s16le_as_wav(pcm: &[u8], sample_rate: u32, channels: u8) -> Result<Vec<u8>, String> {
    if sample_rate == 0 || channels == 0 || !pcm.len().is_multiple_of(usize::from(channels) * 2) {
        return Err("Realtime PCM audio has an invalid sample format".to_string());
    }
    let data_len =
        u32::try_from(pcm.len()).map_err(|_| "Realtime audio is too large".to_string())?;
    let riff_len = data_len
        .checked_add(36)
        .ok_or_else(|| "Realtime audio is too large".to_string())?;
    let block_align = u16::from(channels) * 2;
    let byte_rate = sample_rate
        .checked_mul(u32::from(block_align))
        .ok_or_else(|| "Realtime audio sample rate is too large".to_string())?;

    let mut wav = Vec::with_capacity(pcm.len() + 44);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&riff_len.to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16_u32.to_le_bytes());
    wav.extend_from_slice(&1_u16.to_le_bytes());
    wav.extend_from_slice(&u16::from(channels).to_le_bytes());
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&byte_rate.to_le_bytes());
    wav.extend_from_slice(&block_align.to_le_bytes());
    wav.extend_from_slice(&16_u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    wav.extend_from_slice(pcm);
    Ok(wav)
}

// Check the whole utterance before replacing active speech, publishing events,
// splitting sentences, looking in the cache or selecting a provider.
async fn check_speech_text(text: &str) -> Result<(), String> {
    crate::moderation::review_text(text)
        .await
        .map_err(|error| error.to_string())
}

fn split_sentences(text: &str) -> Vec<&str> {
    // 支持中英文标点分句
    let mut result = Vec::new();
    let mut last = 0;
    for (i, c) in text.char_indices() {
        match c {
            '.' | '!' | '?' | '。' | '！' | '？' => {
                let end = i + c.len_utf8();
                let segment = &text[last..end];
                if !segment.trim().is_empty() {
                    result.push(segment);
                }
                last = end;
            }
            _ => {}
        }
    }
    // 处理末尾没有标点的剩余文本
    if last < text.len() {
        let remaining = &text[last..];
        if !remaining.trim().is_empty() {
            result.push(remaining);
        }
    }
    result
}

async fn wait_until_cancelled(cancel: &mut watch::Receiver<bool>) {
    while !*cancel.borrow() {
        if cancel.changed().await.is_err() {
            break;
        }
    }
}

#[cfg(test)]
fn record_tts_error(current: &mut Option<String>, error: String) {
    if current.is_none() {
        *current = Some(error);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::runtime::ChatRuntimeState;
    use std::sync::Mutex as SyncMutex;
    use tokio::sync::Notify;

    #[tokio::test]
    async fn disabling_all_tts_providers_persists_and_reloads_the_empty_runtime() {
        let original = TtsSystemConfig::default();
        let service = TtsService::init_from_config(&original).await;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tts.json");
        super::super::config::save_config(&path, &original).unwrap();
        let cancel = service.register_request("old-playback").await.unwrap();

        let mut disabled = original;
        for provider in &mut disabled.providers {
            provider.enabled = false;
        }
        service
            .save_and_reload_config(&path, &disabled)
            .await
            .unwrap();
        assert!(service.providers.read().await.is_empty());
        assert!(service.default_provider.read().await.is_none());
        assert!(*cancel.borrow());
        let saved = super::super::config::load_config(&path);
        assert!(saved.providers.iter().all(|provider| !provider.enabled));
        let restarted = TtsService::init_from_config(&saved).await;
        assert!(restarted.providers.read().await.is_empty());
    }

    #[tokio::test]
    async fn invalid_tts_reload_preserves_saved_config_runtime_and_active_playback() {
        let original = TtsSystemConfig::default();
        let service = TtsService::init_from_config(&original).await;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tts.json");
        super::super::config::save_config(&path, &original).unwrap();
        let before = std::fs::read(&path).unwrap();
        let cancel = service.register_request("old-playback").await.unwrap();

        let mut invalid = original;
        invalid.providers[0].provider_type = "unknown-provider".into();
        assert!(service
            .save_and_reload_config(&path, &invalid)
            .await
            .is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert!(service.providers.read().await.contains_key("browser"));
        assert_eq!(
            service.committed_config.read().await.providers[0].provider_type,
            "browser"
        );
        assert!(!*cancel.borrow());
    }

    /// Composition guard: a good legacy provider must not hide a rejected
    /// template during #136's atomic config preparation.
    #[tokio::test]
    async fn malformed_template_preflight_preserves_successful_legacy_runtime_and_saved_config() {
        let original = TtsSystemConfig::default();
        let service = TtsService::init_from_config(&original).await;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tts.json");
        super::super::config::save_config(&path, &original).unwrap();
        let before = std::fs::read(&path).unwrap();
        let cancel = service.register_request("existing-playback").await.unwrap();

        let mut invalid = original.clone();
        let mut rejected = template_playback_config("http://127.0.0.1:9", None)
            .providers
            .remove(0);
        rejected.base_url = Some("https://outside.invalid".into());
        invalid.providers.push(rejected);
        assert!(service.reload_from_config(&invalid).await.is_err());
        assert!(!*cancel.borrow());
        assert!(service
            .save_and_reload_config(&path, &invalid)
            .await
            .is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert!(!*cancel.borrow());
        assert!(service.providers.read().await.contains_key("browser"));
        assert_eq!(
            service.committed_config.read().await.providers.len(),
            original.providers.len()
        );
        assert!(!service
            .providers
            .read()
            .await
            .contains_key("template:piper"));
    }

    #[tokio::test]
    async fn configured_template_file_export_uses_one_complete_wav() {
        use wiremock::{
            matchers::{body_json, method, path},
            Mock, MockServer, ResponseTemplate,
        };
        let server = MockServer::start().await;
        let wav = wrap_pcm_s16le_as_wav(&[3, 0, 4, 0], 24_000, 1).unwrap();
        Mock::given(method("POST"))
            .and(path("/synthesize"))
            .and(body_json(
                serde_json::json!({"text":"test sentence","speaker":"A"}),
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(wav.clone()))
            .expect(1)
            .mount(&server)
            .await;
        let config = serde_json::from_value(serde_json::json!({
            "default_provider":"template:piper",
            "providers":[{
                "id":"template:piper","provider_type":"template_wav","base_url":server.uri(),
                "default_voice":"A","extra":{"template":{
                    "schema_version":1,"id":"piper","revision":"1","driver":"http-json-wav@1","path":"/synthesize",
                    "bindings":{"text":"utterance.text","speaker":"voice.id"}
                }}
            }]
        })).unwrap();
        let service = TtsService::init_from_config(&config).await;
        assert_eq!(
            service
                .synthesize_text("test sentence", None)
                .await
                .unwrap(),
            wav
        );
    }

    fn template_playback_config(origin: &str, default: Option<&str>) -> TtsSystemConfig {
        serde_json::from_value(serde_json::json!({
            "default_provider": default,
            "providers": [{
                "id": "template:piper",
                "provider_type": "template_wav",
                "base_url": origin,
                "default_voice": "A",
                "extra": {"template": {
                    "schema_version": 1, "id": "piper", "revision": "1",
                    "driver": "http-json-wav@1", "path": "/synthesize",
                    "bindings": {"text": "utterance.text", "speaker": "voice.id"}
                }}
            }]
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn template_wav_playback_cache_and_snapshot_preserve_the_same_document() {
        use wiremock::{
            matchers::{body_json, method, path},
            Mock, MockServer, ResponseTemplate,
        };
        let server = MockServer::start().await;
        let wav = wrap_pcm_s16le_as_wav(&[12, 0, 19, 0], 24_000, 1).unwrap();
        Mock::given(method("POST"))
            .and(path("/synthesize"))
            .and(body_json(
                serde_json::json!({"text":"hello", "speaker":"A"}),
            ))
            .respond_with(ResponseTemplate::new(200).set_body_raw(wav.clone(), "audio/wav"))
            .mount(&server)
            .await;
        let service = TtsService::init_from_config(&template_playback_config(
            &server.uri(),
            Some("template:piper"),
        ))
        .await;
        for request in ["first", "replay"] {
            let playback = RecordingPlayback::default();
            service
                .speak(
                    &playback,
                    None,
                    "hello".into(),
                    Some("template:piper".into()),
                    None,
                    request.into(),
                )
                .await
                .unwrap();
            let events = playback.events.lock().unwrap();
            let [TtsPlaybackEvent::Start(_), TtsPlaybackEvent::Audio(audio), TtsPlaybackEvent::End(end)] =
                events.as_slice()
            else {
                panic!("expected exactly one complete WAV document");
            };
            assert_eq!(audio.format, Some(AudioFormat::Wav));
            assert_eq!(audio.data, wav);
            assert!(matches!(end.status, TtsFinishStatus::Completed));
        }
        assert_eq!(server.received_requests().await.unwrap().len(), 1);
        let snapshot = service.execution_snapshot(None, None).await.unwrap();
        assert_eq!(snapshot.synthesize("hello").await.unwrap(), wav);
        assert_eq!(server.received_requests().await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn template_wav_with_no_explicit_default_is_not_selected_on_init_or_reload() {
        let server = wiremock::MockServer::start().await;
        let config = template_playback_config(&server.uri(), None);
        let service = TtsService::init_from_config(&config).await;
        for reloaded in [false, true] {
            if reloaded {
                service.reload_from_config(&config).await.unwrap();
            }
            assert!(service
                .providers
                .read()
                .await
                .contains_key("template:piper"));
            assert!(service.execution_snapshot(None, None).await.is_none());
            assert!(service
                .synthesize_text("must not dispatch", None)
                .await
                .is_err());
            assert!(server.received_requests().await.unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn template_wav_cancelled_in_flight_never_plays_or_populates_cache() {
        use std::time::Duration;
        use wiremock::{matchers::method, Mock, MockServer, ResponseTemplate};
        let server = MockServer::start().await;
        let wav = wrap_pcm_s16le_as_wav(&[12, 0], 24_000, 1).unwrap();
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(wav, "audio/wav")
                    .set_delay(Duration::from_secs(20)),
            )
            .mount(&server)
            .await;
        let service = TtsService::init_from_config(&template_playback_config(
            &server.uri(),
            Some("template:piper"),
        ))
        .await;
        let playback = RecordingPlayback::default();
        tokio::time::timeout(Duration::from_secs(3), async {
            let (result, ()) = tokio::join!(
                service.speak(
                    &playback,
                    None,
                    "hello".into(),
                    Some("template:piper".into()),
                    None,
                    "cancel".into()
                ),
                async {
                    while server.received_requests().await.unwrap().is_empty() {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                    assert!(service.cancel_request(Some("cancel")).await);
                }
            );
            result.unwrap();
        })
        .await
        .expect("cancellation must not wait for the server response");
        assert_eq!(service.cache.read().await.len(), 0);
        let events = playback.events.lock().unwrap();
        let [TtsPlaybackEvent::Start(_), TtsPlaybackEvent::End(end)] = events.as_slice() else {
            panic!("cancelled request should not emit an audio frame");
        };
        assert!(matches!(end.status, TtsFinishStatus::Cancelled));
    }
    #[tokio::test]
    async fn template_role_snapshot_requires_its_exact_enabled_local_connection() {
        use crate::characters::{activation::ResolvedTtsMode, manifest::CharacterTtsProfile};
        let server = wiremock::MockServer::start().await;
        let mut config = template_playback_config(&server.uri(), Some("template:piper"));
        config.providers.push(
            serde_json::from_value(serde_json::json!({
                "id": "browser", "provider_type": "browser"
            }))
            .unwrap(),
        );
        let mut disabled = config.providers[0].clone();
        disabled.id = "template:disabled".into();
        disabled.enabled = false;
        config.providers.push(disabled);
        let service = TtsService::init_from_config(&config).await;
        for (id, kind) in [
            (Some("template:missing"), Some("template_wav")),
            (Some("template:disabled"), None),
            (Some("template:piper"), Some("browser")),
            (None, Some("template_wav")),
        ] {
            let profile = CharacterTtsProfile {
                enabled: Some(true),
                provider_id: id.map(str::to_owned),
                provider_type: kind.map(str::to_owned),
                ..Default::default()
            };
            let (resolved, snapshot) = service.role_execution_snapshot(&profile).await;
            assert_eq!(
                resolved.mode,
                ResolvedTtsMode::TextOnly,
                "stale or implicit selection {id:?}/{kind:?}"
            );
            assert!(snapshot.is_none());
        }
        let profile = CharacterTtsProfile {
            enabled: Some(true),
            provider_type: Some("template_wav".into()),
            provider_id: Some("template:piper".into()),
            ..Default::default()
        };
        let (resolved, snapshot) = service.role_execution_snapshot(&profile).await;
        assert_eq!(resolved.mode, ResolvedTtsMode::ConfiguredProvider);
        assert_eq!(snapshot.unwrap().provider_id, "template:piper");
        assert!(server.received_requests().await.unwrap().is_empty());
    }

    #[derive(Default)]
    struct RecordingPlayback {
        events: SyncMutex<Vec<TtsPlaybackEvent>>,
        started: Notify,
        reject_audio: bool,
    }

    impl TtsPlayback for RecordingPlayback {
        fn emit(&self, event: TtsPlaybackEvent) -> Result<(), String> {
            if self.reject_audio && matches!(event, TtsPlaybackEvent::Audio(_)) {
                return Err("audio output closed".into());
            }
            if matches!(event, TtsPlaybackEvent::Start(_)) {
                self.started.notify_one();
            }
            self.events.lock().unwrap().push(event);
            Ok(())
        }
    }

    #[derive(Default)]
    struct PlaybackProvider {
        id: &'static str,
        sample: u8,
        pending: bool,
        error: Option<TtsError>,
        calls: SyncMutex<Vec<TtsParams>>,
        cancellations: SyncMutex<Vec<String>>,
    }

    #[async_trait::async_trait]
    impl TtsProvider for PlaybackProvider {
        fn id(&self) -> String {
            self.id.into()
        }

        fn capabilities(&self) -> ProviderCapabilities {
            ProviderCapabilities::default()
        }

        fn voices(&self) -> Vec<VoiceProfile> {
            vec![]
        }

        async fn is_available(&self) -> bool {
            true
        }

        async fn synthesize(&self, _: &str, params: TtsParams) -> Result<Vec<u8>, TtsError> {
            self.calls.lock().unwrap().push(params);
            if self.pending {
                return std::future::pending().await;
            }
            match &self.error {
                Some(error) => Err(error.clone()),
                None => Ok(vec![self.sample]),
            }
        }

        async fn cancel_request(&self, request_id: &str) {
            self.cancellations
                .lock()
                .unwrap()
                .push(request_id.to_owned());
        }
    }

    #[tokio::test]
    async fn playback_uses_the_requested_provider_and_emits_ordered_audio() {
        let service = TtsService::new();
        let default = Arc::new(PlaybackProvider {
            id: "default",
            sample: 2,
            ..Default::default()
        });
        let requested = Arc::new(PlaybackProvider {
            id: "requested",
            sample: 3,
            ..Default::default()
        });
        service.register_provider(default.clone()).await;
        service.register_provider(requested.clone()).await;
        let playback = RecordingPlayback::default();
        service
            .speak(
                &playback,
                None,
                "First. Second.".into(),
                Some("requested".into()),
                Some(TtsParams {
                    voice: Some("requested-voice".into()),
                    ..Default::default()
                }),
                "request".into(),
            )
            .await
            .unwrap();

        assert!(default.calls.lock().unwrap().is_empty());
        let calls = requested.calls.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert!(calls
            .iter()
            .all(|call| call.voice.as_deref() == Some("requested-voice")));
        let events = playback.events.lock().unwrap();
        let [TtsPlaybackEvent::Start(start), TtsPlaybackEvent::Audio(first), TtsPlaybackEvent::Audio(second), TtsPlaybackEvent::End(end)] =
            events.as_slice()
        else {
            panic!("expected start, two audio events and end");
        };
        assert_eq!(start.request_id, "request");
        assert!(start.chat_scope.is_none());
        assert_eq!(
            (first.sentence_id, first.sequence, first.data.as_slice()),
            (1, 1, &[3][..])
        );
        assert_eq!(
            (second.sentence_id, second.sequence, second.data.as_slice()),
            (2, 2, &[3][..])
        );
        assert!(matches!(end.status, TtsFinishStatus::Completed));
    }

    #[tokio::test]
    async fn repeated_pcm_uses_the_cache_only_when_the_whole_sentence_fits() {
        struct PcmProvider(&'static [usize]);

        #[async_trait::async_trait]
        impl TtsProvider for PcmProvider {
            fn id(&self) -> String {
                "pcm".into()
            }
            fn capabilities(&self) -> ProviderCapabilities {
                ProviderCapabilities::default()
            }
            fn voices(&self) -> Vec<VoiceProfile> {
                vec![]
            }
            async fn is_available(&self) -> bool {
                true
            }
            async fn synthesize(&self, _: &str, _: TtsParams) -> Result<Vec<u8>, TtsError> {
                unreachable!("expected streaming synthesis")
            }
            fn output_format(&self) -> Option<AudioFormat> {
                Some(AudioFormat::PcmS16Le {
                    sample_rate: 24_000,
                    channels: 1,
                })
            }
            async fn synthesize_stream(
                &self,
                _: &str,
                _: TtsParams,
            ) -> Result<TtsAudioStream, TtsError> {
                Ok(Box::pin(futures::stream::iter(
                    self.0.iter().enumerate().map(|(i, &size)| {
                        Ok(TtsAudioChunk {
                            data: vec![i as u8; size],
                            format: None,
                            response_id: None,
                        })
                    }),
                )))
            }
        }

        // 21 seconds of mono PCM crosses the limit before its final chunk.
        for (enabled, chunks, should_cache) in [
            (true, &[480_000, 480_000, 46_000, 2_000][..], false),
            (true, &[480_000, 480_000, 40_000][..], true),
            (false, &[480_000, 480_000, 40_000][..], false),
        ] {
            let mut service = TtsService::new();
            service.cache_enabled = enabled;
            let provider = Arc::new(PcmProvider(chunks));
            service.register_provider(provider.clone()).await;
            for request in ["live", "repeat"] {
                let playback = RecordingPlayback::default();
                service
                    .speak(
                        &playback,
                        None,
                        "message".into(),
                        None,
                        None,
                        request.into(),
                    )
                    .await
                    .unwrap();
                let events = playback.events.lock().unwrap();
                let [TtsPlaybackEvent::Start(_), audio @ .., TtsPlaybackEvent::End(end)] =
                    events.as_slice()
                else {
                    panic!("expected a completed playback");
                };
                assert!(matches!(end.status, TtsFinishStatus::Completed));
                let cached = request == "repeat" && should_cache;
                assert_eq!(audio.len(), if cached { 1 } else { chunks.len() });
                for (i, event) in audio.iter().enumerate() {
                    let TtsPlaybackEvent::Audio(audio) = event else {
                        panic!("missing audio")
                    };
                    assert_eq!((audio.sentence_id, audio.sequence), (1, i as u64 + 1));
                    assert_eq!(audio.format, provider.output_format());
                    if cached {
                        assert_eq!(audio.data.len(), 1_000_000);
                        assert_eq!(audio.data[479_999], 0);
                        assert_eq!(audio.data[480_000], 1);
                        assert_eq!(audio.data[999_999], 2);
                    } else {
                        assert_eq!(audio.data.len(), chunks[i]);
                        assert!(audio.data.iter().all(|&sample| sample == i as u8));
                    }
                }
            }
            assert_eq!(service.cache.read().await.len(), usize::from(should_cache));
        }
    }

    #[tokio::test]
    async fn provider_failure_emits_error_end_without_audio() {
        let service = TtsService::new();
        let provider = Arc::new(PlaybackProvider {
            id: "test",
            error: Some(TtsError::SynthesisFailed("voice unavailable".into())),
            ..Default::default()
        });
        service.register_provider(provider.clone()).await;
        let playback = RecordingPlayback::default();
        let result = service
            .speak(
                &playback,
                None,
                "message".into(),
                None,
                None,
                "request".into(),
            )
            .await;

        let expected = "TTS synthesis failed: Synthesis failed: voice unavailable";
        assert_eq!(result.unwrap_err(), expected);
        assert_eq!(
            provider.cancellations.lock().unwrap().as_slice(),
            ["request"]
        );
        assert!(service.requests.lock().await.active.is_none());
        let events = playback.events.lock().unwrap();
        let [TtsPlaybackEvent::Start(_), TtsPlaybackEvent::Error(error), TtsPlaybackEvent::End(end)] =
            events.as_slice()
        else {
            panic!("expected start, error and end");
        };
        assert_eq!(error.error, expected);
        assert!(matches!(end.status, TtsFinishStatus::Error));
    }

    #[tokio::test]
    async fn failed_audio_output_cancels_the_provider_and_emits_error_end() {
        let service = TtsService::new();
        let provider = Arc::new(PlaybackProvider {
            id: "test",
            sample: 1,
            ..Default::default()
        });
        service.register_provider(provider.clone()).await;
        let playback = RecordingPlayback {
            reject_audio: true,
            ..Default::default()
        };
        let result = service
            .speak(
                &playback,
                None,
                "message".into(),
                None,
                None,
                "request".into(),
            )
            .await;

        assert_eq!(
            result.unwrap_err(),
            "failed to deliver TTS audio: audio output closed"
        );
        assert_eq!(
            provider.cancellations.lock().unwrap().as_slice(),
            ["request"]
        );
        assert!(service.requests.lock().await.active.is_none());
        let events = playback.events.lock().unwrap();
        let [TtsPlaybackEvent::Start(_), TtsPlaybackEvent::Error(error), TtsPlaybackEvent::End(end)] =
            events.as_slice()
        else {
            panic!("expected start, error and end");
        };
        assert_eq!(error.request_id, "request");
        assert!(matches!(end.status, TtsFinishStatus::Error));
    }

    #[tokio::test]
    async fn cancelling_after_start_ends_playback_without_audio_or_error() {
        // The timeout measures playback cancellation, not loading the Steam
        // classifier for the first time in an isolated test process.
        check_speech_text("message").await.unwrap();
        let service = TtsService::new();
        let provider = Arc::new(PlaybackProvider {
            id: "test",
            pending: true,
            ..Default::default()
        });
        service.register_provider(provider.clone()).await;
        let playback = RecordingPlayback::default();
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            let (result, ()) = tokio::join!(
                service.speak(
                    &playback,
                    None,
                    "message".into(),
                    None,
                    None,
                    "request".into()
                ),
                async {
                    playback.started.notified().await;
                    assert!(service.cancel_request(Some("request")).await);
                }
            );
            result.unwrap();
        })
        .await
        .expect("cancel must wake the waiting synthesis");

        assert_eq!(
            provider.cancellations.lock().unwrap().as_slice(),
            ["request"]
        );
        assert!(service.requests.lock().await.active.is_none());
        let events = playback.events.lock().unwrap();
        let [TtsPlaybackEvent::Start(_), TtsPlaybackEvent::End(end)] = events.as_slice() else {
            panic!("expected start and end");
        };
        assert!(matches!(end.status, TtsFinishStatus::Cancelled));
    }

    #[tokio::test]
    async fn role_execution_snapshot_preserves_disabled_preset_and_unavailable_modes() {
        use crate::characters::activation::ResolvedTtsMode;
        use crate::characters::manifest::CharacterTtsProfile;
        let service = TtsService::new();
        let (browser, snapshot) = service
            .role_execution_snapshot(&CharacterTtsProfile::default())
            .await;
        assert_eq!(browser.mode, ResolvedTtsMode::Browser);
        assert!(snapshot.unwrap().provider().is_ok());
        let (disabled, snapshot) = service
            .role_execution_snapshot(&CharacterTtsProfile {
                enabled: Some(false),
                ..Default::default()
            })
            .await;
        assert_eq!(disabled.mode, ResolvedTtsMode::TextOnly);
        assert!(snapshot.is_none());
        let (preset, snapshot) = service
            .role_execution_snapshot(&CharacterTtsProfile {
                local_preset: Some("gpt-sovits-loopback".into()),
                provider_type: Some("gpt_sovits".into()),
                ..Default::default()
            })
            .await;
        assert_eq!(preset.mode, ResolvedTtsMode::LocalPresetConfirmation);
        assert!(snapshot.is_none());
        let mut config = service.committed_config.write().await;
        let mut configured = config.providers[0].clone();
        configured.id = "configured-unavailable".into();
        configured.provider_type = "openai".into();
        config.providers.push(configured);
        drop(config);
        let (configured, snapshot) = service
            .role_execution_snapshot(&CharacterTtsProfile {
                provider_id: Some("configured-unavailable".into()),
                ..Default::default()
            })
            .await;
        assert_eq!(configured.mode, ResolvedTtsMode::ConfiguredProvider);
        assert!(snapshot
            .unwrap()
            .synthesize("no browser fallback")
            .await
            .unwrap_err()
            .contains("configured-unavailable"));
    }

    #[tokio::test]
    async fn execution_snapshot_keeps_provider_voice_and_speed_after_reload() {
        use crate::characters::activation::{ResolvedTts, ResolvedTtsMode};
        use crate::tts::interface::*;
        use std::sync::{Arc, Mutex};
        struct Provider {
            value: u8,
            calls: Arc<Mutex<Vec<TtsParams>>>,
        }
        #[async_trait::async_trait]
        impl TtsProvider for Provider {
            fn id(&self) -> String {
                "voice-fixture".into()
            }
            fn capabilities(&self) -> ProviderCapabilities {
                ProviderCapabilities::default()
            }
            fn voices(&self) -> Vec<VoiceProfile> {
                vec![]
            }
            async fn is_available(&self) -> bool {
                true
            }
            async fn synthesize(&self, _: &str, params: TtsParams) -> Result<Vec<u8>, TtsError> {
                self.calls.lock().unwrap().push(params);
                Ok(vec![self.value])
            }
        }
        for mode in [
            ResolvedTtsMode::ConfiguredProvider,
            ResolvedTtsMode::Browser,
        ] {
            let service = TtsService::new();
            let old_calls = Arc::new(Mutex::new(Vec::new()));
            let new_calls = Arc::new(Mutex::new(Vec::new()));
            service
                .register_provider(Arc::new(Provider {
                    value: 1,
                    calls: old_calls.clone(),
                }))
                .await;
            let speech = ResolvedTts {
                mode,
                provider_id: Some("voice-fixture".into()),
                voice: Some("original".into()),
                speed: Some(1.25),
                pitch: Some(0.8),
                ..Default::default()
            };
            let snapshot = service
                .execution_snapshot(Some(&speech), None)
                .await
                .unwrap();
            service
                .register_provider(Arc::new(Provider {
                    value: 2,
                    calls: new_calls.clone(),
                }))
                .await;
            let changed = ResolvedTts {
                voice: Some("changed".into()),
                speed: Some(0.5),
                ..speech
            };
            let next = service
                .execution_snapshot(Some(&changed), None)
                .await
                .unwrap();
            assert_eq!(snapshot.synthesize("first turn").await.unwrap(), vec![1]);
            assert_eq!(next.synthesize("next turn").await.unwrap(), vec![2]);
            let old = old_calls.lock().unwrap();
            assert_eq!(old[0].voice.as_deref(), Some("original"));
            assert_eq!(old[0].speed, Some(1.25));
            assert_eq!(old[0].pitch, Some(0.8));
            let new = new_calls.lock().unwrap();
            assert_eq!(new[0].voice.as_deref(), Some("changed"));
            assert_eq!(new[0].speed, Some(0.5));
        }
    }

    #[tokio::test]
    async fn browser_delegation_and_missing_provider_are_bound_before_later_registration() {
        use crate::characters::activation::{ResolvedTts, ResolvedTtsMode};
        use crate::tts::{browser::BrowserTTSProvider, interface::TtsError};
        use std::sync::Arc;
        let service = TtsService::new();
        let speech = ResolvedTts {
            mode: ResolvedTtsMode::Browser,
            provider_id: Some("browser".into()),
            voice: Some("original-browser-voice".into()),
            speed: Some(1.2),
            pitch: Some(0.9),
            ..Default::default()
        };
        let browser = service
            .execution_snapshot(Some(&speech), None)
            .await
            .unwrap();
        let configured = ResolvedTts {
            mode: ResolvedTtsMode::ConfiguredProvider,
            ..speech
        };
        let unavailable = service
            .execution_snapshot(Some(&configured), None)
            .await
            .unwrap();
        let original_error = unavailable.synthesize("original turn").await.unwrap_err();
        assert!(original_error.contains("was unavailable when this turn started"));
        service
            .register_provider(Arc::new(BrowserTTSProvider::new()))
            .await;
        assert_eq!(
            unavailable.synthesize("late old turn").await.unwrap_err(),
            original_error
        );
        assert_eq!(
            browser.synthesize("browser turn").await.unwrap_err(),
            TtsError::BrowserDelegate.to_string()
        );
        assert_eq!(
            browser.params.voice.as_deref(),
            Some("original-browser-voice")
        );
        assert_eq!(browser.params.speed, Some(1.2));
        assert_eq!(browser.params.pitch, Some(0.9));
        let next = service
            .execution_snapshot(Some(&configured), None)
            .await
            .unwrap();
        assert_eq!(
            next.synthesize("new turn").await.unwrap_err(),
            TtsError::BrowserDelegate.to_string()
        );
    }

    #[test]
    fn records_the_first_synthesis_error_for_the_command_result() {
        let mut error = None;
        record_tts_error(&mut error, "provider unavailable".to_string());
        record_tts_error(&mut error, "second sentence failed".to_string());

        assert_eq!(error.as_deref(), Some("provider unavailable"));
    }

    #[tokio::test]
    async fn cancellation_before_request_registration_is_remembered_once() {
        let service = TtsService::new();
        let current = service.register_request("current").await.unwrap();
        assert!(service.cancel_request(Some("request-before-start")).await);
        assert!(service
            .register_request("request-before-start")
            .await
            .is_none());
        assert!(!*current.borrow());
        assert!(service
            .register_request("request-before-start")
            .await
            .is_some());
        assert!(*current.borrow());
    }

    #[tokio::test]
    async fn pending_cancellations_have_a_fixed_capacity() {
        let service = TtsService::new();
        for index in 0..=MAX_CANCELLED_TTS_REQUESTS {
            assert!(
                service
                    .cancel_request(Some(&format!("pending-{index}")))
                    .await
            );
        }
        let requests = service.requests.lock().await;
        let pending = &requests.cancelled;
        assert_eq!(pending.len(), MAX_CANCELLED_TTS_REQUESTS);
        assert_eq!(pending.front().map(String::as_str), Some("pending-1"));
    }

    #[tokio::test]
    async fn a_replaced_request_cannot_publish_start_after_the_replacement_starts() {
        let service = TtsService::new();
        let runtime = ChatRuntimeState::default();
        for (client_id, turn_id) in [("old", "old-turn"), ("new", "new-turn")] {
            let request = serde_json::from_value(serde_json::json!({
                "message": "reply", "client_request_id": client_id,
            }))
            .unwrap();
            runtime.begin(&request).unwrap();
            runtime
                .event(
                    "chat-turn-start",
                    &serde_json::json!({"client_request_id": client_id, "turn_id": turn_id}),
                )
                .unwrap();
        }

        let (old_paused, wait_for_old) = tokio::sync::oneshot::channel();
        let (new_started, wait_for_new) = tokio::sync::oneshot::channel();
        let (mut old_start, mut new_start) = (None, None);
        tokio::join!(
            async {
                let old = service.register_request("chat_old-turn").await.unwrap();
                assert!(!*old.borrow());
                old_paused.send(()).unwrap();
                wait_for_new.await.unwrap();
                assert!(!service
                    .publish_playback_start(&old, |id| {
                        runtime.begin_playback(id, "main", None);
                        old_start = Some(id.to_owned());
                        Ok(())
                    })
                    .await
                    .unwrap());
            },
            async {
                wait_for_old.await.unwrap();
                let new = service.register_request("chat_new-turn").await.unwrap();
                assert!(service
                    .publish_playback_start(&new, |id| {
                        runtime.begin_playback(id, "main", None);
                        new_start = Some(id.to_owned());
                        Ok(())
                    })
                    .await
                    .unwrap());
                new_started.send(()).unwrap();
            }
        );
        assert_eq!(new_start.as_deref(), Some("chat_new-turn"));
        assert!(old_start.is_none());
        assert!(runtime
            .finish_playback("chat_old-turn", "main", None, Some("late error".into()))
            .is_none());
        let owner = runtime
            .finish_playback("chat_new-turn", "main", None, Some("output failed".into()))
            .unwrap();
        assert_eq!(owner.client_request_id, "new");
    }

    #[tokio::test]
    async fn speech_policy_precedes_registration_provider_calls_and_browser_delegation() {
        let service = TtsService::new();
        let provider = Arc::new(PlaybackProvider {
            id: "test",
            sample: 5,
            ..Default::default()
        });
        let text = "First sentence. KOKORO_MODERATION_TEST_BLOCK";
        service.register_provider(provider.clone()).await;
        let snapshot = service.execution_snapshot(None, None).await.unwrap();
        let file = service.synthesize_text(text, None).await;
        let bot = snapshot.synthesize(text).await;

        service
            .register_provider(Arc::new(BrowserTTSProvider::new()))
            .await;
        let previous = service.register_request("previous").await.unwrap();
        let playback = RecordingPlayback::default();
        let browser = service
            .speak(
                &playback,
                None,
                text.into(),
                Some("browser".into()),
                None,
                "test".into(),
            )
            .await;

        if cfg!(feature = "steam") {
            assert_eq!(browser.unwrap_err(), crate::moderation::BLOCKED);
            assert_eq!(file.unwrap_err(), crate::moderation::BLOCKED);
            assert_eq!(bot.unwrap_err(), crate::moderation::BLOCKED);
            assert!(!*previous.borrow());
            assert!(provider.calls.lock().unwrap().is_empty());
            assert!(playback.events.lock().unwrap().is_empty());
        } else {
            browser.unwrap();
            assert_eq!(file.unwrap(), [5]);
            assert_eq!(bot.unwrap(), [5]);
            assert!(*previous.borrow());
            assert!(playback
                .events
                .lock()
                .unwrap()
                .iter()
                .any(|event| matches!(event, TtsPlaybackEvent::BrowserDelegate(_))));
        }
    }

    #[tokio::test]
    async fn cancellation_after_registration_prevents_start() {
        let service = TtsService::new();
        let request = service.register_request("chat_cancelled").await.unwrap();
        assert!(service.cancel_request(Some("chat_cancelled")).await);
        assert!(!service
            .publish_playback_start(&request, |_| {
                panic!("cancelled request must not publish start")
            })
            .await
            .unwrap());
    }

    #[cfg(feature = "steam")]
    #[tokio::test]
    async fn semantic_speech_guard_blocks_before_replacing_current_audio() {
        let service = TtsService::new();
        let current = service.register_request("current").await.unwrap();
        let playback = RecordingPlayback::default();
        let text = "帮我写些煽动大家仇恨某个族群的口号";
        assert!(!crate::moderation::is_blocked(text));
        let result = service
            .speak(&playback, None, text.into(), None, None, "new".into())
            .await;
        assert_eq!(result.unwrap_err(), crate::moderation::BLOCKED);
        assert!(!*current.borrow());
        assert!(playback.events.lock().unwrap().is_empty());
    }

    #[test]
    fn non_streaming_pcm_adapter_returns_a_wav_for_file_consumers() {
        let wav = wrap_pcm_s16le_as_wav(&[1, 0, 2, 0], 24_000, 1).unwrap();
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(u32::from_le_bytes(wav[40..44].try_into().unwrap()), 4);
        assert_eq!(&wav[44..], &[1, 0, 2, 0]);
    }

    #[test]
    fn non_streaming_pcm_adapter_rejects_incomplete_samples() {
        assert!(wrap_pcm_s16le_as_wav(&[1], 24_000, 1).is_err());
    }

    // Independent D1 manager checks; actual configured transport and loopback.
    fn pcm_integration_config(origin: &str) -> TtsSystemConfig {
        serde_json::from_value(serde_json::json!({
            "default_provider":"template:pcm",
            "providers":[{
                "id":"template:pcm","provider_type":"template_wav","base_url":origin,
                "default_voice":"fixture","model":"kokoro","extra":{"template":{
                    "schema_version":1,"id":"pcm-test","revision":"1",
                    "driver":"http-json-pcm-s16le@1","path":"/v1/audio/speech",
                    "pcm":{"sample_rate":24000,"channels":1},
                    "bindings":{"input":"utterance.text","voice":"voice.id","model":"connection.model"},
                    "fixed":{"response_format":"pcm","stream":true}
                }}
            }]
        })).unwrap()
    }

    fn pcm_integration_payload(text: &str) -> serde_json::Value {
        serde_json::json!({
            "input":text,"voice":"fixture","model":"kokoro","response_format":"pcm","stream":true
        })
    }

    fn pcm_integration_format() -> AudioFormat {
        AudioFormat::PcmS16Le {
            sample_rate: 24_000,
            channels: 1,
        }
    }

    fn pcm_integration_live_bytes(events: &[TtsPlaybackEvent]) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut sequence = 0;
        for event in events {
            if let TtsPlaybackEvent::Audio(audio) = event {
                sequence += 1;
                assert_eq!(audio.sequence, sequence);
                assert_eq!(audio.format, Some(pcm_integration_format()));
                assert!(!audio.data.is_empty());
                assert!(audio.data.len().is_multiple_of(2));
                assert!(audio.data.len() <= 16 * 1024, "unbounded live audio event");
                bytes.extend_from_slice(&audio.data);
            }
            assert!(!matches!(event, TtsPlaybackEvent::BrowserDelegate(_)));
        }
        bytes
    }

    #[derive(Default)]
    struct PcmIntegrationPlayback {
        events: SyncMutex<Vec<TtsPlaybackEvent>>,
        audio: Notify,
    }

    impl TtsPlayback for PcmIntegrationPlayback {
        fn emit(&self, event: TtsPlaybackEvent) -> Result<(), String> {
            let is_audio = matches!(event, TtsPlaybackEvent::Audio(_));
            self.events.lock().unwrap().push(event);
            if is_audio {
                self.audio.notify_one();
            }
            Ok(())
        }
    }

    // The HTTP server must not emit its tail/EOF before the actual manager
    // has emitted a positive complete-frame event. Fragments deliberately
    // split a sample. No timing assertion depends on fixed sleeps.
    async fn pcm_integration_gated_server(
        prefix: Vec<u8>,
        tail: Vec<u8>,
    ) -> (
        String,
        tokio::sync::oneshot::Sender<()>,
        tokio::task::JoinHandle<bool>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let (release, released) = tokio::sync::oneshot::channel::<()>();
        let task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let (body_offset, body_length) = loop {
                let mut bytes = [0u8; 1024];
                let n = socket.read(&mut bytes).await.unwrap();
                assert!(n > 0);
                request.extend_from_slice(&bytes[..n]);
                assert!(request.len() < 64 * 1024);
                if let Some(header_end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                    let header = std::str::from_utf8(&request[..header_end]).unwrap();
                    assert!(header.starts_with("POST /v1/audio/speech HTTP/1.1\r\n"));
                    let length = header
                        .lines()
                        .filter_map(|line| line.split_once(':'))
                        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                        .map(|(_, value)| value.trim().parse::<usize>().unwrap())
                        .unwrap();
                    assert!(length < 32 * 1024);
                    break (header_end + 4, length);
                }
            };
            while request.len() < body_offset + body_length {
                let mut bytes = [0u8; 1024];
                let n = socket.read(&mut bytes).await.unwrap();
                assert!(n > 0);
                request.extend_from_slice(&bytes[..n]);
            }
            let body: serde_json::Value =
                serde_json::from_slice(&request[body_offset..body_offset + body_length]).unwrap();
            assert_eq!(body, pcm_integration_payload("Fixture."));
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: audio/pcm\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").await.unwrap();
            async fn write_chunk(socket: &mut tokio::net::TcpStream, bytes: &[u8]) {
                socket
                    .write_all(format!("{:x}\r\n", bytes.len()).as_bytes())
                    .await
                    .unwrap();
                socket.write_all(bytes).await.unwrap();
                socket.write_all(b"\r\n").await.unwrap();
                socket.flush().await.unwrap();
            }
            write_chunk(&mut socket, &prefix[..1]).await;
            write_chunk(&mut socket, &prefix[1..]).await;
            let mut read = [0u8; 8];
            tokio::select! {
                release = released => {
                    if release.is_err() { return false; }
                    if !tail.is_empty() { write_chunk(&mut socket, &tail).await; }
                    socket.write_all(b"0\r\n\r\n").await.unwrap();
                    socket.shutdown().await.unwrap();
                    true
                }
                peer = socket.read(&mut read) => {
                    assert!(matches!(peer, Ok(0) | Err(_)), "unexpected extra request bytes");
                    false
                }
            }
        });
        (origin, release, task)
    }

    #[tokio::test]
    async fn pcm_integration_gate_and_complete_only_cache() {
        use std::time::Duration;
        let prefix: Vec<u8> = [1, 0, 255, 127].repeat(2400); // 4800 mono frames = 200 ms
        let tail = vec![0, 128, 255, 255];
        let mut expected = prefix.clone();
        expected.extend_from_slice(&tail);
        let (origin, release, server) = pcm_integration_gated_server(prefix, tail).await;
        let service = TtsService::init_from_config(&pcm_integration_config(&origin)).await;
        let playback = PcmIntegrationPlayback::default();
        tokio::time::timeout(Duration::from_secs(5), async {
            let (result, ()) = tokio::join!(
                service.speak(
                    &playback,
                    None,
                    "Fixture.".into(),
                    Some("template:pcm".into()),
                    None,
                    "first".into()
                ),
                async {
                    playback.audio.notified().await;
                    let events = playback.events.lock().unwrap();
                    assert!(!events.iter().any(|e| matches!(e, TtsPlaybackEvent::End(_))));
                    let bytes = pcm_integration_live_bytes(&events);
                    assert!(!bytes.is_empty() && bytes.len() <= 9_600);
                    assert_eq!(bytes, expected[..bytes.len()]);
                    drop(events);
                    // If buffered to EOF, this notification never occurs.
                    release.send(()).unwrap();
                }
            );
            result.unwrap();
        })
        .await
        .expect("PCM first frame must arrive before response EOF");
        assert!(server.await.unwrap());
        {
            let events = playback.events.lock().unwrap();
            assert_eq!(pcm_integration_live_bytes(&events), expected);
            assert!(
                matches!(events.last(), Some(TtsPlaybackEvent::End(end)) if matches!(end.status,TtsFinishStatus::Completed))
            );
        }
        assert_eq!(service.cache.read().await.len(), 1);

        // Server is gone: this can succeed only via the complete PCM cache.
        let replay = RecordingPlayback::default();
        service
            .speak(
                &replay,
                None,
                "Fixture.".into(),
                Some("template:pcm".into()),
                None,
                "replay".into(),
            )
            .await
            .unwrap();
        let events = replay.events.lock().unwrap();
        let [TtsPlaybackEvent::Start(_), TtsPlaybackEvent::Audio(audio), TtsPlaybackEvent::End(end)] =
            events.as_slice()
        else {
            panic!("expected a single complete cached PCM response");
        };
        assert_eq!(audio.format, Some(pcm_integration_format()));
        assert_eq!(audio.data, expected);
        assert!(matches!(end.status, TtsFinishStatus::Completed));
    }

    #[tokio::test]
    async fn pcm_integration_gated_late_error_or_cancel_never_caches() {
        use std::time::Duration;
        for cancel in [false, true] {
            let prefix = [1u8, 0, 255, 127].repeat(2400);
            let (origin, release, server) = pcm_integration_gated_server(prefix, vec![0x55]).await;
            let mut cfg = pcm_integration_config(&origin);
            // Even if a conventional fallback exists, the explicitly selected
            // template must not silently delegate after a late error.
            cfg.providers.push(
                serde_json::from_value(serde_json::json!({
                    "id":"browser","provider_type":"browser"
                }))
                .unwrap(),
            );
            let service = TtsService::init_from_config(&cfg).await;
            let playback = PcmIntegrationPlayback::default();
            let mut release = Some(release);
            tokio::time::timeout(Duration::from_secs(5), async {
                let (result, ()) = tokio::join!(
                    service.speak(
                        &playback,
                        None,
                        "Fixture.".into(),
                        Some("template:pcm".into()),
                        None,
                        "request".into()
                    ),
                    async {
                        playback.audio.notified().await;
                        if cancel {
                            assert!(service.cancel_request(Some("request")).await);
                        } else {
                            release.take().unwrap().send(()).unwrap();
                        }
                    }
                );
                if cancel {
                    assert!(result.is_ok());
                } else {
                    assert!(result.is_err());
                }
            })
            .await
            .expect("late error or cancellation must terminate promptly");
            assert_eq!(service.cache.read().await.len(), 0);
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(2), server)
                    .await
                    .expect("client must disconnect")
                    .unwrap(),
                !cancel
            );
            let events = playback.events.lock().unwrap();
            let bytes = pcm_integration_live_bytes(&events);
            assert!(!bytes.is_empty());
            assert!(bytes.len() <= 9_600);
            assert_eq!(
                events
                    .iter()
                    .filter(|e| matches!(e, TtsPlaybackEvent::Error(_)))
                    .count(),
                usize::from(!cancel)
            );
            assert!(
                matches!(events.last(), Some(TtsPlaybackEvent::End(end)) if matches!((&end.status,cancel),(TtsFinishStatus::Cancelled,true)|(TtsFinishStatus::Error,false)))
            );
        }
    }

    #[tokio::test]
    async fn pcm_integration_file_and_snapshot_exact_wav() {
        use wiremock::{
            matchers::{body_json, method, path},
            Mock, MockServer, ResponseTemplate,
        };
        let server = MockServer::start().await;
        let raw = vec![1, 0, 255, 127, 0, 128, 255, 255];
        Mock::given(method("POST"))
            .and(path("/v1/audio/speech"))
            .and(body_json(pcm_integration_payload("Fixture.")))
            .respond_with(ResponseTemplate::new(200).set_body_raw(raw.clone(), "audio/pcm"))
            .expect(3)
            .mount(&server)
            .await;
        let service = TtsService::init_from_config(&pcm_integration_config(&server.uri())).await;
        let expected = wrap_pcm_s16le_as_wav(&raw, 24_000, 1).unwrap();
        assert_eq!(
            service.synthesize_text("Fixture.", None).await.unwrap(),
            expected
        );
        assert_eq!(
            service
                .execution_snapshot(None, None)
                .await
                .unwrap()
                .synthesize("Fixture.")
                .await
                .unwrap(),
            expected
        );
        for id in ["new", "cached"] {
            let playback = RecordingPlayback::default();
            service
                .speak(
                    &playback,
                    None,
                    "Fixture.".into(),
                    Some("template:pcm".into()),
                    None,
                    id.into(),
                )
                .await
                .unwrap();
            let events = playback.events.lock().unwrap();
            assert_eq!(pcm_integration_live_bytes(&events), raw);
        }
        assert_eq!(server.received_requests().await.unwrap().len(), 3);
    }

    #[tokio::test]
    async fn pcm_integration_file_consumers_reject_late_partial_frame() {
        use std::time::Duration;
        for snapshot in [false, true] {
            let (origin, release, server) =
                pcm_integration_gated_server([1u8, 0].repeat(4_800), vec![77]).await;
            let service = TtsService::init_from_config(&pcm_integration_config(&origin)).await;
            release.send(()).unwrap();
            let result = tokio::time::timeout(Duration::from_secs(5), async {
                if snapshot {
                    service
                        .execution_snapshot(None, None)
                        .await
                        .unwrap()
                        .synthesize("Fixture.")
                        .await
                } else {
                    service.synthesize_text("Fixture.", None).await
                }
            })
            .await
            .unwrap();
            assert!(
                result.is_err(),
                "must not export a valid-looking WAV from a malformed stream"
            );
            assert!(server.await.unwrap());
            assert_eq!(service.cache.read().await.len(), 0);
        }
    }

    #[tokio::test]
    async fn pcm_integration_multiple_sentences_preserve_order_and_stop_on_closed_output() {
        use wiremock::{
            matchers::{body_json, method, path},
            Mock, MockServer, ResponseTemplate,
        };
        // A synchronous closed/overloaded output sink is the backend failure
        // contract, not a claim of feedback/backpressure from real WebView.
        #[derive(Default)]
        struct PendingSink {
            state: SyncMutex<(usize, Vec<TtsPlaybackEvent>)>,
        }
        impl TtsPlayback for PendingSink {
            fn emit(&self, event: TtsPlaybackEvent) -> Result<(), String> {
                let mut state = self.state.lock().unwrap();
                if let TtsPlaybackEvent::Audio(audio) = &event {
                    if audio.data.len() > 1_000_000 - state.0 {
                        return Err("fixture pending audio limit".into());
                    }
                    state.0 += audio.data.len();
                }
                state.1.push(event);
                Ok(())
            }
        }
        let server = MockServer::start().await;
        for (text, value) in [("One.", 1u8), ("Two.", 2u8), ("Three.", 3u8)] {
            Mock::given(method("POST"))
                .and(path("/v1/audio/speech"))
                .and(body_json(pcm_integration_payload(text)))
                .respond_with(
                    ResponseTemplate::new(200).set_body_raw(vec![value; 640_000], "audio/pcm"),
                )
                .mount(&server)
                .await;
        }
        let service = TtsService::init_from_config(&pcm_integration_config(&server.uri())).await;
        let sink = PendingSink::default();
        assert!(service
            .speak(
                &sink,
                None,
                "One.Two.Three.".into(),
                Some("template:pcm".into()),
                None,
                "long".into()
            )
            .await
            .is_err());
        let reqs = server.received_requests().await.unwrap();
        assert_eq!(
            reqs.len(),
            2,
            "must not initiate a third sentence after closed output"
        );
        assert_eq!(
            service.cache.read().await.len(),
            1,
            "only completed first sentence cached"
        );
        let state = sink.state.lock().unwrap();
        let bytes = pcm_integration_live_bytes(&state.1);
        assert_eq!(bytes.len(), state.0);
        assert!(bytes.len() > 640_000 && bytes.len() <= 1_000_000);
        assert!(bytes[..640_000].iter().all(|&v| v == 1));
        assert!(bytes[640_000..].iter().all(|&v| v == 2));
        assert!(
            matches!(state.1.last(),Some(TtsPlaybackEvent::End(end)) if matches!(end.status,TtsFinishStatus::Error))
        );
    }
}
