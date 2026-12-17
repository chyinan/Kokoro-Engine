//! Optional Tiny Aligner assets. Only the upstream URL and checksums ship.
use crate::error::KokoroError;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::Path,
    sync::atomic::{AtomicU8, Ordering},
    time::Duration,
};

const BASE: &str = "https://raw.githubusercontent.com/krmanik/tiny-aligner/1f07ad6d186c70baac4fae26c605cc84660d65f7/browser/public";
const FILES: [(&str, usize, &str); 2] = [
    (
        "model.onnx",
        3723241,
        "7be7a4491c1e4678d9433be0cc47766e9288172430b594fbfa9991095c6c04d3",
    ),
    (
        "lexicon.json",
        10570636,
        "5c31d6c21a149bfc22f7af2b970d16816c01029c091b22afeb866785c69f7409",
    ),
];
const IDLE: u8 = 255;
static PROGRESS: AtomicU8 = AtomicU8::new(IDLE);
struct Download;
impl Drop for Download {
    fn drop(&mut self) {
        PROGRESS.store(IDLE, Ordering::Release);
    }
}

#[derive(serde::Serialize, specta::Type, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum AlignmentStatus {
    Missing,
    Invalid,
    Installed,
    Downloading(u8),
}

fn plain(path: &Path, directory: bool) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    if directory {
        meta.is_dir()
    } else {
        meta.is_file()
    }
}

pub(super) fn read_verified(dir: &Path) -> Option<[Vec<u8>; 2]> {
    if !plain(dir.parent()?, true) || !plain(dir, true) {
        return None;
    }
    let mut out = [Vec::new(), Vec::new()];
    for ((name, size, hash), bytes) in FILES.into_iter().zip(&mut out) {
        let path = dir.join(name);
        if !plain(&path, false) {
            return None;
        }
        fs::File::open(path)
            .ok()?
            .take(size as u64 + 1)
            .read_to_end(bytes)
            .ok()?;
        if bytes.len() != size || format!("{:x}", Sha256::digest(&bytes)) != hash {
            return None;
        }
    }
    Some(out)
}

fn inspect(dir: &Path) -> AlignmentStatus {
    if !dir.exists() {
        AlignmentStatus::Missing
    } else if read_verified(dir).is_some() {
        AlignmentStatus::Installed
    } else {
        AlignmentStatus::Invalid
    }
}

pub async fn status() -> Result<AlignmentStatus, KokoroError> {
    let pct = PROGRESS.load(Ordering::Acquire);
    if pct != IDLE {
        return Ok(AlignmentStatus::Downloading(pct));
    }
    let dir = crate::utils::paths::try_app_data_dir()?.join("models/tiny-aligner");
    tokio::task::spawn_blocking(move || inspect(&dir))
        .await
        .map_err(|e| KokoroError::Internal(e.to_string()))
}

pub async fn install() -> Result<bool, KokoroError> {
    let root = crate::utils::paths::try_app_data_dir()?;
    PROGRESS
        .compare_exchange(IDLE, 0, Ordering::AcqRel, Ordering::Acquire)
        .map_err(|_| KokoroError::Validation("alignment_busy".into()))?;
    let _download = Download;
    download(&root, BASE)
        .await
        .map_err(|e| KokoroError::Internal(e.to_string()))
}

async fn download(root: &Path, base: &str) -> anyhow::Result<bool> {
    let models = root.join("models");
    let dir = models.join("tiny-aligner");
    let check = dir.clone();
    if tokio::task::spawn_blocking(move || inspect(&check)).await? == AlignmentStatus::Installed {
        return Ok(false);
    }
    fs::create_dir_all(&models)?;
    anyhow::ensure!(plain(&models, true), "alignment_path");
    let stage = tempfile::Builder::new()
        .prefix(".tiny-aligner-")
        .tempdir_in(&models)?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(180))
        .build()?;
    let total = FILES.iter().map(|item| item.1).sum::<usize>();
    let mut done = 0;
    for (name, size, hash) in FILES {
        let mut response = client
            .get(format!("{base}/{name}"))
            .send()
            .await?
            .error_for_status()?;
        let mut data = Vec::with_capacity(size);
        while let Some(chunk) = response.chunk().await? {
            anyhow::ensure!(chunk.len() <= size - data.len(), "alignment_size");
            data.extend_from_slice(&chunk);
            done += chunk.len();
            PROGRESS.store((done * 99 / total) as u8, Ordering::Release);
        }
        anyhow::ensure!(
            data.len() == size && format!("{:x}", Sha256::digest(&data)) == hash,
            "alignment_checksum"
        );
        let mut file = fs::File::create_new(stage.path().join(name))?;
        file.write_all(&data)?;
        file.sync_all()?;
    }
    anyhow::ensure!(
        plain(&models, true) && plain(stage.path(), true),
        "alignment_path"
    );
    if fs::symlink_metadata(&dir).is_ok() {
        anyhow::ensure!(plain(&dir, true), "alignment_path");
        // Preserve a partial or user-managed installation, including unrelated files.
        let old = models.join(format!(".tiny-aligner-backup-{}", uuid::Uuid::new_v4()));
        fs::rename(&dir, &old)?;
        if let Err(error) = fs::rename(stage.path(), &dir) {
            fs::rename(old, &dir)?;
            return Err(error.into());
        }
    } else {
        fs::rename(stage.path(), &dir)?;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn invalid_download_preserves_local_files() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("models/tiny-aligner");
        assert_eq!(inspect(&dir), AlignmentStatus::Missing);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("model.onnx"), "old").unwrap();
        let server = wiremock::MockServer::start().await;
        wiremock::Mock::given(wiremock::matchers::method("GET"))
            .respond_with(wiremock::ResponseTemplate::new(200).set_body_string("incomplete"))
            .mount(&server)
            .await;
        assert!(download(temp.path(), &server.uri()).await.is_err());
        assert_eq!(fs::read(dir.join("model.onnx")).unwrap(), b"old");
        assert_eq!(inspect(&dir), AlignmentStatus::Invalid);
        assert_eq!(fs::read_dir(dir.parent().unwrap()).unwrap().count(), 1);
    }
    #[tokio::test]
    #[ignore = "downloads the pinned upstream assets into a temporary profile"]
    async fn upstream_install_and_reuse() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("models/tiny-aligner");
        assert!(download(temp.path(), BASE).await.unwrap());
        assert_eq!(inspect(&dir), AlignmentStatus::Installed);
        assert!(!download(temp.path(), "http://127.0.0.1:1").await.unwrap());
    }
}
