// Offline contract check. No dependencies, credentials or model required.
import { createReadStream } from "node:fs";
import { MAX_TEMPLATE_BYTES, parseVoiceTemplate } from "../src/lib/voice-template.mjs";
if (process.argv.length !== 3) {
  console.error("Usage: node scripts/validate-voice-template.mjs TEMPLATE.json");
  process.exitCode = 2;
} else {
  try {
    const buffers = [];
    for await (const chunk of createReadStream(process.argv[2], { end: MAX_TEMPLATE_BYTES })) buffers.push(chunk);
    const data = Buffer.concat(buffers);
    if (data.byteLength > MAX_TEMPLATE_BYTES) throw new Error("JSON: maximum 16 KiB");
    const t = parseVoiceTemplate(new TextDecoder("utf-8", { fatal: true }).decode(data));
    console.log(`${t.id}@${t.revision}: valid ${t.driver} template; no network request made.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
