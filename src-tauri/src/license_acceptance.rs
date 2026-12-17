use sha2::{Digest, Sha256};
use std::{io, path::Path};

const TERMS: &str = include_str!("../resources/EULA.txt");

fn accept(profile: &Path, terms: &str, ask: impl FnOnce() -> bool) -> io::Result<bool> {
    let receipt = profile.join("license-acceptance.json");
    let digest = format!("{:x}", Sha256::digest(terms.replace("\r\n", "\n")));
    if let Ok(data) = std::fs::read(&receipt) {
        if let Ok(record) = serde_json::from_slice::<serde_json::Value>(&data) {
            if record["sha256"] == digest && record["accepted_at"].as_i64().is_some() {
                return Ok(true);
            }
        }
    }
    if !ask() {
        return Ok(false);
    }
    let mut staged = tempfile::NamedTempFile::new_in(profile)?;
    serde_json::to_writer(
        &mut staged,
        &serde_json::json!({
            "sha256": digest,
            "accepted_at": chrono::Utc::now().timestamp(),
            "app_version": env!("CARGO_PKG_VERSION"),
        }),
    )?;
    staged.as_file().sync_all()?;
    staged.persist(receipt).map_err(|e| e.error)?;
    Ok(true)
}

pub(super) fn allow_startup() -> bool {
    use rfd::{MessageButtons, MessageDialog, MessageDialogResult};
    let result = accept(&crate::utils::paths::app_data_dir(), TERMS, || {
        MessageDialog::new()
            .set_title("Kokoro Engine · License / 使用许可")
            .set_description(TERMS)
            .set_buttons(MessageButtons::OkCancel)
            .show()
            == MessageDialogResult::Ok
    });
    result.unwrap_or_else(|error| {
        tracing::error!("Could not save license acceptance: {error}");
        MessageDialog::new()
            .set_title("Kokoro Engine")
            .set_description("无法保存许可接受记录，请检查数据目录权限。\nCould not save acceptance. Check profile permissions.")
            .show();
        false
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decline_preserves_data_and_changed_terms_require_consent() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let db = root.join("kokoro.db");
        std::fs::write(&db, "existing").unwrap();
        assert!(!accept(root, TERMS, || false).unwrap());
        assert_eq!(std::fs::read_dir(root).unwrap().count(), 1);
        assert!(accept(root, TERMS, || true).unwrap());
        assert!(accept(root, TERMS, || panic!("already accepted")).unwrap());
        assert!(!accept(root, "updated", || false).unwrap());
        assert!(accept(root, "updated", || true).unwrap());
        std::fs::write(root.join("license-acceptance.json"), "{").unwrap();
        assert!(!accept(root, "updated", || false).unwrap());
        assert_eq!(std::fs::read_to_string(db).unwrap(), "existing");
    }
}
