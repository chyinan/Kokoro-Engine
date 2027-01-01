//! SenseVoice STT provider.
//!
//! Calls the FunAudioLLM SenseVoice FastAPI server (`/api/v1/asr`).

use super::interface::{
    AudioSource, SttEngine, SttError, TranscriptionResult, TranscriptionSegment,
};
use async_trait::async_trait;
use reqwest::multipart;
use serde::Deserialize;
use std::time::Duration;

#[derive(Clone)]
pub struct SenseVoiceProvider {
    provider_id: String,
    base_url: String,
    client: reqwest::Client,
}

impl SenseVoiceProvider {
    pub fn new(provider_id: String, base_url: Option<String>) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

        Ok(Self {
            provider_id,
            base_url: base_url.unwrap_or_else(|| "http://127.0.0.1:50000".to_string()),
            client,
        })
    }
}

// ── Response Types ──────────────────────────────────────

#[derive(Debug, Deserialize)]
struct SenseVoiceResponse {
    result: Vec<SenseVoiceItem>,
}

#[derive(Debug, Deserialize)]
struct SenseVoiceItem {
    /// Clean text with emotion/event tags stripped
    clean_text: String,
    /// Optional alignment: current servers return millisecond pairs plus a
    /// parallel word list; older integrations return [start_ms, end_ms, word].
    #[serde(default)]
    timestamp: serde_json::Value,
    #[serde(default)]
    words: serde_json::Value,
}

impl SenseVoiceItem {
    fn timed_words(&self) -> Option<Vec<TranscriptionSegment>> {
        let rows = self.timestamp.as_array()?;
        let separate_words = if rows.first()?.as_array()?.len() == 2 {
            let words = self
                .words
                .as_array()
                .filter(|words| words.len() == rows.len())?;
            Some(words)
        } else {
            None
        };

        let mut previous = None;
        rows.iter()
            .enumerate()
            .map(|(i, row)| {
                let row = row.as_array()?;
                let token = match (separate_words, row.as_slice()) {
                    (Some(words), [_, _]) => words[i].as_str()?,
                    (None, [_, _, token, ..]) => token.as_str()?,
                    _ => return None,
                }
                .trim();
                let (start_ms, end_ms) = (row[0].as_f64()?, row[1].as_f64()?);
                let start = (start_ms / 1000.0) as f32;
                let end = (end_ms / 1000.0) as f32;
                if token.is_empty()
                    || !start.is_finite()
                    || !end.is_finite()
                    || start_ms < 0.0
                    || end_ms < start_ms
                    || previous.is_some_and(|(s, e)| start_ms < s || end_ms < e)
                {
                    return None;
                }
                previous = Some((start_ms, end_ms));
                Some(TranscriptionSegment {
                    start,
                    end,
                    text: token.into(),
                    confidence: None,
                })
            })
            .collect()
    }
}

// ── SttEngine impl ──────────────────────────────────────

#[async_trait]
impl SttEngine for SenseVoiceProvider {
    fn id(&self) -> String {
        self.provider_id.clone()
    }

    async fn is_available(&self) -> bool {
        let url = format!("{}/", self.base_url.trim_end_matches('/'));
        self.client
            .get(&url)
            .send()
            .await
            .map(|r| r.status().is_success())
            .unwrap_or(false)
    }

    async fn transcribe(
        &self,
        audio: &AudioSource,
        language: Option<&str>,
    ) -> Result<TranscriptionResult, SttError> {
        let start_time = std::time::Instant::now();

        // Build WAV bytes
        let (file_bytes, file_name, mime) = match audio {
            AudioSource::Chunk(chunk) => {
                (chunk.to_wav_bytes(), "audio.wav".to_string(), "audio/wav")
            }
            AudioSource::Encoded { data, format } => {
                let (ext, mime) = match format.to_lowercase().as_str() {
                    "mp3" | "mpeg" => ("mp3", "audio/mpeg"),
                    "m4a" | "mp4" => ("m4a", "audio/mp4"),
                    "flac" => ("flac", "audio/flac"),
                    "ogg" | "oga" => ("ogg", "audio/ogg"),
                    _ => ("wav", "audio/wav"),
                };
                (data.clone(), format!("audio.{}", ext), mime)
            }
        };

        let lang = language.unwrap_or("auto").to_string();
        let url = format!("{}/api/v1/asr", self.base_url.trim_end_matches('/'));

        let part = multipart::Part::bytes(file_bytes)
            .file_name(file_name)
            .mime_str(mime)
            .map_err(|e| SttError::IOError(e.to_string()))?;

        let form = multipart::Form::new()
            .part("files", part)
            .text("lang", lang);

        let response = self
            .client
            .post(&url)
            .multipart(form)
            .send()
            .await
            .map_err(|e| SttError::IOError(format!("Network error: {}", e)))?;

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            return Err(SttError::EngineUnavailable(format!(
                "SenseVoice error {}: {}",
                status, body
            )));
        }

