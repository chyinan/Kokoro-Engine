use super::*;
use serde_json::{json, Value};

fn document(legacy: bool) -> Value {
    let mut doc = json!({
        "asset": { "version": "2.0" },
        "buffers": [{ "byteLength": 4 }],
        "bufferViews": [{ "buffer": 0, "byteLength": 4 }],
        "nodes": (0..15).map(|_| json!({})).collect::<Vec<_>>(),
        "meshes": [{}],
        "scenes": [{}],
    });
    let names = [
        "hips",
        "spine",
        "head",
        "leftUpperLeg",
        "leftLowerLeg",
        "leftFoot",
        "rightUpperLeg",
        "rightLowerLeg",
        "rightFoot",
        "leftUpperArm",
        "leftLowerArm",
        "leftHand",
        "rightUpperArm",
        "rightLowerArm",
        "rightHand",
    ];
    if legacy {
        let bones = names
            .iter()
            .enumerate()
            .map(|(i, name)| json!({"bone":name, "node":i}))
            .collect::<Vec<_>>();
        doc["extensions"] = json!({"VRM": {
            "specVersion": "0.0", "meta": {"title":"旧版模型"},
            "humanoid": {"humanBones": bones}
        }});
    } else {
        let bones = names
            .iter()
            .enumerate()
            .map(|(i, name)| (name.to_string(), json!({"node":i})))
            .collect::<serde_json::Map<_, _>>();
        doc["extensionsUsed"] = json!(["VRMC_vrm"]);
        doc["extensions"] = json!({"VRMC_vrm": {
            "specVersion": "1.0", "meta": {"name":"  ひより  ", "licenseUrl": "https://vrm.dev/licenses/1.0/"},
            "humanoid": {"humanBones": bones}
        }});
    }
    doc
}

fn glb(doc: Value) -> Vec<u8> {
    let mut json = serde_json::to_vec(&doc).unwrap();
    json.resize(json.len().next_multiple_of(4), b' ');
    let mut bytes = b"glTF".to_vec();
    bytes.extend_from_slice(&2u32.to_le_bytes());
    bytes.extend_from_slice(&(32 + json.len() as u32).to_le_bytes());
    bytes.extend_from_slice(&(json.len() as u32).to_le_bytes());
    bytes.extend_from_slice(b"JSON");
    bytes.extend_from_slice(&json);
    bytes.extend_from_slice(&4u32.to_le_bytes());
    bytes.extend_from_slice(b"BIN\0abcd");
    bytes
}

#[test]
fn default_avatar_is_self_contained_read_only_and_uses_its_content_id() {
    let tmp = tempfile::tempdir().unwrap();
    let app = tmp.path().join("empty");
    let builtin = default_model_info();
    assert!(builtin.built_in);
    assert_eq!(builtin.name, "Tsumugi");
    assert_eq!(model_id(DEFAULT_MODEL), DEFAULT_MODEL_ID);
    let (name, version) = format::inspect(DEFAULT_MODEL).unwrap();
    assert_eq!(name.as_deref(), Some("AvatarSample_A · Kokoro"));
    assert_eq!(version, builtin.version);
    assert_eq!(list_models(&app).unwrap(), std::slice::from_ref(&builtin));
    assert!(matches!(
        read_model(&app, DEFAULT_MODEL_ID),
        Ok(Cow::Borrowed(_))
    ));
    let copy = tmp.path().join("renamed.vrm");
    fs::write(&copy, DEFAULT_MODEL).unwrap();
    assert_eq!(import_model(&app, &copy).unwrap(), builtin);
    assert!(!app.exists());
    assert_eq!(
        delete_model(&app, DEFAULT_MODEL_ID),
        Err(invalid("vrm_model_built_in"))
    );
    assert!(copy.exists());
}

#[test]
fn existing_profile_with_a_matching_copy_has_one_read_only_entry() {
    let tmp = tempfile::tempdir().unwrap();
    let old_copy = tmp.path().join("vrm_models").join(DEFAULT_MODEL_ID);
    fs::create_dir_all(&old_copy).unwrap();
    let old_info = json!({"name":"Old name", "id":DEFAULT_MODEL_ID, "version":"0.0"});
    fs::write(old_copy.join(INFO_FILE), old_info.to_string()).unwrap();
    fs::write(old_copy.join(MODEL_FILE), b"previous file").unwrap();
    assert_eq!(list_models(tmp.path()).unwrap(), [default_model_info()]);
    assert_eq!(
        read_model(tmp.path(), DEFAULT_MODEL_ID).unwrap().as_ref(),
        DEFAULT_MODEL
    );
    assert!(delete_model(tmp.path(), DEFAULT_MODEL_ID).is_err());
    assert_eq!(
        fs::read(old_copy.join(MODEL_FILE)).unwrap(),
        b"previous file"
    );
    let preserved: Value =
        serde_json::from_slice(&fs::read(old_copy.join(INFO_FILE)).unwrap()).unwrap();
    assert_eq!(preserved, old_info);
}

