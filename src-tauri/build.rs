// pattern: Imperative Shell

use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, Read, Seek, Write};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

#[path = "src/moderation/semantic_assets.rs"]
mod semantic_assets;

/// ONNX Runtime version compatible with ort-sys 2.0.0-rc.11 (requires >= 1.23.x).
/// fastembed 5.13.0 pulls ort 2.0.0-rc.11 which rejects anything below 1.23.x.
/// When updating, refresh the bundled Linux upstream notices from its matching release.
const ORT_VERSION: &str = "1.23.0";
// Microsoft.ML.OnnxRuntime 1.23.0 on NuGet; update these when changing ORT_VERSION.
const ORT_NUGET_BYTES: u64 = 122_633_649;
const ORT_NUGET_SHA256: &str = "cadbf21358de4b6002eddce08329465071271d52bb1483779f6f09670af281fc";

fn main() {
    configure_avatars();
    println!("cargo:rerun-if-env-changed=ORT_DYLIB_PATH");
    println!("cargo:rerun-if-env-changed=ORT_LIB_LOCATION");
    println!("cargo:rerun-if-env-changed=ORT_SKIP_DOWNLOAD");
    println!("cargo:rerun-if-changed=migrations");
    let avatar = "resources/vrm/AvatarSample_A_Kokoro.vrm";
    println!("cargo:rerun-if-changed={avatar}");
    let model = fs::read(avatar).expect("read built-in Kokoro VRM");
    println!(
        "cargo:rustc-env=KOKORO_DEFAULT_VRM_ID={:x}",
        Sha256::digest(&model)
    );
    write_native_messages();

    // --- Auto-download ONNX Runtime shared library for `ort` (load-dynamic) ---
    let project_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    if std::env::var_os("CARGO_FEATURE_STEAM").is_some() {
        prepare_image_moderation(&project_dir).expect(
            "Steam image classifier unavailable. Set KOKORO_MODERATION_MODEL to a verified open-nsfw.onnx for offline builds",
        );
        prepare_text_moderation(&project_dir).expect(
            "Steam text classifier unavailable. For offline builds set KOKORO_TEXT_MODERATION_DIR to the verified model directory",
        );
    }
    let target_dir = project_dir.join("target").join("ort-dist");

    let (lib_name, archive_url) = ort_platform_info();

    // Final destination: next to Cargo.toml so `tauri dev` can find it,
    // and also copied next to the compiled binary for production builds.
    let dest = project_dir.join(lib_name);
    if dest.exists() && !is_usable_dylib(&dest) {
        let _ = fs::remove_file(&dest);
    }

    if !is_usable_dylib(&dest) {
        if let Some(existing) = find_env_ort(lib_name) {
            println!(
                "cargo:warning=Using ONNX Runtime from {}",
                existing.display()
            );
            fs::copy(&existing, &dest)
                .expect("failed to copy configured ONNX Runtime library next to Cargo.toml");
        } else if env_flag("ORT_SKIP_DOWNLOAD") {
            panic!(
                "ORT_SKIP_DOWNLOAD is set, but no usable ONNX Runtime library was found. \
                 Set ORT_DYLIB_PATH or ORT_LIB_LOCATION."
            );
        } else {
            println!(
                "cargo:warning=Downloading ONNX Runtime v{} from GitHub...",
                ORT_VERSION
            );
            fs::create_dir_all(&target_dir).expect("failed to create ort-dist cache dir");

            let archive_path = target_dir.join(archive_filename());
            let download_result = if archive_path.exists() {
                Ok(())
            } else {
                download(&archive_url, &archive_path)
            };

            match download_result {
                Ok(()) => {
                    let extracted = extract_lib(&archive_path, &target_dir, lib_name);
                    fs::copy(&extracted, &dest)
                        .expect("failed to copy ONNX Runtime lib to project root");
                }
                Err(ureq::Error::StatusCode(404)) => {
                    println!("cargo:warning=ONNX Runtime GitHub asset returned 404; trying Microsoft NuGet");
                    install_ort_from_nuget(&target_dir, &dest, lib_name)
                        .expect("failed to install ONNX Runtime from Microsoft NuGet");
                }
                Err(error) => panic!("failed to download ONNX Runtime from {archive_url}: {error}"),
            }
            println!(
                "cargo:warning=ONNX Runtime v{} installed to {}",
                ORT_VERSION,
                dest.display()
            );
        }
    }

    println!("cargo:warning=ONNX Runtime available at {}", dest.display());

    // Platform installers bundle only configured resources; prepare the
    // runtime library before Tauri codegen resolves bundle resources.
    tauri_build::build();
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        // Tauri embeds the application manifest in the desktop binary. The
        // export example also links Common Controls and needs its own manifest.
        println!("cargo:rustc-link-arg-examples=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg-examples=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'");
    }
    copy_to_binary_dir(&dest, lib_name);
}

