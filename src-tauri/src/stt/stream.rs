//! Streaming Audio Handler
//!
//! Handles incoming raw PCM audio chunks from the frontend, buffers them with limits,
//! and dispatches to the STT service as standardized AudioChunks.

use crate::stt::{AudioChunk, SttService, TranscriptionResult};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};

// Limit buffer to 120 seconds to prevent OOM
pub const SAMPLE_RATE: u32 = 16000;
const MAX_BUFFER_SECONDS: usize = 120;
pub const MAX_SAMPLES: usize = MAX_BUFFER_SECONDS * SAMPLE_RATE as usize;

#[derive(Debug)]
pub struct AudioStreamState {
    pub samples: Vec<f32>,
    /// How many seconds of audio have been pruned from the start.
    /// Used to adjust timestamps so they remain consistent relative to the start of the recording.
    pub time_offset_seconds: f32,
    // Changes whenever samples are removed or a recording is reset.
    revision: u64,
}

impl AudioStreamState {
    fn new() -> Self {
        Self {
            samples: Vec::with_capacity(SAMPLE_RATE as usize * 10),
            time_offset_seconds: 0.0,
            revision: 0,
        }
    }

    fn clear(&mut self) {
        self.samples.clear();
        self.time_offset_seconds = 0.0;
        self.revision = self.revision.wrapping_add(1);
    }

    fn prefix_to_commit(&self, keep_samples: usize) -> (Vec<f32>, f32, u64) {
        let count = self.samples.len().saturating_sub(keep_samples);
        (
            self.samples[..count].to_vec(),
            self.time_offset_seconds,
            self.revision,
        )
    }

    fn commit_prefix(&mut self, revision: u64, sample_count: usize) -> Result<(), String> {
        if revision != self.revision || sample_count > self.samples.len() {
            return Err("Recording changed during transcription".to_string());
        }
        self.samples.drain(..sample_count);
        self.time_offset_seconds += sample_count as f32 / SAMPLE_RATE as f32;
        self.revision = self.revision.wrapping_add(1);
        Ok(())
    }
}

pub struct AudioBuffer {
    pub state: Mutex<AudioStreamState>,
}

impl Default for AudioBuffer {
    fn default() -> Self {
        Self::new()
    }
}

impl AudioBuffer {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(AudioStreamState::new()),
        }
    }

    pub(crate) fn discard(&self) -> Result<(), String> {
        let mut stream = self
            .state
            .lock()
            .map_err(|_| "Failed to lock audio buffer")?;
        stream.clear();
        Ok(())
    }

    pub fn append_samples<I>(&self, chunk: I) -> Result<(), String>
    where
        I: IntoIterator<Item = f32>,
    {
        let mut stream = self
            .state
            .lock()
            .map_err(|_| "Failed to lock audio buffer")?;

        let sanitized_chunk: Vec<f32> = chunk
            .into_iter()
            .map(|sample| {
                if sample.is_nan() || sample.is_infinite() {
                    0.0
                } else {
                    sample
                }
            })
            .collect();

        if stream.samples.len() + sanitized_chunk.len() > MAX_SAMPLES {
            return Err(format!(
                "Audio buffer limit exceeded (max {}s). Please keep recordings short.",
                MAX_BUFFER_SECONDS
            ));
        }

        stream.samples.extend(sanitized_chunk);
        Ok(())
    }
}

/// Append a chunk of audio data (float32 PCM, 16kHz mono).
#[tauri::command]
#[specta::specta]
pub async fn process_audio_chunk(
    state: State<'_, AudioBuffer>,
    chunk: Vec<f32>,
) -> Result<(), String> {
    state.append_samples(chunk)
}

/// Finalize the stream and transcribe. Clears the buffer.
#[tauri::command]
#[specta::specta]
pub async fn complete_audio_stream(
    app_handle: AppHandle,
    state: State<'_, AudioBuffer>,
) -> Result<TranscriptionResult, String> {
    let (raw_data, offset) = {
        let mut stream = state
            .state
            .lock()
            .map_err(|_| "Failed to lock audio buffer")?;
        let data = stream.samples.clone();
        let offset = stream.time_offset_seconds;
        stream.clear(); // Reset for next turn and invalidate stale commits.
        (data, offset)
    };

    transcribe_helper(&app_handle, raw_data, offset).await
}

