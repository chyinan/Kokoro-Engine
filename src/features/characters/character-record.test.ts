import { expect, it } from "vitest";
import { bundledTemplateVersion, isOriginalBundledProfile, needsCharacterInstance } from "./character-record";
import kokoro from "../../../characters/kokoro/character.json";
import tsumugi from "../../../characters/tsumugi/character.json";

it("identifies only the original factory instance, even with a name collision", () => {
  const builtIn = { id: "kokoro", name: "Kokoro", source_format: "template", template_id: "kokoro",
    template_version: "1.0.0", template_snapshot_json: JSON.stringify({ ...kokoro, version: "1.0.0" }) };
  const uuid = "f3356c3a-d2bc-4ea8-a5d8-fabecc5d5a5b";
  expect(isOriginalBundledProfile(builtIn)).toBe(true);
  expect(isOriginalBundledProfile({ ...builtIn, id: "kokoro-" + uuid })).toBe(true);
  expect(isOriginalBundledProfile({ ...builtIn, id: uuid })).toBe(false);
  expect(isOriginalBundledProfile({ ...builtIn, source_format: "manual", template_id: null })).toBe(false);
  expect(isOriginalBundledProfile({ ...builtIn, template_version: "1.1.0" })).toBe(false);
});

it("uses English templates and keeps the Japanese spelling in the persona", () => {
  expect(tsumugi.name).toBe("Tsumugi");
  expect(tsumugi.persona).toContain("紬");
  expect(kokoro.persona).toContain("pleated skirt");
  expect(tsumugi.persona).toContain("ivory knit cardigan");
  for (const role of [kokoro, tsumugi]) {
    expect(role.locale).toBe("en");
    expect(role.description + role.greeting + role.example_dialogue).not.toMatch(/[一-鿿]/);
  }
});

it("repairs only the explicitly reinstalled template and never duplicates an existing instance", () => {
  const previous = new Set(["quill", "echo"]);
  expect(needsCharacterInstance("quill", [], previous)).toBe(false);
  expect(needsCharacterInstance("quill", [], previous, "quill")).toBe(true);
  expect(needsCharacterInstance("echo", [], previous, "quill")).toBe(false);
  expect(needsCharacterInstance("quill", [{ template_id: "quill" }], previous, "quill")).toBe(false);
  expect(needsCharacterInstance("quill", [{ template_id: null }], previous, "quill")).toBe(true);
});

it("follows packaged versions only for the bundled templates", () => {
  expect(bundledTemplateVersion("kokoro")).toBe(kokoro.version);
  expect(bundledTemplateVersion("tsumugi")).toBe(tsumugi.version);
  expect(bundledTemplateVersion("echo")).toBeUndefined();
});