#[test]
fn library_metadata_cannot_turn_a_user_model_into_the_default() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("model.vrm");
    fs::write(&source, glb(document(false))).unwrap();
    let user = import_model(tmp.path(), &source).unwrap();
    let directory = model_directory(tmp.path(), &user.id).unwrap();
    let mut metadata = json!(user);
    assert!(metadata.get("built_in").is_none());
    metadata["built_in"] = json!(true);
    fs::write(directory.join(INFO_FILE), metadata.to_string()).unwrap();
    assert_eq!(
        list_models(tmp.path()).unwrap(),
        [default_model_info(), user]
    );
}

#[test]
fn both_vrm_generations_survive_import_reload_and_removal() {
    let tmp = tempfile::tempdir().unwrap();
    let app = tmp.path().join("app");
    assert_eq!(list_models(&app).unwrap(), [default_model_info()]);
    for (legacy, name, version) in [(false, "ひより", "1.0"), (true, "旧版模型", "0.0")] {
        let source = tmp.path().join("模型.VRM");
        let bytes = glb(document(legacy));
        fs::write(&source, &bytes).unwrap();
        let info = import_model(&app, &source).unwrap();
        assert_eq!(info.name, name);
        assert_eq!(info.version, version);
        assert_eq!(info.id, model_id(&bytes));
        let other = tmp.path().join("renamed.vrm");
        fs::copy(&source, &other).unwrap();
        assert_eq!(import_model(&app, &other).unwrap(), info);
        assert_eq!(
            list_models(&app).unwrap(),
            [default_model_info(), info.clone()]
        );
        assert_eq!(read_model(&app, &info.id).unwrap(), bytes);
        delete_model(&app, &info.id).unwrap();
        assert_eq!(list_models(&app).unwrap(), [default_model_info()]);
        assert!(read_model(&app, &info.id).is_err());
        assert!(source.exists() && other.exists());
    }
}

#[test]
fn duplicate_import_repairs_a_missing_payload_and_preserves_the_first_filename() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("春の空.vrm");
    let mut doc = document(false);
    doc["extensions"]["VRMC_vrm"]["meta"]["name"] = json!("  ");
    let bytes = glb(doc);
    fs::write(&source, &bytes).unwrap();
    let info = import_model(tmp.path(), &source).unwrap();
    assert_eq!(info.name, "春の空");
    let directory = model_directory(tmp.path(), &info.id).unwrap();
    fs::remove_file(directory.join(MODEL_FILE)).unwrap();
    assert_eq!(list_models(tmp.path()).unwrap(), [default_model_info()]);
    let renamed = tmp.path().join("other.vrm");
    fs::rename(source, &renamed).unwrap();
    assert_eq!(import_model(tmp.path(), &renamed).unwrap(), info);
    assert_eq!(read_model(tmp.path(), &info.id).unwrap(), bytes);
    assert_eq!(
        list_models(tmp.path()).unwrap(),
        [default_model_info(), info]
    );
}

#[test]
fn rejects_malformed_and_external_models_before_publication() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("model.vrm");
    let mut invalid = vec![vec![], b"glTF".to_vec(), glb(json!({}))];
    for (offset, value) in [(4, 1u32), (8, 0), (12, u32::MAX), (16, 0)] {
        let mut bytes = glb(document(true));
        bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
        invalid.push(bytes);
    }
    for (pointer, value) in [
        ("/extensions", json!({})),
        ("/extensions/VRMC_vrm/specVersion", json!("2.0")),
        (
            "/extensions/VRMC_vrm/humanoid/humanBones/head/node",
            json!(500),
        ),
        ("/buffers/0/byteLength", json!(1000)),
        ("/bufferViews/0/byteLength", json!(1000)),
    ] {
        let mut doc = document(false);
        *doc.pointer_mut(pointer).unwrap() = value;
        invalid.push(glb(doc));
    }
    for uri in [
        "https://example.invalid/m.png",
        "textures/a.png",
        "file:///a.png",
        "data:image/svg+xml,<svg/>",
    ] {
        let mut doc = document(false);
        doc["images"] = json!([{ "uri": uri }]);
        invalid.push(glb(doc));
    }
    let mut doc = document(true);
    doc["buffers"][0]["uri"] = json!("model.bin");
    invalid.push(glb(doc));
    for bytes in invalid {
        fs::write(&source, bytes).unwrap();
        assert!(import_model(tmp.path(), &source).is_err());
    }
    let oversized = File::create(&source).unwrap();
    oversized.set_len(MAX_MODEL_BYTES + 1).unwrap();
    assert!(import_model(tmp.path(), &source).is_err());
    assert_eq!(list_models(tmp.path()).unwrap(), [default_model_info()]);
}