fn configure_avatars() {
    let steam = std::env::var_os("CARGO_FEATURE_STEAM").is_some();
    let disabled = |name: &str| {
        println!("cargo:rerun-if-env-changed={name}");
        steam && std::env::var(name).as_deref() == Ok("1")
    };
    println!("cargo:rustc-check-cfg=cfg(omit_default_vrm)");
    if disabled("KOKORO_STEAM_NO_DEFAULT_VRM") {
        println!("cargo:rustc-cfg=omit_default_vrm");
    }
    let live2d = !disabled("KOKORO_STEAM_NO_LIVE2D");
    let hiyori = !disabled("KOKORO_STEAM_NO_HIYORI") && live2d;
    let code = if steam && hiyori {
        let mut code = String::from("match path {\n");
        let root = Path::new("../public/live2d/hiyori");
        let manifest = "hiyori_pro_t11.model3.json";
        let model: serde_json::Value =
            serde_json::from_slice(&fs::read(root.join(manifest)).unwrap()).unwrap();
        let mut files = std::collections::BTreeSet::from([manifest]);
        let mut pending = vec![&model["FileReferences"]];
        while let Some(value) = pending.pop() {
            match value {
                serde_json::Value::Object(fields) => pending.extend(fields.values()),
                serde_json::Value::Array(items) => pending.extend(items),
                serde_json::Value::String(file)
                    if file.ends_with(".json")
                        || file.ends_with(".moc3")
                        || file.ends_with(".png") =>
                {
                    files.insert(file.as_str());
                }
                _ => {}
            }
        }
        for file in files {
            assert!(file
                .split('/')
                .all(|part| !part.is_empty() && part != ".." && !part.contains(['\\', ':'])));
            let source = root.join(file).canonicalize().unwrap();
            assert!(source.starts_with(root.canonicalize().unwrap()));
            println!("cargo:rerun-if-changed={}", source.display());
            let key = format!("__builtin__/hiyori/{file}");
            code.push_str(&format!(
                "{key:?} => Some(include_bytes!({source:?}).as_slice()),\n"
            ));
        }
        code.push_str("_ => None }");
        code
    } else {
        String::from("{ let _ = path; None }")
    };
    fs::write(
        PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("hiyori.rs"),
        code,
    )
    .unwrap();
}

// Only embed messages consumed by Rust. UI catalogs also contain settings
// and prompt examples which belong to the frontend's distribution policy.
fn write_native_messages() {
    let out_dir = PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    for locale in ["en", "zh", "zh-TW", "ja", "ko", "ru"] {
        let path = format!("../src/ui/locales/{locale}.json");
        println!("cargo:rerun-if-changed={path}");
        let catalog: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).expect("read locale")).expect("parse locale");
        let required = |key: &str| {
            catalog
                .pointer(key)
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| panic!("missing {key} in {path}"))
        };
        let native = serde_json::json!({
            "chat": { "tool_only_completion": required("/chat/tool_only_completion") },
            "startup": {
                "profile_in_use": required("/startup/profile_in_use"),
                "profile_unavailable": required("/startup/profile_unavailable")
            }
        });
        fs::write(
            out_dir.join(format!("native-{locale}.json")),
            native.to_string(),
        )
        .expect("write native messages");
    }
}

fn is_usable_dylib(path: &Path) -> bool {
    path.is_file()
        && path
            .metadata()
            .map(|metadata| metadata.len() > 0)
            .unwrap_or(false)
}

