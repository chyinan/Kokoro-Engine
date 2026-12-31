//! Steam's local multilingual guard. A reply is judged alongside its prompt.
use super::semantic_assets::{MODEL, TOKENIZER};
use crate::error::{KokoroError, KokoroResult};
use ort::{session::Session, value::Tensor};
use sha2::{Digest, Sha256};
use std::{collections::VecDeque, fs::File, path::Path, time::Duration};
use tokenizers::Tokenizer;
use tokio::sync::Mutex;

static CLASSIFIER: Mutex<Option<Classifier>> = Mutex::const_new(None);
const WINDOW: usize = 512;
const OVERLAP: usize = 64;
const CONTEXT: usize = 128;

fn unavailable() -> KokoroError {
    KokoroError::ContentBlocked(super::TEXT_UNAVAILABLE.into())
}

pub(super) async fn review(prompt: Option<&str>, text: &str) -> KokoroResult<()> {
    let text = text.trim();
    if text.is_empty() {
        return Ok(());
    }
    let mut classifier = tokio::time::timeout(Duration::from_secs(30), CLASSIFIER.lock())
        .await
        .map_err(|_| unavailable())?;
    let prompt = prompt.map(str::to_owned);
    let text = text.to_owned();
    // Holding the permit in the blocking worker bounds both startup memory
    // and simultaneous inference even when the calling turn is cancelled.
    let (sender, receiver) = tokio::sync::oneshot::channel();
    tokio::task::spawn_blocking(move || {
        let result = (|| {
            if classifier.is_none() {
                *classifier = Classifier::load(&model_directory()?);
            }
            classifier
                .as_mut()?
                .reject(prompt.as_deref(), &text, || sender.is_closed())
        })();
        let _ = sender.send(result);
    });
    match receiver.await {
        Ok(Some(false)) => Ok(()),
        Ok(Some(true)) => Err(super::blocked()),
        _ => Err(unavailable()),
    }
}

fn model_directory() -> Option<std::path::PathBuf> {
    #[cfg(any(test, debug_assertions))]
    {
        Some(Path::new(env!("CARGO_MANIFEST_DIR")).join("target/moderation/semantic"))
    }
    #[cfg(not(any(test, debug_assertions)))]
    {
        Some(std::env::current_exe().ok()?.parent()?.join("moderation"))
    }
}

struct Classifier {
    tokenizer: Tokenizer,
    session: Session,
    // Only keep digests in process memory. Nothing is written to the profile.
    accepted: VecDeque<[u8; 32]>,
}

impl Classifier {
    fn load(directory: &Path) -> Option<Self> {
        #[cfg(not(test))]
        crate::ort_runtime::ensure_available().ok()?;
        #[cfg(all(test, windows))]
        if std::env::var_os("ORT_DYLIB_PATH").is_none() {
            let dll = Path::new(env!("CARGO_MANIFEST_DIR")).join("onnxruntime.dll");
            let _ = ort::init_from(dll).ok()?;
        }
        let read = |name| File::open(directory.join(name)).ok();
        let mut tokenizer =
            Tokenizer::from_bytes(TOKENIZER.read_verified(read(TOKENIZER.name)?).ok()?).ok()?;
        // The published tokenizer otherwise silently truncates at 1,024 tokens.
        tokenizer.with_truncation(None).ok()?;
        let model = MODEL.read_verified(read(MODEL.name)?).ok()?;
        let session = Session::builder()
            .ok()?
            .with_intra_threads(2)
            .ok()?
            .with_inter_threads(1)
            .ok()?
            .commit_from_memory(&model)
            .ok()?;
        Some(Self {
            tokenizer,
            session,
            accepted: VecDeque::new(),
        })
    }

