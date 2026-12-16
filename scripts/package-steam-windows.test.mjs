import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { packageSteamWindows } from "./package-steam-windows.mjs";

const tauri = fileURLToPath(new URL("../src-tauri/", import.meta.url));
const resources = name => JSON.parse(readFileSync(path.join(tauri, name), "utf8")).bundle.resources;
const hiyori = "live2d/hiyori";
const semanticFiles = ["model_quantized.onnx", "tokenizer.json"];
const semanticCache = "target/moderation/semantic";
const semanticLicense = "licenses/content-safety-guard-small";

describe("Windows Steam packaging", () => {
  let target;
  let release;
  let root;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "kokoro steam target-"));
    target = path.join(root, "src-tauri", "target");
    release = path.join(target, "release");
    mkdirSync(release, { recursive: true });
    writeFileSync(path.join(release, "tauri-appkokoro-engine.exe"), "steam");
    const merged = {
      ...resources("tauri.conf.json"),
      ...resources("tauri.windows.conf.json"),
      ...resources("tauri.steam.conf.json"),
    };
    for (const [source, destination] of Object.entries(merged)) {
      if (destination === null) continue;
      const output = path.join(root, "src-tauri", source);
      if (source === "onnxruntime.dll") writeFileSync(output, "onnx");
      else if (source.startsWith("target/moderation/")) {
        mkdirSync(path.dirname(output), { recursive: true });
        writeFileSync(output, "verified " + path.basename(output));
      } else cpSync(path.join(tauri, source), output, { recursive: true });
    }
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("stages built-in roles and Hiyori only, even after a community build", () => {
    expect(readdirSync(path.join(root, "public/live2d"))).toEqual(["hiyori"]);
    expect(existsSync(path.join(root, "mods"))).toBe(false);
    mkdirSync(path.join(release, "mods/genshin-theme"), { recursive: true });
    mkdirSync(path.join(release, "live2d/haru"), { recursive: true });
    writeFileSync(path.join(root, "public", hiyori, "stale.model3.json"), "old model");
    writeFileSync(path.join(root, "characters/kokoro/private.json"), "local");
    const output = packageSteamWindows(target, "", root);
    expect(readdirSync(output).sort()).toEqual([
      "EULA.txt", "LICENSE", "characters", "licenses", "live2d", "moderation", "onnxruntime.dll", "tauri-appkokoro-engine.exe",
    ]);
    expect(readdirSync(path.join(output, "characters")).sort()).toEqual(["kokoro", "pico", "seren"]);
    expect(readFileSync(path.join(output, "licenses/open-nsfw/NOTICE"), "utf8")).toContain("Yahoo");
    expect(existsSync(path.join(output, "characters/kokoro/private.json"))).toBe(false);
    expect(readdirSync(path.join(output, "live2d"))).toEqual(["hiyori"]);
    expect(existsSync(path.join(output, hiyori, "stale.model3.json"))).toBe(false);
    expect(existsSync(path.join(output, hiyori, "NOTICE.md"))).toBe(true);
    expect(existsSync(path.join(output, hiyori, "motion/hiyori_m10.motion3.json"))).toBe(true);
    expect(existsSync(path.join(output, hiyori, "hiyori_pro_t11.2048/texture_01.png"))).toBe(true);
  });

  it("packages only verified Steam moderation resources and their original notices", () => {
    const steam = resources("tauri.steam.conf.json");
    const community = { ...resources("tauri.conf.json"), ...resources("tauri.windows.conf.json") };
    expect(JSON.stringify(community)).not.toMatch(/moderation|content-safety-guard-small/);
    const cache = path.join(root, "src-tauri", semanticCache);
    const license = path.join(root, "src-tauri/resources", semanticLicense);
    writeFileSync(path.join(cache, "unrelated.onnx"), "unrelated");
    writeFileSync(path.join(license, "draft.txt"), "unrelated");
    const alternateTarget = path.join(root, "cargo-build");
    cpSync(release, path.join(alternateTarget, "release"), { recursive: true });
    const stale = path.join(alternateTarget, "release/moderation");
    mkdirSync(stale);
    for (const file of semanticFiles) writeFileSync(path.join(stale, file), "stale");
    const output = packageSteamWindows(alternateTarget, "", root);
    expect(readdirSync(path.join(output, "moderation")).sort()).toEqual(semanticFiles);
    for (const file of semanticFiles) {
      expect(steam[semanticCache + "/" + file]).toBe("moderation/" + file);
      expect(readFileSync(path.join(output, "moderation", file), "utf8")).toBe("verified " + file);
    }
    expect(readdirSync(path.join(output, semanticLicense)).sort()).toEqual(["LICENSE", "NOTICE"]);
    for (const file of ["LICENSE", "NOTICE"]) {
      const destination = semanticLicense + "/" + file;
      expect(steam["resources/" + destination]).toBe(destination);
      expect(readFileSync(path.join(output, destination))).toEqual(readFileSync(path.join(tauri, "resources", destination)));
    }
  });

  it("preserves the avatar SDK and library notices in both distributions", () => {
    const output = packageSteamWindows(target, "", root);
    const notices = "licenses/avatars";
    for (const file of ["NOTICE.md", "runtime-licenses.txt"]) {
      const dest = notices + "/" + file;
      expect(resources("tauri.conf.json")["resources/" + dest]).toBe(dest);
      expect(readFileSync(path.join(output, dest))).toEqual(readFileSync(path.join(tauri, "resources", dest)));
    }
    const credits = readFileSync(path.join(output, notices, "NOTICE.md"), "utf8");
    expect(credits).toContain("live2d-proprietary-software-license-agreement");
    expect(credits).toContain("live2d-open-software-license-agreement");
    expect(credits).toContain("live2d-free-material-license-agreement");
    const licenses = readFileSync(path.join(output, notices, "runtime-licenses.txt"), "utf8").replaceAll("\r\n", "\n");
    for (const dependency of ["pixi-live2d-display", "pixi.js", "@pixi/core", "@pixi/extensions", "@pixiv/three-vrm", "three"]) {
      const installed = path.join(tauri, "../node_modules", dependency, "LICENSE");
      expect(licenses).toContain(readFileSync(installed, "utf8").replaceAll("\r\n", "\n").trim());
    }
  });

  it("ships the VRM notice without a separate copy of the embedded model", () => {
    const source = "resources/vrm/NOTICE.md";
    expect(resources("tauri.conf.json")[source]).toBe("licenses/vrm/NOTICE.md");
    writeFileSync(path.join(root, "src-tauri/resources/vrm/AvatarSample_A_Kokoro.vrm"), "model");
    const output = packageSteamWindows(target, "", root);
    expect(readFileSync(path.join(output, "licenses/vrm/NOTICE.md"))).toEqual(
      readFileSync(path.join(tauri, source)),
    );
    expect(readdirSync(output, { recursive: true }).some(file => file.endsWith(".vrm"))).toBe(false);
  });

  it("keeps the previous build intact if a runtime file is missing", () => {
    const output = packageSteamWindows(target, "", root);
    rmSync(path.join(root, "src-tauri/onnxruntime.dll"));
    expect(() => packageSteamWindows(target, "", root)).toThrow(/onnxruntime\.dll/);
    expect(readFileSync(path.join(output, "onnxruntime.dll"), "utf8")).toBe("onnx");
    expect(readdirSync(target).sort()).toEqual(["moderation", "release", "steam-windows"]);
  });

  it.each(semanticFiles)("does not replace a working package with a missing %s", file => {
    const output = packageSteamWindows(target, "", root);
    rmSync(path.join(root, "src-tauri", semanticCache, file));
    expect(() => packageSteamWindows(target, "", root)).toThrow(file);
    expect(readFileSync(path.join(output, "moderation", file), "utf8")).toBe("verified " + file);
  });

  it("uses the configured target triple instead of a stale native executable", () => {
    const triple = "x86_64-pc-windows-msvc";
    cpSync(release, path.join(target, triple, "release"), { recursive: true });
    writeFileSync(path.join(release, "tauri-appkokoro-engine.exe"), "community");
    const output = packageSteamWindows(target, triple, root);
    expect(readFileSync(path.join(output, "tauri-appkokoro-engine.exe"), "utf8")).toBe("steam");
  });

  it("rejects a junction in place of the output directory", () => {
    symlinkSync(release, path.join(target, "steam-windows"), "junction");
    expect(() => packageSteamWindows(target, "", root)).toThrow(/output directory/);
    expect(existsSync(path.join(release, "tauri-appkokoro-engine.exe"))).toBe(true);
  });
});