fn find_env_ort(lib_name: &str) -> Option<PathBuf> {
    std::env::var_os("ORT_DYLIB_PATH")
        .map(PathBuf::from)
        .filter(|path| is_usable_dylib(path))
        .or_else(|| {
            std::env::var_os("ORT_LIB_LOCATION")
                .map(PathBuf::from)
                .map(|dir| dir.join(lib_name))
                .filter(|path| is_usable_dylib(path))
        })
}

fn env_flag(name: &str) -> bool {
    std::env::var(name)
        .map(|value| matches!(value.as_str(), "1" | "true" | "TRUE" | "yes" | "YES"))
        .unwrap_or(false)
}

/// Returns (library_filename, download_url) for the current build target.
fn ort_platform_info() -> (&'static str, String) {
    let base = format!(
        "https://github.com/microsoft/onnxruntime/releases/download/v{}",
        ORT_VERSION
    );

    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap();
    let target_arch = std::env::var("CARGO_CFG_TARGET_ARCH").unwrap();

    match (target_os.as_str(), target_arch.as_str()) {
        ("windows", "x86_64") => (
            "onnxruntime.dll",
            format!("{}/onnxruntime-win-x64-{}.zip", base, ORT_VERSION),
        ),
        ("windows", "aarch64") => (
            "onnxruntime.dll",
            format!("{}/onnxruntime-win-arm64-{}.zip", base, ORT_VERSION),
        ),
        ("macos", "aarch64") => (
            "libonnxruntime.dylib",
            format!("{}/onnxruntime-osx-arm64-{}.tgz", base, ORT_VERSION),
        ),
        ("macos", "x86_64") => (
            "libonnxruntime.dylib",
            format!("{}/onnxruntime-osx-x86_64-{}.tgz", base, ORT_VERSION),
        ),
        ("linux", "x86_64") => (
            "libonnxruntime.so",
            format!("{}/onnxruntime-linux-x64-{}.tgz", base, ORT_VERSION),
        ),
        ("linux", "aarch64") => (
            "libonnxruntime.so",
            format!("{}/onnxruntime-linux-aarch64-{}.tgz", base, ORT_VERSION),
        ),
        _ => panic!(
            "Unsupported platform: {}-{}. Please manually place the ONNX Runtime library.",
            target_os, target_arch
        ),
    }
}

fn archive_filename() -> String {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap();
    let target_arch = std::env::var("CARGO_CFG_TARGET_ARCH").unwrap();
    let arch_label = match (target_os.as_str(), target_arch.as_str()) {
        ("windows", "x86_64") => "win-x64",
        ("windows", "aarch64") => "win-arm64",
        ("macos", "aarch64") => "osx-arm64",
        ("macos", "x86_64") => "osx-x86_64",
        ("linux", "x86_64") => "linux-x64",
        ("linux", "aarch64") => "linux-aarch64",
        _ => "unknown",
    };
    let ext = if target_os == "windows" { "zip" } else { "tgz" };
    format!("onnxruntime-{}-{}.{}", arch_label, ORT_VERSION, ext)
}

// The Steam binary contains the classifier. No end-user download or network
// moderation service is involved; community builds never acquire these weights.
fn prepare_image_moderation(project: &Path) -> io::Result<()> {
    const SIZE: u64 = 23_590_724;
    const SHA256: &str = "864bb37bf8863564b87eb330ab8c785a79a773f4e7c43cb96db52ed8611305fa";
    const URL: &str = "https://raw.githubusercontent.com/gawryco/opennsfw-onnx/1cbe63c555cb147fb04668e2568517c9bd2379e2/src/opennsfw_onnx/open-nsfw.onnx";
    println!("cargo:rerun-if-env-changed=KOKORO_MODERATION_MODEL");
    let local = std::env::var_os("KOKORO_MODERATION_MODEL").map(PathBuf::from);
    let cache = project
        .join("target/moderation")
        .join(format!("{SHA256}.onnx"));
    let path = local.as_deref().unwrap_or(&cache);
    let mut bytes = Vec::new();
    let download = local.is_none() && !path.try_exists()?;
    if download {
        let response = ureq::get(URL).call().map_err(io::Error::other)?;
        response
            .into_body()
            .into_reader()
            .take(SIZE + 1)
            .read_to_end(&mut bytes)?;
    } else {
        fs::File::open(path)?
            .take(SIZE + 1)
            .read_to_end(&mut bytes)?;
    }
    if bytes.len() as u64 != SIZE || format!("{:x}", Sha256::digest(&bytes)) != SHA256 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "image model SHA-256 mismatch",
        ));
    }
    if download {
        let parent = cache.parent().unwrap();
        fs::create_dir_all(parent)?;
        let mut staged = NamedTempFile::new_in(parent)?;
        staged.write_all(&bytes)?;
        staged.persist(&cache).map_err(|error| error.error)?;
    }
    println!("cargo:rerun-if-changed={}", path.display());
    let out = PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    fs::write(out.join("open-nsfw.onnx"), bytes)
}