        let resp: SenseVoiceResponse = response
            .json()
            .await
            .map_err(|e| SttError::Unknown(format!("Failed to parse SenseVoice JSON: {}", e)))?;

        if resp.result.is_empty() {
            return Ok(TranscriptionResult {
                text: String::new(),
                segments: Vec::new(),
                processing_time: start_time.elapsed(),
            });
        }

        let item = &resp.result[0];
        let text = item.clean_text.trim().to_string();

        // Alignment is optional; never turn missing/malformed timing into precise-looking data.
        let segments = item.timed_words().unwrap_or_default();

        Ok(TranscriptionResult {
            text,
            segments,
            processing_time: start_time.elapsed(),
        })
    }
}

#[cfg(test)]
mod tests {
    use crate::stt::{
        config::SttConfig,
        interface::{AudioChunk, AudioSource},
        service::SttService,
    };
    use serde_json::{json, Value};
    use std::sync::Arc;
    use wiremock::{matchers::path, Mock, MockServer, ResponseTemplate};

    #[tokio::test]
    async fn optional_word_alignment_is_not_a_whole_clip_guess() {
        let server = MockServer::start().await;
        type Case = (&'static str, Value, Vec<(&'static str, f32, f32)>);
        let cases: Vec<Case> = vec![
            (
                "current",
                json!({"timestamp":[[100,300],[310,500]],"words":["two","words"]}),
                vec![("two", 0.1, 0.3), ("words", 0.31, 0.5)],
            ),
            (
                "legacy",
                json!({"timestamp":[[100,300,"two"],[310,500,"words"]]}),
                vec![("two", 0.1, 0.3), ("words", 0.31, 0.5)],
            ),
            ("missing", json!({}), vec![]),
            (
                "unordered_start",
                json!({"timestamp":[[400,600],[100,700]],"words":["two","words"]}),
                vec![],
            ),
            (
                "unordered_end",
                json!({"timestamp":[[100,600],[200,500]],"words":["two","words"]}),
                vec![],
            ),
            (
                "overlap",
                json!({"timestamp":[[100,400],[300,500]],"words":["two","words"]}),
                vec![("two", 0.1, 0.4), ("words", 0.3, 0.5)],
            ),
            (
                "beyond_representable_secs",
                json!({"timestamp":[[100,1e300]],"words":["two"]}),
                vec![],
            ),
            (
                "unpaired",
                json!({"timestamp":[[100,300],[310,500]],"words":["two"]}),
                vec![],
            ),
            (
                "negative",
                json!({"timestamp":[[-1,300,"two"],[310,500,"words"]]}),
                vec![],
            ),
            (
                "backwards",
                json!({"timestamp":[[350,300],[310,500]],"words":["two","words"]}),
                vec![],
            ),
            (
                "empty_word",
                json!({"timestamp":[[100,300],[310,500]],"words":[" ","words"]}),
                vec![],
            ),
            (
                "bad_schema",
                json!({"timestamp":"not an alignment","words":"not aligned"}),
                vec![],
            ),
            (
                "mixed",
                json!({"timestamp":[[100,300],[310,500,"words"]],"words":["two","words"]}),
                vec![],
            ),
        ];
        let audio = AudioSource::Chunk(AudioChunk {
            samples: Arc::new(vec![0.0; 16000]),
            sample_rate: 16000,
        });
        for (id, mut response, expected) in cases {
            response["clean_text"] = json!("two words");
            Mock::given(path(format!("/{id}/api/v1/asr")))
                .respond_with(
                    ResponseTemplate::new(200).set_body_json(json!({"result":[response]})),
                )
                .expect(1)
                .mount(&server)
                .await;
            let config: SttConfig=serde_json::from_value(json!({"active_provider":"chosen","providers":[
                {"id":"chosen","provider_type":"sensevoice","base_url":format!("{}/{id}",server.uri())}
            ]})).unwrap();
            let result = SttService::init_from_config(&config)
                .await
                .transcribe(&audio, None)
                .await
                .unwrap();
            assert_eq!(result.text, "two words", "{id}");
            let observed = result
                .segments
                .iter()
                .map(|s| (s.text.as_str(), s.start, s.end))
                .collect::<Vec<_>>();
            assert_eq!(observed, expected, "{id}");
        }
    }
}
