import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { brotliCompressSync } from "node:zlib";
import { prepareCore } from "./prepare-cubism-core.mjs";

const sandbox = () => mkdtempSync(path.join(tmpdir(), "kokoro-core-"));
let dir;
afterEach(() => {
  vi.unstubAllGlobals();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

it("requires a source and rejects a mismatched runtime before copying", async () => {
  dir = sandbox();
  const target = path.join(dir, "core.js");
  await expect(prepareCore({}, target)).rejects.toThrow("KOKORO_CUBISM_CORE");
  const source = path.join(dir, "input.js");
  writeFileSync(source, "wrong");
  await expect(prepareCore({ KOKORO_CUBISM_CORE: source }, target)).rejects.toThrow("checksum");
  expect(existsSync(target)).toBe(false);
});

it("keeps private download details out of errors", async () => {
  dir = sandbox();
  const url = "https://example.invalid/private";
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error(url)));
  await expect(prepareCore({ KOKORO_CUBISM_CORE_URL: url }, path.join(dir, "core.js")))
    .rejects.toThrow(/^Cannot retrieve Cubism Core from the private HTTPS source\.$/);
});

const local = new URL("../public/live2dcubismcore.min.js", import.meta.url);
it("rejects partial or incorrect private assets before writing", async () => {
  dir = sandbox();
  const target = path.join(dir, "core.js");
  const data = brotliCompressSync("wrong").toString("base64");
  const env = { KOKORO_CUBISM_CORE_BR_1: data.slice(0, 4) };
  await expect(prepareCore(env, target)).rejects.toThrow("Both");
  await expect(prepareCore({ ...env, KOKORO_CUBISM_CORE_BR_2: data.slice(4) }, target)).rejects.toThrow("checksum");
  expect(existsSync(target)).toBe(false);
});

it.runIf(existsSync(local))("restores both Actions segments byte for byte", async () => {
  dir = sandbox();
  const target = path.join(dir, "core.js");
  const bytes = readFileSync(local);
  const data = brotliCompressSync(bytes).toString("base64");
  const mid = Math.ceil(data.length / 2);
  await prepareCore({ KOKORO_CUBISM_CORE_BR_1: data.slice(0, mid), KOKORO_CUBISM_CORE_BR_2: data.slice(mid) }, target);
  expect(readFileSync(target).equals(bytes)).toBe(true);
});
it.runIf(existsSync(local))("copies the licensed runtime unmodified and reuses it offline", async () => {
  dir = sandbox();
  const target = path.join(dir, "core.js");
  await prepareCore({ KOKORO_CUBISM_CORE: local }, target);
  await prepareCore({}, target);
  expect(readFileSync(target).equals(readFileSync(local))).toBe(true);
});
