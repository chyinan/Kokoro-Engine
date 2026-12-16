import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const hiyori = "live2d/hiyori";
const modelName = "hiyori_pro_t11.model3.json";
const repository = fileURLToPath(new URL("../", import.meta.url));

// Cargo's build directory layout varies by toolchain. Only the executable
// comes from release/. Read fresh resources from their declared source paths.
function steamFiles(release, root) {
  const model = path.join(root, "public", hiyori, modelName);
  const refs = JSON.parse(readFileSync(model, "utf8")).FileReferences;
  const modelFiles = [
    modelName, "NOTICE.md", refs.Moc, refs.Physics, refs.Pose, refs.DisplayInfo,
    ...refs.Textures, ...Object.values(refs.Motions).flat().map(motion => motion.File),
  ];
  return [
    [release, "tauri-appkokoro-engine.exe"],
    [path.join(root, "src-tauri"), "onnxruntime.dll"],
    [root, "LICENSE"],
    [path.join(root, "src-tauri/resources"), "EULA.txt"],
    ...["NOTICE.md", "runtime-licenses.txt"].map(file => [
      path.join(root, "src-tauri/resources"), path.join("licenses/avatars", file),
    ]),
    [path.join(root, "src-tauri/resources"), "vrm/NOTICE.md", "licenses/vrm/NOTICE.md"],
    // build.rs verifies these two files in the project cache, even with a
    // separate CARGO_TARGET_DIR. Ignore any leftovers beside the executable.
    ...["model_quantized.onnx", "tokenizer.json"].map(file => [
      path.join(root, "src-tauri/target/moderation/semantic"), file, path.join("moderation", file),
    ]),
    ...["LICENSE", "NOTICE"].map(file => [
      path.join(root, "src-tauri/resources"), path.join("licenses/content-safety-guard-small", file),
    ]),
    ...["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES/open_nsfw-BSD-2-Clause.txt",
      "THIRD_PARTY_LICENSES/opennsfw-standalone-MIT.txt",
    ].map(file => [path.join(root, "src-tauri/resources"), path.join("licenses/open-nsfw", file)]),
    ...["kokoro", "pico", "seren"].flatMap(id =>
      ["character.json", "cues.json", "LICENSE.md"].map(file => [root, path.join("characters", id, file)]),
    ),
    ...modelFiles.map(file => {
      if (path.isAbsolute(file) || file.split(/[\\/]/).includes("..")) {
        throw new Error("Invalid Hiyori resource: " + file);
      }
      return [path.join(root, "public"), path.join(hiyori, file)];
    }),
  ];
}

export function packageSteamWindows(targetDirectory, buildTarget = "", root = repository) {
  if (buildTarget && !/^[\w-]+$/.test(buildTarget)) {
    throw new Error("Expected a Cargo target triple: " + buildTarget);
  }
  const target = realpathSync(targetDirectory);
  const release = path.join(target, buildTarget, "release");
  const destination = path.join(target, "steam-windows");
  if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("Expected a local Steam output directory: " + destination);
  }
  const staging = mkdtempSync(path.join(target, ".steam-windows-"));
  try {
    for (const [directory, file, destinationFile = file] of steamFiles(release, root)) {
      const source = path.join(directory, file);
      const info = statSync(source);
      if (path.relative(source, realpathSync(source)) || !info.isFile() || !info.size) {
        throw new Error("Invalid Steam runtime file: " + source);
      }
      const output = path.join(staging, destinationFile);
      mkdirSync(path.dirname(output), { recursive: true });
      copyFileSync(source, output);
    }
    const previous = staging + "-previous";
    if (existsSync(destination)) renameSync(destination, previous);
    try {
      renameSync(staging, destination);
    } catch (error) {
      if (existsSync(previous)) renameSync(previous, destination);
      throw error;
    }
    rmSync(previous, { recursive: true, force: true });
    return destination;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.platform !== "win32") throw new Error("Run the Windows Steam build on Windows");
  const tauri = fileURLToPath(new URL("../src-tauri/", import.meta.url));
  const target = path.resolve(tauri, process.env.CARGO_TARGET_DIR || process.env.CARGO_BUILD_TARGET_DIR || "target");
  console.log("Steam Windows files ready at", packageSteamWindows(target, process.env.CARGO_BUILD_TARGET));
}
