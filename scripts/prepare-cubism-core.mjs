import { createHash } from "node:crypto";
import { brotliDecompressSync } from "node:zlib";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";

const destination = fileURLToPath(new URL("../public/live2dcubismcore.min.js", import.meta.url));
const missing = "Supply Live2D Cubism SDK for Web Core 5.1.0 via KOKORO_CUBISM_CORE or public/live2dcubismcore.min.js. See README.md.";

export function verifyCore(bytes) {
  // Accept existing Windows checkouts without converting the distributed bytes.
  const hash = createHash("sha256").update(bytes.toString("utf8").replaceAll("\r\n", "\n")).digest("hex");
  if (hash !== "25ae938cb4fe282ce189b357bcc97e603d1e1f7ec78bf04150d401c23cdc792f") {
    throw new Error("Unexpected Cubism Core checksum. " + missing);
  }
}

export async function prepareCore(env, target = destination) {
  let bytes;
  if (existsSync(target)) {
    verifyCore(readFileSync(target));
    return;
  }
  if (env.KOKORO_CUBISM_CORE) {
    bytes = readFileSync(env.KOKORO_CUBISM_CORE);
  } else if (env.KOKORO_CUBISM_CORE_BR_1 || env.KOKORO_CUBISM_CORE_BR_2) {
    const { KOKORO_CUBISM_CORE_BR_1: first, KOKORO_CUBISM_CORE_BR_2: second } = env;
    if (!first || !second) throw new Error("Both Cubism Core segments are required.");
    bytes = brotliDecompressSync(Buffer.from(first + second, "base64"), { maxOutputLength: 300000 });
  } else if (env.KOKORO_CUBISM_CORE_URL) {
    try {
      const url = new URL(env.KOKORO_CUBISM_CORE_URL);
      if (url.protocol !== "https:") throw new Error();
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60000) });
      if (!response.ok) throw new Error();
      bytes = Buffer.from(await response.arrayBuffer());
    } catch {
      throw new Error("Cannot retrieve Cubism Core from the private HTTPS source.");
    }
  } else {
    throw new Error(missing);
  }
  verifyCore(bytes);
  writeFileSync(target, bytes, { flag: "wx" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!(process.argv.includes("--steam") && process.env.KOKORO_STEAM_NO_LIVE2D === "1")) await prepareCore(process.env);
}