/// Transcribe the current buffer WITHOUT clearing it.
/// Useful for intermediate feedback (snapshot).
#[tauri::command]
#[specta::specta]
pub async fn snapshot_audio_stream(
    app_handle: AppHandle,
    state: State<'_, AudioBuffer>,
) -> Result<TranscriptionResult, String> {
    let (raw_data, offset) = {
        let stream = state
            .state
            .lock()
            .map_err(|_| "Failed to lock audio buffer")?;
        (stream.samples.clone(), stream.time_offset_seconds)
    };

    transcribe_helper(&app_handle, raw_data, offset).await
}

/// Transcribe a fixed prefix and prune it only after successful recognition.
/// Audio captured during recognition and the `keep_seconds` tail stay buffered.
#[tauri::command]
#[specta::specta]
pub async fn prune_audio_buffer(
    app_handle: AppHandle,
    state: State<'_, AudioBuffer>,
    keep_seconds: f32,
) -> Result<TranscriptionResult, String> {
    if !keep_seconds.is_finite() || keep_seconds < 0.0 {
        return Err("Invalid retained audio duration".to_string());
    }
    let keep_samples = (keep_seconds * SAMPLE_RATE as f32) as usize;
    let (raw_data, offset, revision) = {
        let stream = state
            .state
            .lock()
            .map_err(|_| "Failed to lock audio buffer")?;
        stream.prefix_to_commit(keep_samples)
    };
    let sample_count = raw_data.len();
    let result = transcribe_helper(&app_handle, raw_data, offset).await?;
    let mut stream = state
        .state
        .lock()
        .map_err(|_| "Failed to lock audio buffer")?;
    stream.commit_prefix(revision, sample_count)?;
    Ok(result)
}

/// Discard current buffer without transcribing.
#[tauri::command]
#[specta::specta]
pub async fn discard_audio_stream(state: State<'_, AudioBuffer>) -> Result<(), String> {
    state.discard()
}

/// Helper function to encapsulate transcription logic
async fn transcribe_helper(
    app_handle: &AppHandle,
    raw_data: Vec<f32>,
    time_offset: f32,
) -> Result<TranscriptionResult, String> {
    if raw_data.is_empty() {
        return Ok(TranscriptionResult {
            text: String::new(),
            segments: Vec::new(),
            processing_time: std::time::Duration::ZERO,
        });
    }

    // Construct standardized AudioChunk
    let chunk = AudioChunk {
        samples: std::sync::Arc::new(raw_data),
        sample_rate: SAMPLE_RATE,
    };

    // Get STT Service
    let stt_service = app_handle.state::<SttService>();

    // Transcribe
    let mut result = stt_service
        .transcribe(&crate::stt::AudioSource::Chunk(chunk), None)
        .await
        .map_err(|e| e.to_string())?;

    // Apply time offset correction to segments
    if time_offset > 0.0 {
        for segment in &mut result.segments {
            segment.start += time_offset;
            segment.end += time_offset;
        }
    }

    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completed_window_preserves_its_retained_tail_and_late_samples() {
        let mut stream = AudioStreamState::new();
        stream.samples.extend([1.0, 2.0, 3.0, 4.0]);
        let (captured, offset, revision) = stream.prefix_to_commit(1);
        assert_eq!(captured, [1.0, 2.0, 3.0]);
        assert_eq!(offset, 0.0);
        // More audio arrives while the STT provider processes the fixed prefix.
        stream.samples.extend([5.0, 6.0]);
        stream.commit_prefix(revision, captured.len()).unwrap();
        assert_eq!(stream.samples, [4.0, 5.0, 6.0]);
        assert_eq!(stream.time_offset_seconds, 3.0 / SAMPLE_RATE as f32);
        assert!(stream.commit_prefix(revision, captured.len()).is_err());
        assert_eq!(stream.samples, [4.0, 5.0, 6.0]);
    }

    #[test]
    fn stale_window_cannot_prune_a_new_recording() {
        let mut stream = AudioStreamState::new();
        stream.samples.extend([1.0, 2.0]);
        let (captured, _, revision) = stream.prefix_to_commit(0);
        stream.clear();
        stream.samples.extend([3.0, 4.0]);
        assert!(stream.commit_prefix(revision, captured.len()).is_err());
        assert_eq!(stream.samples, [3.0, 4.0]);
        assert_eq!(stream.time_offset_seconds, 0.0);
    }
}
