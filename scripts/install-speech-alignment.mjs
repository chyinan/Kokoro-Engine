// Install only on the user's machine. Model files stay outside the application,
// Git checkout, and .kokoro archives.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const root = process.platform === "win32" ? process.env.APPDATA
  : process.platform === "darwin" ? path.join(homedir(), "Library/Application Support")
    : process.env.XDG_DATA_HOME || path.join(homedir(), ".local/share");
if (!root || !path.isAbsolute(root)) throw new Error("Cannot resolve the user data directory");
const models = path.join(root, "com.chyin.kokoro", "models");
const destination = path.join(models, "tiny-aligner");
const source = process.argv[2];
const upstream = "https://raw.githubusercontent.com/krmanik/tiny-aligner/1f07ad6d186c70baac4fae26c605cc84660d65f7/browser/public";
const files = {
  "model.onnx": "7be7a4491c1e4678d9433be0cc47766e9288172430b594fbfa9991095c6c04d3",
  "lexicon.json": "5c31d6c21a149bfc22f7af2b970d16816c01029c091b22afeb866785c69f7409",
};
const digest = data => createHash("sha256").update(data).digest("hex");
if (existsSync(destination)) {
  for (const [file, hash] of Object.entries(files)) {
    if (digest(readFileSync(path.join(destination, file))) !== hash) {
      throw new Error("Existing installation differs. Move it aside before installing.");
    }
  }
} else {
  mkdirSync(models, { recursive: true });
  const stage = path.join(models, ".alignment-" + randomUUID());
  mkdirSync(stage);
  try {
    for (const [file, hash] of Object.entries(files)) {
      let bytes;
      if (source) bytes = readFileSync(path.join(source, file));
      else {
        const response = await fetch(upstream + "/" + file, { signal: AbortSignal.timeout(120000) });
        if (!response.ok) throw new Error("Download failed: " + response.status);
        bytes = Buffer.from(await response.arrayBuffer());
      }
      if (digest(bytes) !== hash) throw new Error("Checksum mismatch: " + file);
      writeFileSync(path.join(stage, file), bytes, { flag: "wx" });
    }
    renameSync(stage, destination);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
console.log("Tiny Aligner verified at", destination);
