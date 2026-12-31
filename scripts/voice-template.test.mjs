import { test } from "vitest";
import assert from "node:assert/strict";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { parseVoiceTemplate } from "../src/lib/voice-template.mjs";

const here = new URL("../examples/voice-templates/", import.meta.url);
const fixture = (name) => readFile(new URL(name, here), "utf8");
const cases = JSON.parse(await fixture("tests/protocol-cases.json"));
for (const sample of cases) {
  test("editor accepts the published example: " + sample.template, async () => {
    const t = parseVoiceTemplate(await fixture(sample.template + ".json"));
    assert.equal(t.path, sample.endpoint);
  });
}

const pcmCase = JSON.parse(await fixture("tests/pcm-protocol-case.json"));
const pcmExample = JSON.parse(await fixture(pcmCase.template + ".json"));
test("editor accepts the pinned incremental PCM example and preserves its declared request and format", () => {
  const t = parseVoiceTemplate(JSON.stringify(pcmExample));
  assert.equal(t.driver, "http-json-pcm-s16le@1");
  assert.equal(t.path, pcmCase.endpoint);
  assert.deepEqual(t.pcm, pcmCase.pcm);
  assert.deepEqual(t.fixed, { response_format: "pcm", stream: true });
});
for (const [sample_rate, channels] of [[8000, 1], [192000, 2], [24000, 1]]) {
  test(`PCM accepts explicit format ${sample_rate}/${channels}`, () => {
    const pcm = { sample_rate, channels };
    assert.deepEqual(parseVoiceTemplate(JSON.stringify({ ...pcmExample, pcm })).pcm, pcm);
  });
}
for (const [reason, pcm] of [
  ["missing", undefined], ["null", null], ["array", [24000, 1]], ["empty", {}],
  ["extra MIME", { sample_rate: 24000, channels: 1, mime_type: "audio/L16" }],
  ["extra encoding", { sample_rate: 24000, channels: 1, endian: "big" }],
  ["missing rate", { channels: 1 }], ["missing channels", { sample_rate: 24000 }],
  ["low rate", { sample_rate: 7999, channels: 1 }], ["high rate", { sample_rate: 192001, channels: 1 }],
  ["fractional rate", { sample_rate: 24000.5, channels: 1 }], ["string rate", { sample_rate: "24000", channels: 1 }],
  ["boolean rate", { sample_rate: true, channels: 1 }],
  ["zero channels", { sample_rate: 24000, channels: 0 }], ["surround", { sample_rate: 24000, channels: 3 }],
  ["fractional channels", { sample_rate: 24000, channels: 1.5 }], ["string channels", { sample_rate: 24000, channels: "1" }],
  ["boolean channels", { sample_rate: 24000, channels: true }],
]) test("PCM rejects " + reason + " format", () => assert.throws(
  () => parseVoiceTemplate(JSON.stringify({ ...pcmExample, pcm })), /pcm/));
test("WAV still rejects any pcm descriptor (including null)", async () => {
  const wav = JSON.parse(await fixture("kokoro-fastapi.json"));
  for (const pcm of [null, { sample_rate: 24000, channels: 1 }])
    assert.throws(() => parseVoiceTemplate(JSON.stringify({ ...wav, pcm })));
});
test("PCM cannot choose its own MIME, encoding, or HTTP headers", () => {
  for (const unsafe of [{ mime_type: "audio/pcm" }, { encoding: "base64" }, { headers: { authorization: "example" } }])
    assert.throws(() => parseVoiceTemplate(JSON.stringify({ ...pcmExample, ...unsafe })));
});

const base = JSON.parse(await fixture("piper-1-3.json"));
const parse = (patch) => parseVoiceTemplate(JSON.stringify({ ...base, ...patch }));
for (const [reason, patch] of [
  ["origin is local state", { base_url: "http://127.0.0.1:5000" }],
  ["secret is not template data", { api_key: "test" }], ["future version", { schema_version: 2 }],
  ["unsupported driver", { driver: "gradio" }], ["no text", { bindings: { voice: "voice.id" } }],
  ["double text", { bindings: { text: "utterance.text", input: "utterance.text" } }],
  ["field collision", { fixed: { text: "wrong" } }], ["unknown binding", { bindings: { text: "system.env" } }],
  ["no nested options", { fixed: { args: { x: true } } }], ["null literal", { fixed: { n: null } }],
  ["unsafe integer literals could be silently rounded", { fixed: { n: 2 ** 53 } }],
  ["unpaired high surrogate", { fixed: { n: "\uD800" } }],
  ["unpaired low surrogate", { fixed: { n: "\uDC00" } }],
  ["invalid body key", { fixed: { "x/y": "!" } }], ["fixed UTF8 byte cap", { fixed: { text2: "字".repeat(683) } }],
  ["total keys across maps", { fixed: Object.fromEntries(Array.from({ length:32 }, (_,i)=>["k"+i,i])) }],
  ["root-relative only", { path: "https://example.test/tts" }], ["double slash", { path: "//x" }],
  ["parent segment", { path: "/a/../tts" }], ["query", { path: "/tts?x=y" }],
]) test(reason, () => assert.throws(() => parse(patch)));
test("reserve field names the backup would strip, while allowing nonsecret fields", () => {
  for (const key of ["token", "speaker_token", "t-o-k-e-n_", "API-KEY", "a_cc_ess_token",
    "secret", "speakerSecret", "x-Authorization", "PASSWORD_hint", "credential-id"]) {
    assert.throws(() => parse({ bindings: { [key]: "utterance.text" } }), /reserved/);
    assert.throws(() => parse({ fixed: { [key]: "fixture" } }), /reserved/);
  }
  const fixed = { max_tokens: 128, token_count: 0, voice_hint: "demo", speaker_id: "stock" };
  assert.deepEqual(parse({ fixed }).fixed, fixed);
});
test("validate before parsing oversize input", () => assert.throws(
  () => parseVoiceTemplate(" ".repeat(16 * 1024 + 1)), /16 KiB/));
test("flat literals retain JSON types, root path and versioned paths pass", () => {
  assert.equal(parse({ path:"/models/v2.1/tts", fixed:{ retries:0, stream:false, mode:"wav" } }).fixed.stream, false);
});

test("valid Unicode including supplementary characters and a leading BOM in a scalar is preserved", () => {
  const text = "\uFEFFspeech \uD83D\uDE00";
  assert.equal(parse({ fixed: { voice_hint: text } }).fixed.voice_hint, text);
});

test("creator's offline CLI accepts an example and fails cleanly without exposing file contents", async () => {
  const script = fileURLToPath(new URL("./validate-voice-template.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  const ok = run(fileURLToPath(new URL("piper-synthesize.json", here)));
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /no network request/);
  assert.equal(ok.stderr, "");
  const pcm = run(fileURLToPath(new URL("kokoro-fastapi-pcm.json", here)));
  assert.equal(pcm.status, 0);
  assert.match(pcm.stdout, /valid http-json-pcm-s16le@1 template; no network request/);
  assert.equal(pcm.stderr, "");
  assert.equal(run().status, 2);
  const dir = await mkdtemp(join(tmpdir(), "kokoro-template-test-"));
  try {
    const secretMarker = "not a JSON document: private-marker";
    for (const bad of [Buffer.alloc(16 * 1024 + 1, 32), Buffer.from([0xff, 0xfe]), Buffer.from(secretMarker)]) {
      const path = join(dir, "bad.json");
      await writeFile(path, bad);
      const result = run(path);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.notEqual(result.stderr, "");
      assert.doesNotMatch(result.stderr, /private-marker/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
