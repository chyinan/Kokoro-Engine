pub(crate) mod alignment_install;
pub mod azure;
pub mod browser;
pub mod cache;
pub mod cloud_base;
pub mod config;
pub(crate) mod desktop;
pub mod edge;
mod head_tts;
pub mod interface;
pub mod local_gpt_sovits;
pub mod local_vits;
pub mod manager;
pub mod omnivoice;
pub mod openai;
pub mod openai_realtime;
pub mod queue;
pub mod router;
pub(crate) mod speech_alignment;
pub(crate) mod template_wav;
pub mod voice_registry;

pub use config::{load_config, TtsSystemConfig};
pub use interface::{
    AudioFormat, Gender, ProviderCapabilities, TtsAudioChunk, TtsAudioStream, TtsEngine, TtsError,
    TtsParams, TtsProvider, VoiceProfile,
};
pub use manager::{ProviderStatus, TtsService};
pub(crate) use manager::{TtsPlayback, TtsPlaybackEvent};
