//! HeadTTS REST returns phoneme-aligned visemes alongside a complete WAV.
use super::{
    config::ProviderConfig, Gender, ProviderCapabilities, TtsEngine, TtsError, TtsParams,
    TtsProvider, VoiceProfile,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::time::Duration;

pub(super) struct HeadTts {
    id: String,
    endpoint: String,
    voice: String,
    client: reqwest::Client,
}

impl HeadTts {
    pub(super) fn new(config: &ProviderConfig) -> Self {
        let base = config
            .base_url
            .as_deref()
            .or(config.endpoint.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("http://127.0.0.1:8882")
            .trim_end_matches('/')
            .trim_end_matches("/v1/synthesize")
            .trim_end_matches("/v1");
        Self {
            id: config.id.clone(),
            endpoint: format!("{base}/v1/synthesize"),
            voice: config
                .default_voice
                .clone()
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| "af_bella".into()),
            client: reqwest::Client::new(),
        }
    }
}

// Keep alignment attached through sentence reordering, cache hits and IPC.
// The private RIFF chunk contains only [viseme, start_ms, duration_ms] triples.
fn timed_wav(data: &Value) -> Result<Vec<u8>, TtsError> {
    let invalid = || TtsError::SynthesisFailed("HeadTTS returned invalid WAV audio".into());
    let wav = STANDARD
        .decode(data["audio"].as_str().ok_or_else(invalid)?)
        .map_err(|_| invalid())?;
    if !wav.starts_with(b"RIFF") || wav.get(8..12) != Some(b"WAVE") || wav.len() > 32 * 1024 * 1024
    {
        return Err(invalid());
    }
    let (Some(shapes), Some(starts), Some(lengths)) = (
        data["visemes"].as_array(),
        data["vtimes"].as_array(),
        data["vdurations"].as_array(),
    ) else {
        return Ok(wav);
    };
    if shapes.is_empty()
        || shapes.len() > 4096
        || shapes.len() != starts.len()
        || shapes.len() != lengths.len()
    {
        return Ok(wav);
    }
    let mut cues = Vec::with_capacity(shapes.len());
    let mut previous = 0.0;
    for ((shape, start), duration) in shapes.iter().zip(starts).zip(lengths) {
        let (Some(name), Some(start), Some(duration)) =
            (shape.as_str(), start.as_f64(), duration.as_f64())
        else {
            return Ok(wav);
        };
        let start = start.max(0.0);
        if name.len() > 4
            || !name.bytes().all(|c| c.is_ascii_alphabetic())
            || start < previous
            || duration <= 0.0
            || start + duration > 600_000.0
        {
            return Ok(wav);
        }
        previous = start;
        cues.push((name, start, duration));
    }
    super::speech_alignment::attach(wav, &cues).ok_or_else(invalid)
}

#[async_trait::async_trait]
impl TtsProvider for HeadTts {
    fn id(&self) -> String {
        self.id.clone()
    }
    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            supports_speed: true,
            ..Default::default()
        }
    }
    fn voices(&self) -> Vec<VoiceProfile> {
        let mut voices = vec![self.voice.as_str()];
        for name in ["af_bella", "am_fenrir"] {
            if name != self.voice {
                voices.push(name);
            }
        }
        voices
            .into_iter()
            .map(|name| VoiceProfile {
                voice_id: format!("{}_{name}", self.id),
                name: name.into(),
                gender: Gender::Neutral,
                language: "en-us".into(),
                engine: TtsEngine::Vits,
                provider_id: self.id.clone(),
                extra_params: Default::default(),
            })
            .collect()
    }
    fn cache_key_salt(&self) -> Option<String> {
        Some(json!(["headtts", self.endpoint, self.voice]).to_string())
    }
    async fn is_available(&self) -> bool {
        let url = format!("{}/hello", self.endpoint.trim_end_matches("/synthesize"));
        self.client
            .post(url)
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
    }
    async fn synthesize(&self, text: &str, params: TtsParams) -> Result<Vec<u8>, TtsError> {
        let voice = params
            .voice
            .as_deref()
            .filter(|v| !v.is_empty())
            .unwrap_or(&self.voice);
        let voice = voice
            .strip_prefix(&format!("{}_", self.id))
            .unwrap_or(voice);
        let failure =
            |e: reqwest::Error| TtsError::SynthesisFailed(format!("HeadTTS: {}", e.without_url()));
        let mut response = self
            .client
            .post(&self.endpoint)
            .json(&json!({
                "input": text, "voice": voice,
                "speed": params.speed.unwrap_or(1.0), "audioEncoding": "wav"
            }))
            .timeout(Duration::from_secs(90))
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(failure)?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(failure)? {
            if bytes.len() + chunk.len() > 46 * 1024 * 1024 {
                return Err(TtsError::SynthesisFailed(
                    "HeadTTS response too large".into(),
                ));
            }
            bytes.extend_from_slice(&chunk);
        }
        let data = serde_json::from_slice::<Value>(&bytes)
            .map_err(|_| TtsError::SynthesisFailed("HeadTTS returned invalid JSON".into()))?;
        timed_wav(&data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn rest_synthesis_uses_the_selected_voice_and_preserves_alignment() {
        use wiremock::{
            matchers::{body_partial_json, method, path},
            Mock, MockServer, ResponseTemplate,
        };
        let server = MockServer::start().await;
        let response = json!({
            "audio": STANDARD.encode(b"RIFF\x10\0\0\0WAVEdata\x04\0\0\0\x01\x02\x03\x04"),
            "visemes":["PP","aa"], "vtimes":[0,60], "vdurations":[60,130]
        });
        Mock::given(method("POST"))
            .and(path("/v1/synthesize"))
            .and(body_partial_json(
                json!({"input":"pa","voice":"af_bella","audioEncoding":"wav"}),
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(response))
            .mount(&server)
            .await;
        let config = serde_json::from_value(json!({
            "id":"test","provider_type":"headtts","base_url":server.uri()
        }))
        .unwrap();
        let provider = HeadTts::new(&config);
        let wav = provider
            .synthesize(
                "pa",
                TtsParams {
                    voice: Some("test_af_bella".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(&wav[24..28], b"KVIS");
    }
    #[test]
    fn preserves_audio_and_keeps_only_timing_metadata() {
        let original = b"RIFF\x10\0\0\0WAVEdata\x04\0\0\0\x01\x02\x03\x04";
        let mut data = json!({"audio":STANDARD.encode(original),"words":["private"],"visemes":["PP","aa"],"vtimes":[0,65],"vdurations":[65,130]});
        let bytes = timed_wav(&data).unwrap();
        assert_eq!(&bytes[8..24], &original[8..]);
        assert_eq!(&bytes[24..28], b"KVIS");
        assert_eq!(
            u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize,
            bytes.len() - 8
        );
        assert!(!String::from_utf8_lossy(&bytes).contains("private"));
        data["vtimes"] = json!([50, 10]);
        assert_eq!(timed_wav(&data).unwrap(), original);
    }
}