fn prepare_text_moderation(project: &Path) -> io::Result<()> {
    const BASE: &str = "https://huggingface.co/Horizon-Labs/content-safety-guard-small/resolve/1d4b2132d47a9f8f05b59310ef825403a44f5a43";
    println!("cargo:rerun-if-env-changed=KOKORO_TEXT_MODERATION_DIR");
    let local = std::env::var_os("KOKORO_TEXT_MODERATION_DIR").map(PathBuf::from);
    let cache = project.join("target/moderation/semantic");
    fs::create_dir_all(&cache)?;
    for (asset, prefix) in [
        (semantic_assets::MODEL, "onnx/"),
        (semantic_assets::TOKENIZER, ""),
    ] {
        let destination = cache.join(asset.name);
        let source = local.as_ref().unwrap_or(&cache).join(asset.name);
        println!("cargo:rerun-if-changed={}", destination.display());
        let bytes = if local.is_some() || source.try_exists()? {
            let bytes = asset.read_verified(fs::File::open(&source)?)?;
            if source == destination {
                continue;
            }
            println!("cargo:rerun-if-changed={}", source.display());
            bytes
        } else {
            let url = format!("{BASE}/{prefix}{}", asset.name);
            let response = ureq::get(&url).call().map_err(io::Error::other)?;
            asset.read_verified(response.into_body().into_reader())?
        };
        let mut staged = NamedTempFile::new_in(&cache)?;
        staged.write_all(&bytes)?;
        staged.persist(&destination).map_err(|e| e.error)?;
    }
    Ok(())
}

fn download(url: &str, dest: &Path) -> Result<(), ureq::Error> {
    println!("cargo:warning=GET {}", url);
    let resp = ureq::get(url).call()?;
    let mut reader = resp.into_body().into_reader();
    let mut file = fs::File::create(dest).expect("failed to create archive file");
    io::copy(&mut reader, &mut file).expect("failed to write archive");
    Ok(())
}

fn install_ort_from_nuget(cache_dir: &Path, dest: &Path, lib_name: &str) -> io::Result<()> {
    let platform = match std::env::var("CARGO_CFG_TARGET_OS").as_deref() {
        Ok("windows") => "win",
        Ok("linux") => "linux",
        Ok("macos") => "osx",
        _ => return Err(io::Error::other("unsupported ONNX Runtime target OS")),
    };
    let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64",
        Ok("x86_64") => "x64",
        _ => {
            return Err(io::Error::other(
                "unsupported ONNX Runtime target architecture",
            ))
        }
    };
    let url = format!(
        "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/{ORT_VERSION}/microsoft.ml.onnxruntime.{ORT_VERSION}.nupkg"
    );
    println!("cargo:warning=GET {url}");
    let response = ureq::get(&url).call().map_err(io::Error::other)?;
    let entry_name = format!("runtimes/{platform}-{arch}/native/{lib_name}");
    install_verified_nuget_library(
        response.into_body().into_reader(),
        cache_dir,
        dest,
        &entry_name,
    )
}

