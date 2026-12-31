// Pure data parser shared by Settings and the offline author tool. The Rust
// provider independently validates all saved configuration before executing it.
export const MAX_TEMPLATE_BYTES = 16 * 1024;
const bytes = new TextEncoder();
const decode = new TextDecoder("utf-8", { ignoreBOM: true });
const sources = new Set(["utterance.text", "connection.model", "voice.id", "voice.language",
  "voice.server_asset", "voice.reference_text", "voice.reference_language"]);
const properties = new Set(["schema_version", "id", "revision", "driver", "path", "bindings", "fixed", "pcm"]);
const object = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const fail = (field, why) => { throw new Error(`${field}: ${why}`); };
const validWord = (x, re) => typeof x === "string" && x.length > 0 && x.length <= 64 && re.test(x);
const validScalarText = (v) => {
  if (typeof v !== "string" || v.length > 2048) return false;
  const encoded = bytes.encode(v);
  // WebView JSON can contain lone UTF-16 surrogates that Rust JSON cannot decode.
  return encoded.length <= 2048 && decode.decode(encoded) === v;
};
// Keep this rule in sync with Rust config::is_backup_secret_key. Such field
// names cannot be persisted unchanged through the data-only backup format.
const isBackupSecretKey = (key) => {
  const normalized = key.trim().toLowerCase().replaceAll("-", "_");
  if (normalized.endsWith("_env")) return false;
  const compact = normalized.replaceAll("_", "");
  return normalized === "token" || normalized.endsWith("_token") ||
    normalized === "secret" || normalized.endsWith("_secret") ||
    normalized.includes("api_key") || compact.includes("apikey") ||
    compact.endsWith("token") || compact.endsWith("secret") ||
    normalized.includes("access_token") || compact.includes("accesstoken") ||
    normalized.includes("authorization") || normalized.includes("password") ||
    normalized.includes("credential");
};
export function parseVoiceTemplate(text) {
  if (typeof text !== "string" || text.length > MAX_TEMPLATE_BYTES || bytes.encode(text).length > MAX_TEMPLATE_BYTES) fail("JSON", "maximum 16 KiB");
  let t;
  try { t = JSON.parse(text); } catch { fail("JSON", "invalid JSON document"); }
  if (!object(t) || Object.keys(t).some((key) => !properties.has(key))) fail("template", "unexpected fields");
  if (t.schema_version !== 1 || (t.driver !== "http-json-wav@1" && t.driver !== "http-json-pcm-s16le@1"))
    fail("driver/schema_version", "expected http-json-wav@1 or http-json-pcm-s16le@1, version 1");
  if (t.driver === "http-json-pcm-s16le@1") {
    const pcm = t.pcm;
    if (!object(pcm) || Object.keys(pcm).some(key => key !== "sample_rate" && key !== "channels") ||
        !Number.isInteger(pcm.sample_rate) || pcm.sample_rate < 8000 || pcm.sample_rate > 192000 ||
        (pcm.channels !== 1 && pcm.channels !== 2))
      fail("pcm", "expected sample_rate (integer 8000–192000) and channels (1 or 2)");
  } else if ("pcm" in t) {
    fail("pcm", "only http-json-pcm-s16le@1 accepts a PCM descriptor");
  }
  for (const key of ["id", "revision"]) {
    if (!validWord(t[key], /^[A-Za-z0-9._-]+$/)) fail(key, "expected 1–64 ASCII letters, digits, dots, dashes or underscores");
  }
  if (typeof t.path !== "string" || t.path.length > 256 || !t.path.startsWith("/") ||
      (t.path !== "/" && t.path.slice(1).split("/").some((s) => !/^[A-Za-z0-9._-]+$/.test(s) || s === "." || s === ".."))) {
    fail("path", "expected a slash-prefixed literal path, with no query or traversal");
  }
  if (!object(t.bindings) || ("fixed" in t && !object(t.fixed))) fail("bindings/fixed", "expected objects");
  const fixed = t.fixed ?? {};
  const bound = Object.entries(t.bindings);
  if (bound.length + Object.keys(fixed).length > 32) fail("bindings/fixed", "maximum 32 fields combined");
  if (bound.filter(([, s]) => s === "utterance.text").length !== 1) fail("bindings", "expected exactly one utterance.text");
  for (const key of [...Object.keys(t.bindings), ...Object.keys(fixed)]) {
    if (!validWord(key, /^[A-Za-z0-9_-]+$/)) fail("field", "expected 1–64 ASCII letters, digits, dashes or underscores");
    if (isBackupSecretKey(key)) fail("field", "name reserved by backup secret redaction");
  }
  for (const [key, value] of bound) {
    if (!sources.has(value)) fail("bindings." + key, "unknown source");
    if (Object.hasOwn(fixed, key)) fail("fixed." + key, "also in bindings");
  }
  for (const [key, v] of Object.entries(fixed)) {
    if (!(typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v))) ||
        validScalarText(v))) fail("fixed." + key, "expected a scalar (safe precision for integers, valid UTF-8 text maximum 2048 bytes)");
  }
  return t;
}