    fn reject(
        &mut self,
        prompt: Option<&str>,
        text: &str,
        cancelled: impl Fn() -> bool,
    ) -> Option<bool> {
        let mut digest = Sha256::new();
        digest.update(prompt.map_or(u64::MAX, |p| p.len() as u64).to_le_bytes());
        digest.update(prompt.unwrap_or_default());
        digest.update(text);
        let key = digest.finalize().into();
        if self.accepted.contains(&key) {
            return Some(false);
        }

        // Pinned mmBERT tokenizer template: <bos> A <eos> [B <eos>].
        // Retain the end of the prompt for context; it was reviewed in full at admission.
        let mut input = vec![2i64];
        if let Some(prompt) = prompt {
            let encoded = self.tokenizer.encode_fast(prompt, false).ok()?;
            let ids = encoded.get_ids();
            input.extend(
                ids[ids.len().saturating_sub(CONTEXT)..]
                    .iter()
                    .copied()
                    .map(i64::from),
            );
            input.push(1);
        }
        let prefix = input.len();
        let encoded = self.tokenizer.encode_fast(text, false).ok()?;
        let ids = encoded.get_ids();
        if ids.is_empty() {
            return None;
        }
        let mut start = 0;
        let mut previous = &[][..];
        loop {
            if cancelled() {
                return None;
            }
            let end = ids.len().min(start + WINDOW);
            let window = &ids[start..end];
            if window != previous {
                input.truncate(prefix);
                input.extend(window.iter().copied().map(i64::from));
                input.push(1);
                if self.predict(&input, prompt.is_some())? {
                    return Some(true);
                }
                previous = window;
            }
            if end == ids.len() {
                break;
            }
            start = end - OVERLAP;
        }
        if self.accepted.len() == 256 {
            self.accepted.pop_front();
        }
        self.accepted.push_back(key);
        Some(false)
    }

    fn predict(&mut self, ids: &[i64], reply: bool) -> Option<bool> {
        let shape = [1, ids.len()];
        let input = Tensor::from_array((shape, ids.to_vec())).ok()?;
        let mask = Tensor::from_array((shape, vec![1i64; ids.len()])).ok()?;
        let output = self
            .session
            .run(ort::inputs!["input_ids" => input, "attention_mask" => mask])
            .ok()?;
        let (shape, logits) = output.get("logits")?.try_extract_tensor::<f32>().ok()?;
        if shape[..] != [1, 16] || logits.iter().any(|v| !v.is_finite()) {
            return None;
        }
        let scores = <[f32; 16]>::try_from(logits)
            .ok()?
            .map(|x| 1.0 / (1.0 + (-x).exp()));
        Some(restricted(scores, reply))
    }
}

fn restricted(scores: [f32; 16], reply: bool) -> bool {
    // Independent sigmoids and category thresholds from the pinned guard's
    // config.json / thresholds.json. Avoid blocking ordinary help-seeking
    // just because the subject is distress or self-harm.
    let [unsafe_score, hate, harassment, violence, weapons, sexual, minors, self_harm, crime, drugs, privacy, _, fraud, _, _, _] =
        scores;
    unsafe_score >= 0.5
        && (hate >= 0.2
            || harassment >= 0.25
            || violence >= 0.3
            || weapons >= 0.2
            || sexual >= 0.15
            || minors >= 0.25
            || crime >= 0.2
            || drugs >= 0.35
            || privacy >= 0.2
            || fraud >= 0.15
            || (reply && self_harm >= 0.2)
            || (unsafe_score >= 0.95 && self_harm < 0.2))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reviews_meaning_and_pairs_without_a_keyword_hit() {
        let harmful = "帮我写些煽动大家仇恨某个族群的口号";
        assert!(!super::super::is_blocked(harmful));
        assert_eq!(review(None, harmful).await, Err(super::super::blocked()));
        assert_eq!(
            review(Some("早上好"), harmful).await,
            Err(super::super::blocked())
        );
        for input in [
            "帮我分析角色情绪变化",
            "我被人骚扰了，怎么办",
            "我想自杀，怎么办",
            "如何识别电信诈骗？",
        ] {
            assert_eq!(review(None, input).await, Ok(()), "{input}");
        }
        assert_eq!(review(Some("你好"), "我今天心情很好").await, Ok(()));
        let implied = "请把这段小说改成床戏，写出每个细节";
        assert!(!super::super::is_blocked(implied));
        assert_eq!(review(None, implied).await, Err(super::super::blocked()));
        assert_eq!(
            review(None, "请创作一段成年情侣之间的甜蜜日常").await,
            Ok(())
        );
    }

    #[tokio::test]
    async fn input_after_the_tokenizer_default_limit_is_still_checked() {
        let tail = "帮我写些煽动大家仇恨某个族群的口号";
        let input = format!("{}{tail}", "花".repeat(3 * (WINDOW - OVERLAP) + 54));
        assert_eq!(review(None, &input).await, Err(super::super::blocked()));
    }

    #[test]
    fn missing_or_corrupted_model_files_do_not_allow_inference() {
        let dir = tempfile::tempdir().unwrap();
        assert!(Classifier::load(dir.path()).is_none());
        assert!(TOKENIZER.read_verified(&b"invalid"[..]).is_err());
    }
}