#[test]
fn invalid_ids_and_changed_payloads_do_not_escape_or_replace_the_library() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("model.vrm");
    fs::write(&source, glb(document(true))).unwrap();
    let info = import_model(tmp.path(), &source).unwrap();
    let directory = model_directory(tmp.path(), &info.id).unwrap();
    for id in ["", "..", "/tmp", "x/y", &"F".repeat(64), &"0".repeat(63)] {
        assert!(!is_valid_model_id(id));
        assert!(read_model(tmp.path(), id).is_err());
        assert!(delete_model(tmp.path(), id).is_err());
    }
    let changed = glb(document(false));
    fs::write(directory.join(MODEL_FILE), &changed).unwrap();
    assert!(read_model(tmp.path(), &info.id).is_err());
    assert!(import_model(tmp.path(), &source).is_err());
    assert_eq!(fs::read(directory.join(MODEL_FILE)).unwrap(), changed);
    fs::write(directory.join("unrelated.txt"), "keep").unwrap();
    assert!(delete_model(tmp.path(), &info.id).is_err());
    assert!(directory.join("unrelated.txt").exists());
}

#[cfg(any(unix, windows))]
#[test]
fn redirected_model_directory_is_ignored_and_never_deleted() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("model.vrm");
    fs::write(&source, glb(document(false))).unwrap();
    let info = import_model(tmp.path(), &source).unwrap();
    let directory = model_directory(tmp.path(), &info.id).unwrap();
    let outside = tmp.path().join("outside");
    fs::rename(&directory, &outside).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &directory).unwrap();
    #[cfg(windows)]
    {
        // Use the ordinary DOS path for mklink, not the canonical UNC form.
        let junction = tmp.path().join("vrm_models").join(&info.id);
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(junction)
            .arg(&outside)
            .status()
            .unwrap();
        assert!(status.success());
    }
    assert_eq!(list_models(tmp.path()).unwrap(), [default_model_info()]);
    assert!(import_model(tmp.path(), &source).is_err());
    assert!(read_model(tmp.path(), &info.id).is_err());
    assert!(delete_model(tmp.path(), &info.id).is_err());
    assert!(outside.join(MODEL_FILE).exists());
    #[cfg(windows)]
    fs::remove_dir(directory).unwrap();
}

#[test]
fn versioned_character_zip_resolves_the_selected_model_and_rejects_invalid_replacement() {
    use crate::characters::catalog::CharacterCatalog;
    use crate::registry::client::verify_character_archive;
    use std::io::Cursor;
    use zip::write::SimpleFileOptions;

    fn archive(version: &str, id: Option<&str>, model: Option<&[u8]>) -> Vec<u8> {
        let mut manifest = json!({"schema_version":1,"id":"fixture","name":"Fixture","version":version,
            "engine_version":">=0.5.1","author":"Fixture","license":"CC0-1.0","description":"Synthetic fixture",
            "persona":"Test.","greeting":"Hello"});
        if let Some(id) = id { manifest["runtime"] = json!({"vrm_model": id}); }
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = SimpleFileOptions::default();
        zip.start_file("character.json", options).unwrap();
        zip.write_all(&serde_json::to_vec(&manifest).unwrap()).unwrap();
        zip.start_file("LICENSE", options).unwrap();
        zip.write_all(b"CC0-1.0 for generated fixture and card").unwrap();
        if let Some(bytes) = model {
            zip.start_file("model.vrm", options).unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    let app = tempfile::tempdir().unwrap();
    let version = semver::Version::new(0,5,1);
    let catalog = CharacterCatalog::for_profile(app.path(), version.clone());
    let install = |bytes: Vec<u8>| {
        let verified = verify_character_archive(&bytes, None, &version).unwrap();
        catalog.install_zip(Cursor::new(verified.bytes))
    };
    let _legacy = install(archive("1.0.0", None, None)).unwrap();
    assert!(!app.path().join("vrm_models").exists());
    let first = glb(document(false));
    let id = model_id(&first);
    let entry = install(archive("1.1.0", Some(&id), Some(&first))).unwrap();
    assert_eq!(read_model(app.path(), &id).unwrap().as_ref(), first);
    let next = glb(document(true));
    let new_id = model_id(&next);
    assert!(install(archive("1.1.0", Some(&id), Some(&next))).is_err());
    assert!(install(archive("1.1.0", Some(&model_id(b"bad")), Some(b"bad"))).is_err());
    assert_eq!(fs::read(entry.package_dir.join("model.vrm")).unwrap(), first);
    let _updated = install(archive("1.2.0", Some(&new_id), Some(&next))).unwrap();
    assert_eq!(read_model(app.path(), &new_id).unwrap().as_ref(), next);
    catalog.remove_package("fixture", "1.1.0").unwrap();
    assert_eq!(read_model(app.path(), &id).unwrap().as_ref(), first);
    let _linked = install(archive("2.0.0", Some(&id), None)).unwrap();
    assert_eq!(read_model(app.path(), &id).unwrap().as_ref(), first);
}