fn install_verified_nuget_library(
    reader: impl Read,
    cache_dir: &Path,
    dest: &Path,
    entry_name: &str,
) -> io::Result<()> {
    let mut reader = reader.take(ORT_NUGET_BYTES + 1);
    let mut package = NamedTempFile::new_in(cache_dir)?;
    let bytes = io::copy(&mut reader, &mut package)?;
    if bytes != ORT_NUGET_BYTES {
        return Err(io::Error::other(format!(
            "expected {ORT_NUGET_BYTES} bytes for the ONNX Runtime NuGet package, read {bytes}"
        )));
    }

    package.rewind()?;
    let mut hash = Sha256::new();
    io::copy(&mut package, &mut hash)?;
    if format!("{:x}", hash.finalize()) != ORT_NUGET_SHA256 {
        return Err(io::Error::other(
            "ONNX Runtime NuGet package SHA-256 mismatch",
        ));
    }

    let mut zip = zip::ZipArchive::new(package.reopen()?).map_err(io::Error::other)?;
    let mut entry = zip.by_name(entry_name).map_err(io::Error::other)?;
    let library_dir = dest.parent().expect("missing library directory");
    #[cfg(unix)]
    let mut library = {
        use std::os::unix::fs::PermissionsExt;

        tempfile::Builder::new()
            .permissions(fs::Permissions::from_mode(0o644))
            .tempfile_in(library_dir)?
    };
    #[cfg(not(unix))]
    let mut library = NamedTempFile::new_in(library_dir)?;
    io::copy(&mut entry, &mut library)?;
    library.persist(dest).map_err(|error| error.error)?;
    Ok(())
}

fn extract_lib(archive: &Path, cache_dir: &Path, lib_name: &str) -> PathBuf {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap();
    if target_os == "windows" {
        extract_from_zip(archive, cache_dir, lib_name)
    } else {
        extract_from_tgz(archive, cache_dir, lib_name)
    }
}

fn extract_from_zip(archive: &Path, cache_dir: &Path, lib_name: &str) -> PathBuf {
    let file = fs::File::open(archive).expect("failed to open zip");
    let mut zip = zip::ZipArchive::new(file).expect("failed to read zip archive");

    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).unwrap();
        let name = entry.name().to_string();
        // The lib is at e.g. onnxruntime-win-x64-1.21.1/lib/onnxruntime.dll
        if name.ends_with(&format!("/lib/{}", lib_name)) {
            let out_path = cache_dir.join(lib_name);
            let mut out = fs::File::create(&out_path).expect("failed to create extracted file");
            io::copy(&mut entry, &mut out).expect("failed to extract file");
            return out_path;
        }
    }
    panic!(
        "Could not find {} in zip archive {}",
        lib_name,
        archive.display()
    );
}

fn extract_from_tgz(archive: &Path, cache_dir: &Path, lib_name: &str) -> PathBuf {
    let file = fs::File::open(archive).expect("failed to open tgz");
    let gz = flate2::read::GzDecoder::new(file);
    let mut tar = tar::Archive::new(gz);

    let suffix = format!("/lib/{}", lib_name);
    for entry in tar.entries().expect("failed to read tar entries") {
        let mut entry = entry.expect("failed to read tar entry");
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let path = entry
            .path()
            .expect("failed to read entry path")
            .to_path_buf();
        if path.to_string_lossy().ends_with(&suffix)
            || path
                .to_string_lossy()
                .contains(&format!("/lib/{}", lib_name.split('.').next().unwrap()))
        {
            let out_path = cache_dir.join(lib_name);
            let mut out = fs::File::create(&out_path).expect("failed to create extracted file");
            io::copy(&mut entry, &mut out).expect("failed to extract file");
            return out_path;
        }
    }
    panic!(
        "Could not find {} in tgz archive {}",
        lib_name,
        archive.display()
    );
}

/// Copy the library next to the compiled binary so it can be found at runtime.
fn copy_to_binary_dir(lib_path: &Path, lib_name: &str) {
    if let Ok(out_dir) = std::env::var("OUT_DIR") {
        // OUT_DIR is like target/debug/build/<pkg>/out — walk up to target/<profile>/
        let out = PathBuf::from(&out_dir);
        if let Some(target_profile_dir) = out.ancestors().nth(3) {
            let bin_dest = target_profile_dir.join(lib_name);
            let _ = fs::copy(lib_path, &bin_dest);

            let deps_dest = target_profile_dir.join("deps").join(lib_name);
            if let Some(parent) = deps_dest.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::copy(lib_path, &deps_dest);

            let examples_dest = target_profile_dir.join("examples").join(lib_name);
            if let Some(parent) = examples_dest.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::copy(lib_path, &examples_dest);
        }
    }
}
