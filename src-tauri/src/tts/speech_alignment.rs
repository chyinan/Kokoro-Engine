//! Optional, offline CTC alignment for complete Mandarin WAV responses.
use ort::{session::Session, value::Tensor};
use rustfft::{num_complex::Complex32, FftPlanner};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, io::Read, path::Path, sync::OnceLock, time::Duration};
use tokio::sync::Mutex;

type Cue = (&'static str, f64, f64);

pub(super) fn attach(mut wav: Vec<u8>, cues: &[(&str, f64, f64)]) -> Option<Vec<u8>> {
    let payload = serde_json::to_vec(cues).ok()?;
    wav.extend_from_slice(b"KVIS");
    wav.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    wav.extend_from_slice(&payload);
    if wav.len() % 2 == 1 {
        wav.push(0);
    }
    let size = (wav.len() - 8) as u32;
    wav[4..8].copy_from_slice(&size.to_le_bytes());
    Some(wav)
}

static ENGINE: Mutex<OnceLock<Option<Aligner>>> = Mutex::const_new(OnceLock::new());

fn directory(text: &str) -> Option<std::path::PathBuf> {
    if text.len() > 1800 || !text.chars().any(is_han) {
        return None;
    }
    let dir = crate::utils::paths::try_app_data_dir()
        .ok()?
        .join("models/tiny-aligner");
    dir.join("model.onnx").is_file().then_some(dir)
}

/// Load once while the provider synthesizes the first Chinese sentence.
pub(super) fn prepare(text: &str) {
    let Some(dir) = directory(text) else { return };
    let Ok(state) = ENGINE.try_lock() else { return };
    if state.get().is_none() {
        tokio::task::spawn_blocking(move || {
            state.get_or_init(|| Aligner::load(&dir));
        });
    }
}

pub(super) async fn align(text: &str, wav: Vec<u8>) -> Vec<u8> {
    if !wav.starts_with(b"RIFF") || wav.len() > 12 * 1024 * 1024 {
        return wav;
    }
    let Some(dir) = directory(text) else {
        return wav;
    };
    let Ok(mut state) = tokio::time::timeout(Duration::from_millis(350), ENGINE.lock()).await
    else {
        return wav;
    };
    if matches!(state.get(), Some(None)) {
        return wav;
    }
    let audio = wav.clone();
    let input = text.to_owned();
    let work = tokio::task::spawn_blocking(move || {
        state.get_or_init(|| Aligner::load(&dir));
        state.get_mut()?.as_mut()?.cues(&input, &audio)
    });
    if let Ok(Ok(Some(cues))) = tokio::time::timeout(Duration::from_millis(550), work).await {
        return attach(wav, &cues).expect("finite viseme timestamps");
    }
    wav
}

fn is_han(c: char) -> bool {
    ('一'..='鿿').contains(&c)
}

#[derive(Deserialize)]
struct Dictionary {
    lexicon: HashMap<String, Vec<String>>,
    phone2idx: HashMap<String, usize>,
}

struct Aligner {
    session: Session,
    dict: Dictionary,
}

fn verified(path: &Path, size: usize, hash: &str) -> Option<Vec<u8>> {
    let mut bytes = Vec::with_capacity(size);
    std::fs::File::open(path)
        .ok()?
        .take(size as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() == size && format!("{:x}", Sha256::digest(&bytes)) == hash).then_some(bytes)
}

impl Aligner {
    fn load(dir: &Path) -> Option<Self> {
        let model = verified(
            &dir.join("model.onnx"),
            3723241,
            "7be7a4491c1e4678d9433be0cc47766e9288172430b594fbfa9991095c6c04d3",
        )?;
        let dictionary = verified(
            &dir.join("lexicon.json"),
            10570636,
            "5c31d6c21a149bfc22f7af2b970d16816c01029c091b22afeb866785c69f7409",
        )?;
        let dict = serde_json::from_slice(&dictionary).ok()?;
        let session = Session::builder()
            .ok()?
            .with_intra_threads(2)
            .ok()?
            .with_inter_threads(1)
            .ok()?
            .commit_from_memory(&model)
            .ok()?;
        Some(Self { session, dict })
    }

    fn cues(&mut self, text: &str, wav: &[u8]) -> Option<Vec<Cue>> {
        let phones = self.dict.pronunciation(text)?;
        let labels = phones
            .iter()
            .map(|p| self.dict.phone2idx.get(*p).copied())
            .collect::<Option<Vec<_>>>()?;
        let signal = mono_16k(wav)?;
        let duration = signal.len() as f64 / 16.;
        let mel = features(&signal);
        let input = Tensor::from_array(([1, mel.len() / 40, 40], mel)).ok()?;
        let output = self.session.run(ort::inputs!["mel"=>input]).ok()?;
        let (shape, scores) = output.get("log_probs")?.try_extract_tensor::<f32>().ok()?;
        if shape.len() != 2 || shape[1] != 258 {
            return None;
        }
        let peaks = align_peaks(scores, 258, &labels)?;
        let gate = signal.iter().fold(0.0_f32, |v, x| v.max(x.abs())) * 0.012;
        let voiced: Vec<_> = signal
            .chunks(160)
            .map(|chunk| chunk.iter().any(|s| s.abs() > gate))
            .collect();
        let mut cues = Vec::new();
        for (i, &frame) in peaks.iter().enumerate() {
            let center = frame as f64 * 20.;
            let left = if i == 0 {
                0.
            } else {
                (frame + peaks[i - 1]) as f64 * 10.
            };
            let right = peaks
                .get(i + 1)
                .map_or(duration, |&next| (frame + next) as f64 * 10.);
            // Preserve pauses instead of stretching a vowel across a silent gap.
            let mut start = left.max(center - 85.);
            let mut end = right.min(center + 145.).min(duration);
            // Short silent closures belong to consonants. Trim only at the
            // edges of longer pauses, leaving a frame of anticipatory motion.
            if center - left > 85. || right - center > 145. || i == 0 || i + 1 == phones.len() {
                let first = (start / 10.) as usize;
                let span = voiced.get(first..(end / 10.).ceil() as usize)?;
                if let Some(on) = span.iter().position(|x| *x) {
                    let off = span.iter().rposition(|x| *x)?;
                    start = start.max((first + on) as f64 * 10. - 10.);
                    end = end.min((first + off + 2) as f64 * 10.);
                } else {
                    continue;
                }
            }
            if end <= start {
                return None;
            }
            let phone = phones[i].trim_end_matches(|c: char| c.is_ascii_digit());
            let (first, last) = mouth(phone);
            if let Some(last) = last.filter(|_| end - start >= 80.) {
                let split = (end - start) * 0.52;
                cues.push((first, start, split));
                cues.push((last, start + split, end - start - split));
            } else {
                cues.push((first, start, end - start));
            }
        }
        (!cues.is_empty()).then_some(cues)
    }
}

impl Dictionary {
    fn pronunciation(&self, mut text: &str) -> Option<Vec<&str>> {
        let mut phones = Vec::new();
        while let Some(c) = text.chars().next() {
            let entry = if is_han(c) {
                let n = text.chars().take(6).take_while(|&c| is_han(c)).count();
                let len = (1..=n)
                    .rev()
                    .map(|n| n * 3)
                    .find(|&len| self.lexicon.contains_key(&text[..len]))?;
                let (word, rest) = text.split_at(len);
                text = rest;
                self.lexicon.get(word)?
            } else if c.is_ascii_alphabetic() {
                let end = text.bytes().take_while(u8::is_ascii_alphabetic).count();
                let (word, rest) = text.split_at(end);
                text = rest;
                self.lexicon.get(&word.to_ascii_uppercase())?
            } else {
                if c.is_alphanumeric() {
                    return None;
                }
                text = &text[c.len_utf8()..];
                continue;
            };
            phones.extend(entry.iter().map(String::as_str));
            if phones.len() > 640 {
                return None;
            }
        }
        (!phones.is_empty()).then_some(phones)
    }
}

fn mouth(p: &str) -> (&'static str, Option<&'static str>) {
    let shape = match p {
        "b" | "p" | "m" | "M" | "B" | "P" => "PP",
        "f" | "F" | "V" => "FF",
        "zh" | "ch" | "sh" | "j" | "q" | "x" | "CH" | "SH" | "JH" | "ZH" => "CH",
        "z" | "c" | "s" | "S" | "Z" => "SS",
        "t" | "d" | "D" | "T" => "DD",
        "k" | "g" | "h" | "G" | "K" | "HH" => "kk",
        "l" | "n" | "N" | "L" | "NG" => "nn",
        "r" | "er" | "R" | "ER" => "RR",
        "TH" | "DH" => "TH",
        "i" | "ii" | "in" | "ing" | "ix" | "iy" | "iz" | "IY" | "IH" | "Y" => "I",
        "u" | "uu" | "v" | "vv" | "un" | "vn" | "ueng" | "UW" | "UH" | "W" => "U",
        "o" | "oo" | "ong" | "AO" | "OW" => "O",
        "e" | "ee" | "en" | "eng" | "EH" | "EY" => "E",
        "ai" | "AY" => return ("aa", Some("I")),
        "ei" => return ("E", Some("I")),
        "ao" | "AW" => return ("aa", Some("O")),
        "ou" => return ("O", Some("U")),
        "ia" | "ian" | "iang" | "iao" => return ("I", Some("aa")),
        "iu" | "iong" => return ("I", Some("O")),
        "ie" => return ("I", Some("E")),
        "ua" | "uai" | "uan" | "uang" | "van" => return ("U", Some("aa")),
        "ve" => return ("U", Some("E")),
        "ui" => return ("U", Some("I")),
        "uo" => return ("U", Some("O")),
        "sil" => "sil",
        _ => "aa",
    };
    (shape, None)
}

// Viterbi on alternating blank / phone states. Adjacent identical phones
// must visit a blank. Keep just two score rows and one byte per backpointer.
fn align_peaks(scores: &[f32], width: usize, labels: &[usize]) -> Option<Vec<usize>> {
    let frames = scores.len() / width;
    let states = labels.len() * 2 + 1;
    if labels.is_empty() || frames < labels.len() || labels.iter().any(|&v| v == 0 || v >= width) {
        return None;
    }
    let mut back = vec![0u8; states * frames];
    let mut prev = vec![f32::NEG_INFINITY; states];
    let mut next = prev.clone();
    prev[0] = 0.;
    for (t, row) in scores.chunks_exact(width).enumerate() {
        for s in 0..states {
            let label = if s % 2 == 0 { 0 } else { labels[s / 2] };
            let mut from = s;
            if s > 0 && prev[s - 1] > prev[from] {
                from = s - 1
            }
            if s >= 3 && s % 2 == 1 && labels[s / 2 - 1] != label && prev[s - 2] > prev[from] {
                from = s - 2
            }
            next[s] = prev[from] + row[label];
            back[t * states + s] = (s - from) as u8;
        }
        std::mem::swap(&mut next, &mut prev);
    }
    let mut state = states - 1;
    if prev[state - 1] > prev[state] {
        state -= 1
    }
    if !prev[state].is_finite() {
        return None;
    }
    let mut peaks = vec![0; labels.len()];
    let mut best = vec![f32::NEG_INFINITY; labels.len()];
    for t in (0..frames).rev() {
        if state % 2 == 1 {
            let i = state / 2;
            let score = scores[t * width + labels[i]];
            if score > best[i] {
                peaks[i] = t;
                best[i] = score;
            }
        }
        state -= back[t * states + state] as usize;
    }
    // A path can exist even for unrelated text. Reject weak acoustic evidence
    // on this specific bilingual model; this is not a calibrated probability.
    let mean = best.iter().sum::<f32>() / best.len() as f32;
    (mean >= -17.0).then_some(peaks)
}

fn mono_16k(wav: &[u8]) -> Option<Vec<f32>> {
    let mut reader = hound::WavReader::new(std::io::Cursor::new(wav)).ok()?;
    let spec = reader.spec();
    let rate = spec.sample_rate as usize;
    if !(8000..=96000).contains(&rate)
        || !(1..=2).contains(&spec.channels)
        || !(rate / 10..=rate * 20).contains(&(reader.duration() as usize))
    {
        return None;
    }
    let samples = match spec.sample_format {
        hound::SampleFormat::Float => reader
            .samples::<f32>()
            .collect::<Result<Vec<_>, _>>()
            .ok()?,
        hound::SampleFormat::Int => {
            let scale = 2f32.powi(i32::from(spec.bits_per_sample) - 1);
            reader
                .samples::<i32>()
                .map(|s| s.map(|n| n as f32 / scale))
                .collect::<Result<Vec<_>, _>>()
                .ok()?
        }
    };
    let mono: Vec<_> = samples
        .chunks_exact(spec.channels as usize)
        .map(|ch| ch.iter().sum::<f32>() / ch.len() as f32)
        .collect();
    if mono.is_empty()
        || !mono.iter().all(|x| x.is_finite())
        || !mono.iter().any(|x| x.abs() > 0.005)
    {
        return None;
    }
    Some(
        (0..mono.len() * 16000 / rate)
            .map(|i| {
                let pos = i * rate;
                let j = pos / 16000;
                let a = mono[j];
                a + (mono.get(j + 1).copied().unwrap_or(a) - a) * (pos % 16000) as f32 / 16000.
            })
            .collect(),
    )
}

// Tiny Aligner expects globally normalized log power in 40 HTK mel bands.
fn features(signal: &[f32]) -> Vec<f32> {
    let fft = FftPlanner::new().plan_fft_forward(512);
    let bins: [usize; 42] = std::array::from_fn(|i| {
        let hz = 780. * (8300f64 / 780.).powf(i as f64 / 41.) - 700.;
        (hz * 513. / 16000.) as usize
    });
    let hann: [f32; 400] =
        std::array::from_fn(|i| (std::f32::consts::PI * i as f32 / 400.).sin().powi(2));
    let mut mel = Vec::new();
    let mut scratch = vec![Complex32::default(); fft.get_inplace_scratch_len()];
    for start in (0..=signal.len()).step_by(160) {
        let mut frame = [Complex32::default(); 512];
        for (i, w) in hann.iter().enumerate() {
            let j = (start + i).abs_diff(256);
            frame[i].re = signal[if j < signal.len() {
                j
            } else {
                2 * signal.len() - 2 - j
            }] * w;
        }
        fft.process_with_scratch(&mut frame, &mut scratch);
        for band in bins.windows(3) {
            let (a, b, c) = (band[0], band[1], band[2]);
            let power = (a..c)
                .map(|k| {
                    let weight = if k < b {
                        (k - a) as f32 / (b - a) as f32
                    } else {
                        (c - k) as f32 / (c - b) as f32
                    };
                    frame[k].norm_sqr() * weight
                })
                .sum::<f32>();
            mel.push((power + 1e-6).ln());
        }
    }
    let mean = mel.iter().sum::<f32>() / mel.len() as f32;
    let std = (mel.iter().map(|x| (x - mean).powi(2)).sum::<f32>() / mel.len() as f32).sqrt();
    for value in &mut mel {
        *value = (*value - mean) / (std + 1e-5);
    }
    mel
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn repeats_need_a_blank_and_peaks_follow_the_waveform() {
        let frames = [-4., 0., 0., -5., -1., 0., 0., -4.];
        assert_eq!(align_peaks(&frames, 2, &[1, 1]), Some(vec![0, 2]));
        assert_eq!(align_peaks(&frames[..4], 2, &[1, 1]), None);
        assert_eq!(mouth("m"), ("PP", None));
        assert_eq!(align_peaks(&[-1., -25., -1., -27.], 2, &[1]), None);
        assert_eq!(mouth("ao"), ("aa", Some("O")));
        assert!(mono_16k(b"broken").is_none());
    }
    #[test]
    #[ignore = "requires local model and Mandarin test recordings"]
    fn real_voice() {
        let dir = std::path::PathBuf::from(std::env::var_os("ALIGNMENT_FIXTURES").unwrap());
        let start = std::time::Instant::now();
        let mut aligner = Aligner::load(&dir).unwrap();
        eprintln!("load {:?}", start.elapsed());
        for (name, text) in [
            ("sample", "妈妈，爸爸。我们一起去北京吧。"),
            (
                "test_audio_000",
                "这是对字幕和卡拉OK音频与文本强制对齐的测试。",
            ),
        ] {
            let wav = std::fs::read(dir.join(format!("{name}.wav"))).unwrap();
            let start = std::time::Instant::now();
            let cues = aligner.cues(text, &wav).unwrap();
            eprintln!("{name} {:?} {cues:?}", start.elapsed());
            assert!(cues.windows(2).all(|p| p[0].1 < p[1].1));
            if name == "sample" {
                assert!(aligner.cues("今天的天气非常好呀", &wav).is_none());
                assert_eq!(cues[0].0, "PP");
                assert_eq!(cues[4].0, "PP");
                for pause in [760., 1810.] {
                    assert!(!cues
                        .iter()
                        .any(|(_, start, d)| *start <= pause && start + d > pause));
                }
            }
        }
    }

    #[tokio::test]
    #[ignore = "requires local model and Mandarin test recordings"]
    async fn gpt_sovits_wav_keeps_samples_and_adds_timing() {
        use crate::tts::{local_gpt_sovits::LocalGPTSoVITSProvider, TtsParams, TtsProvider};
        use wiremock::{
            matchers::{method, path},
            Mock, MockServer, ResponseTemplate,
        };
        let dir = std::path::PathBuf::from(std::env::var_os("ALIGNMENT_FIXTURES").unwrap());
        let wav = std::fs::read(dir.join("sample.wav")).unwrap();
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/tts"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(wav.clone()))
            .mount(&server)
            .await;
        let provider = LocalGPTSoVITSProvider::new(server.uri());
        let text = "妈妈，爸爸。我们一起去北京吧。";
        prepare(text);
        assert!(ENGINE.lock().await.get().unwrap().is_some());
        let result = provider
            .synthesize(text, TtsParams::default())
            .await
            .unwrap();
        assert_eq!(&result[8..wav.len()], &wav[8..]);
        assert_eq!(&result[wav.len()..wav.len() + 4], b"KVIS");
    }
}
