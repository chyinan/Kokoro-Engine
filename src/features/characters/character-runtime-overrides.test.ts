// pattern: Functional Core

import { emptyCharacterDetails } from "@/features/characters/character-record";
import { BUILTIN_LIVE2D_MODEL_PATH } from "@/lib/kokoro-bridge";
import { describe, expect, it } from "vitest";

import type { CharacterRecord } from "@/lib/kokoro-bridge";

import {
  buildCharacterRuntimeOverrideUpdate,
  selectCharacterForEditing,
} from "./character-runtime-overrides";
import { createCharacterRuntimeOverrideService } from "./character-runtime-override-service";

function character(id: string, runtimeProfileJson = "{}"): CharacterRecord {
  return {
    ...emptyCharacterDetails,
    id,
    name: id,
    persona: `persona-${id}`,
    user_nickname: "User",
    source_format: "manual",
    created_at: 1,
    updated_at: 1,
    runtime_profile_json: runtimeProfileJson,
  };
}

describe("per-character runtime overrides", () => {
  it("keeps an explicit reset to the bundled Live2D model through an unrelated subsequent save", () => {
    const original = character("owner", JSON.stringify({ live2d_model: "Hiyori/hiyori_pro_t11.model3.json" }));
    const reset = buildCharacterRuntimeOverrideUpdate({ character: original, overrides: { live2dModel: null }, updatedAt: 2 });
    const edited = buildCharacterRuntimeOverrideUpdate({ character: reset, overrides: { persona: "new", responseLanguage: "ja" }, updatedAt: 3 });
    expect(JSON.parse(reset.runtime_profile_json!)).toEqual({ live2d_model: BUILTIN_LIVE2D_MODEL_PATH });
    expect(JSON.parse(edited.runtime_profile_json!)).toEqual({ live2d_model: BUILTIN_LIVE2D_MODEL_PATH, response_language: "ja" });
    expect(JSON.parse(original.runtime_profile_json!)).toEqual({ live2d_model: "Hiyori/hiyori_pro_t11.model3.json" });
  });

  it("does not create a bundled choice for an untouched legacy missing or null field", () => {
    for (const profile of ["{}", '{"live2d_model":null}']) {
      const update = buildCharacterRuntimeOverrideUpdate({
        character: character("legacy", profile), overrides: { responseLanguage: "ja" }, updatedAt: 2,
      });
      expect(JSON.parse(update.runtime_profile_json!).live2d_model ?? null).toBeNull();
    }
  });

  it("writes and reapplies the default only for the selected character", async () => {
    const imported = "Hiyori/hiyori_pro_t11.model3.json";
    const records = new Map([
      ["pico", character("pico", JSON.stringify({ live2d_model: imported }))],
      ["other", character("other", JSON.stringify({ live2d_model: imported }))],
    ]);
    const applied: Array<string | null> = [];
    const service = createCharacterRuntimeOverrideService({
      getCharacter: async id => records.get(id)!,
      updateCharacter: async record => { records.set(record.id, record); },
      activateCharacter: async id => { applied.push(JSON.parse(records.get(id)!.runtime_profile_json!).live2d_model); },
      now: () => 42,
    });
    await service.update("pico", { live2dModel: null });
    expect(JSON.parse(records.get("other")!.runtime_profile_json!).live2d_model).toBe(imported);
    await service.update("pico", { proactiveEnabled: false });
    await service.update("other", { live2dModel: imported });
    expect(applied).toEqual([BUILTIN_LIVE2D_MODEL_PATH, BUILTIN_LIVE2D_MODEL_PATH, imported]);
    expect(JSON.parse(records.get("other")!.runtime_profile_json!).live2d_model).toBe(imported);
  });

  it("keeps the Live2D choice while changing VRM and unrelated settings", () => {
    const original = character("owner", JSON.stringify({ live2d_model: "custom/face.model3.json" }));
    const vrmModel = "b".repeat(64);
    const vrm = buildCharacterRuntimeOverrideUpdate({ character: original, overrides: { vrmModel }, updatedAt: 2 });
    const edited = buildCharacterRuntimeOverrideUpdate({ character: vrm, overrides: { persona: "new" }, updatedAt: 3 });
    expect(JSON.parse(edited.runtime_profile_json!)).toEqual({
      live2d_model: "custom/face.model3.json", vrm_model: vrmModel,
    });
    const live = buildCharacterRuntimeOverrideUpdate({ character: edited, overrides: { vrmModel: null }, updatedAt: 4 });
    expect(JSON.parse(live.runtime_profile_json!)).toEqual({
      live2d_model: "custom/face.model3.json", vrm_model: null,
    });
  });

  it("merges safe instance settings without persisting application credentials", () => {
    const updated = buildCharacterRuntimeOverrideUpdate({
      character: character("pico", JSON.stringify({ response_language: "en" })),
      overrides: {
        persona: "edited pico",
        responseLanguage: "ja",
        proactiveEnabled: false,
        live2dModel: "pico/model.model3.json",
        tts: {
          enabled: true,
          providerId: "edge-main",
          providerType: "edge_tts",
          voice: "ja-JP-NanamiNeural",
          speed: 1.1,
          pitch: 0.9,
        },
      },
      updatedAt: 42,
    });

    expect(updated.persona).toBe("edited pico");
    expect(updated.updated_at).toBe(42);
    expect(JSON.parse(updated.runtime_profile_json ?? "{}")).toEqual({
      response_language: "ja",
      proactive_enabled: false,
      live2d_model: "pico/model.model3.json",
      tts: {
        enabled: true,
        provider_id: "edge-main",
        provider_type: "edge_tts",
        voice: "ja-JP-NanamiNeural",
        speed: 1.1,
        pitch: 0.9,
      },
    });
    expect(updated.runtime_profile_json).not.toContain("api_key");
    expect(updated.runtime_profile_json).not.toContain("base_url");
  });

  it("selects the requested catalog character for editing without changing identity", () => {
    const selected = selectCharacterForEditing(
      [character("kokoro"), character("pico")],
      "pico",
    );

    expect(selected.id).toBe("pico");
  });

  it("persists the active instance before rerunning the single activation owner", async () => {
    const calls: Array<string> = [];
    const service = createCharacterRuntimeOverrideService({
      getCharacter: async () => character("pico"),
      updateCharacter: async () => { calls.push("persist"); },
      activateCharacter: async () => { calls.push("activate"); },
      now: () => 42,
    });

    await service.update("pico", { responseLanguage: "ja" });

    expect(calls).toEqual(["persist", "activate"]);
  });
});
