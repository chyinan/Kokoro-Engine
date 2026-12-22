// @vitest-environment jsdom
// pattern: Imperative Shell

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deferred } from "@/lib/chat/__tests__/harness";
import { save as pickExportPath } from "@tauri-apps/plugin-dialog";
import * as bridge from "@/lib/kokoro-bridge";
import * as vrm from "@/lib/vrm";
import { DEFAULT_VRM_MODEL_ID } from "@/lib/generated/ipc";
import ModelTab from "./ModelTab";
import { previewArt } from "@/features/avatar/preview-art";
import zh from "@/ui/locales/zh.json";
import type { AvatarDisplayMode } from "@/features/avatar/AvatarStage";

// This fixture exercises the community Live2D library (custom paths, import,
// export and edits). SettingsPanel.steam.test.tsx covers the restricted build.
vi.hoisted(() => Object.defineProperty(window, "__KOKORO_DISTRIBUTION__", {
  value: { channel: "community", allowCustomLive2d: true, allowJailbreak: true, restrictExplicitContent: false },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({
    i18n: { resolvedLanguage: "zh", language: "zh-CN" },
    t: (key: string, args?: { name?: string; error?: string; defaultValue?: string }) => {
        const [, group, value] = /^settings\.model\.mapping\.(gestures|areas)\.(.+)$/.exec(key) ?? [];
        if (group === "gestures" || group === "areas") {
            const labels: Record<string, string> = zh.settings.model.mapping[group];
            return labels[value] ?? args?.defaultValue ?? key;
        }
        return args?.name ? [key, args.name, args.error].filter(Boolean).join(":") : args?.error ? [key, args.error].join(":") : key;
    },
}) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const a = "Anna/Anna.model3.json";
const b = "Beta/Beta.model3.json";

function profile(path: string, hidden = false): bridge.Live2dModelProfile {
  return {
    version: 3, model_path: path, available_expressions: [], available_motion_groups: { Tap: 2 },
    available_hit_areas: ["Body"], semantic_cue_map: {},
    cue_map: { [path === a ? "alpha" : "beta"]: { expression: null, motion_group: "Tap", exclude_from_prompt: hidden } },
  };
}

function Harness() {
  const [path, setPath] = useState<string | null>(a);
  return <ModelTab displayMode="full" onDisplayModeChange={vi.fn()} customModelPath={path}
    onCustomModelPathChange={setPath} renderFps={60} onRenderFpsChange={vi.fn()} />;
}

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.spyOn(bridge, "listLive2dModels").mockResolvedValue([{ path: a, name: "Anna" }, { path: b, name: "Beta" }]);
  vi.spyOn(bridge, "getLive2dModelProfile").mockImplementation(async path => profile(path));
  vi.spyOn(bridge, "saveLive2dModelProfile").mockImplementation(async value => value);
  vi.mocked(pickExportPath).mockReset().mockResolvedValue(null);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const render = async (library = true) => {
  await act(async () => root.render(<Harness />));
  if (library && container.querySelector(".model-library[hidden]")) {
    await click("settings.model.preview.library");
  }
};
const cue = () => container.querySelector<HTMLInputElement>('input[placeholder="settings.model.mapping.placeholders.cue_name"]');
const button = (label: string) => Array.from(container.querySelectorAll("button"))
  .find(element => element.textContent?.startsWith(label))!;
const click = (label: string) => act(async () => {
  const target = button(label);
  expect(target?.disabled).toBe(false);
  target!.click();
});
const exportLabel = "settings.model.export.button";

it("keeps main-scene positioning out of the settings preview and display rows", async () => {
  await render(false);
  const rows = Array.from(container.querySelectorAll(".model-options .model-setting"));
  const fps = rows.find(row => row.textContent?.includes("settings.model.render_fps.label"));
  expect(fps?.nextElementSibling?.textContent).toContain("settings.model.gaze_tracking.label");
  expect(container.textContent).not.toContain("settings.model.position.");
});

it("does not rename on cancel, blank or unchanged values, and trims an accepted local model name", async () => {
  const rename = vi.spyOn(bridge, "renameLive2dModel").mockResolvedValue(a);
  await render();
  const trigger = () => container.querySelector<HTMLButtonElement>('button[title="common.actions.rename"]')!;
  const dialog = () => document.querySelector<HTMLDialogElement>("dialog[open]")!;
  const input = () => dialog().querySelector<HTMLInputElement>('input[type="text"]')!;
  const submit = () => dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const setName = (name: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), name);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => trigger().click());
  expect(input().value).toBe("Anna");
  expect(document.activeElement).toBe(input());
  await setName("   ");
  expect(submit().disabled).toBe(true);
  await act(async () => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(rename).not.toHaveBeenCalled();
  await act(async () => trigger().click());
  await act(async () => submit().click());
  expect(rename).not.toHaveBeenCalled();
  await act(async () => trigger().click());
  await setName("  New Anna  ");
  await act(async () => submit().click());
  expect(rename).toHaveBeenCalledExactlyOnceWith(a, "New Anna");
});

it("does not reopen the export picker until the pending one is cancelled", async () => {
  const choice = deferred<string | null>();
  vi.mocked(pickExportPath).mockReturnValueOnce(choice.promise);
  const write = vi.spyOn(bridge, "exportLive2dModel").mockResolvedValue("unused.zip");
  await render();
  const button = Array.from(container.querySelectorAll("button"))
    .find(element => element.textContent?.startsWith(exportLabel))!;
  await act(async () => { button.click(); button.click(); });
  expect(pickExportPath).toHaveBeenCalledOnce();
  expect(button.disabled).toBe(true);

  await act(async () => choice.resolve(null));
  expect(button.disabled).toBe(false);
  expect(container.querySelector('[role="alert"], [role="status"]')).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it("reports a destination picker failure without writing an archive", async () => {
  vi.mocked(pickExportPath).mockRejectedValueOnce(new Error("Destination unavailable"));
  const write = vi.spyOn(bridge, "exportLive2dModel").mockResolvedValue("unused.zip");
  await render();
  await click(exportLabel);
  expect(container.querySelector('[role="alert"]')?.textContent)
    .toBe("settings.model.export.error:Anna:Destination unavailable");
  expect(write).not.toHaveBeenCalled();
});

it("reports the original model's failed export and confirms a real retry only after it completes", async () => {
  const failed = deferred<string>();
  const next = deferred<string>();
  vi.mocked(pickExportPath).mockResolvedValueOnce("anna.zip").mockResolvedValueOnce("beta.zip");
  const write = vi.spyOn(bridge, "exportLive2dModel")
    .mockReturnValueOnce(failed.promise).mockReturnValueOnce(next.promise);
  await render();
  await click(exportLabel);
  expect(write).toHaveBeenNthCalledWith(1, a, "anna.zip");
  expect(container.querySelector('[role="status"]')).toBeNull();
  await click("Beta");
  await act(async () => failed.reject(new Error("Disk full")));
  expect(container.querySelector('[role="alert"]')?.textContent)
    .toBe("settings.model.export.error:Anna:Disk full");

  await click(exportLabel);
  expect(write).toHaveBeenNthCalledWith(2, b, "beta.zip");
  expect(container.querySelector('[role="alert"], [role="status"]')).toBeNull();
  await act(async () => next.resolve("beta.zip"));
  expect(container.querySelector('[role="status"]')?.textContent).toBe("settings.model.export.success:Beta");
});

const edit = "common.actions.edit";
const save = "settings.model.mapping.actions.save_cue";
const saveInteraction = "settings.model.mapping.actions.save_interaction";
const generate = "settings.model.mapping.ai.generate";
const apply = "settings.model.mapping.ai.apply";
const suggestedCues = {
  shy: { expression: null, motion_group: "FlickDown", exclude_from_prompt: false },
  smile: { expression: "Smile", motion_group: null, exclude_from_prompt: false },
  wave: { expression: null, motion_group: "Wave", exclude_from_prompt: false },
};
const cueProfile = {
  ...profile(a, true), available_expressions: ["Smile"], available_motion_groups: { Tap: 2, Wave: 1, FlickDown: 1 },
  semantic_cue_map: { "interaction:tap_face": "alpha" },
};

it("reviews AI suggestions and adds the selection in one write without replacing manual work", async () => {
  vi.mocked(bridge.getLive2dModelProfile).mockResolvedValueOnce(cueProfile);
  const suggest = vi.spyOn(bridge, "suggestLive2dCues").mockResolvedValue(suggestedCues);
  await render();
  await typeCue("unfinished");
  await click(generate);
  expect(suggest).toHaveBeenCalledExactlyOnceWith(a, "zh");
  expect(bridge.saveLive2dModelProfile).not.toHaveBeenCalled();
  const toggles = container.querySelectorAll<HTMLInputElement>('fieldset input[type="checkbox"]');
  expect(toggles).toHaveLength(3);
  await act(async () => toggles[2].click());
  await click(apply);
  expect(bridge.saveLive2dModelProfile).toHaveBeenCalledExactlyOnceWith({
    ...cueProfile, cue_map: { ...cueProfile.cue_map, shy: suggestedCues.shy, smile: suggestedCues.smile },
  });
  expect(cue()?.value).toBe("unfinished");
  expect(container.textContent).toContain("settings.model.mapping.ai.success");
});

it("respects a manual rename and its prompt flag while AI is generating", async () => {
  vi.mocked(bridge.getLive2dModelProfile).mockResolvedValueOnce(cueProfile);
  const pending = deferred<typeof suggestedCues>();
  vi.spyOn(bridge, "suggestLive2dCues").mockReturnValueOnce(pending.promise);
  await render();
  await click(generate);
  await editMappingRow("alpha");
  await typeCue("Wave");
  await click(save);
  await act(async () => pending.resolve(suggestedCues));
  await click(apply);
  expect(vi.mocked(bridge.saveLive2dModelProfile).mock.calls[1][0]).toEqual({
    ...cueProfile,
    cue_map: { Wave: cueProfile.cue_map.alpha, shy: suggestedCues.shy, smile: suggestedCues.smile },
    semantic_cue_map: { "interaction:tap_face": "Wave" },
  });
});

it("keeps suggestions for retry after a failed write and allows discarding without saving", async () => {
  vi.mocked(bridge.getLive2dModelProfile).mockResolvedValueOnce(cueProfile);
  vi.spyOn(bridge, "suggestLive2dCues").mockResolvedValue(suggestedCues);
  vi.mocked(bridge.saveLive2dModelProfile).mockRejectedValueOnce(new Error("Disk full"));
  await render();
  await click(generate);
  await click("settings.model.mapping.ai.discard");
  expect(bridge.saveLive2dModelProfile).not.toHaveBeenCalled();
  await click(generate);
  await click(apply);
  expect(container.textContent).toContain("Disk full");
  await click(apply);
  expect(bridge.saveLive2dModelProfile).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain("settings.model.mapping.ai.success");
});

it("ignores a late AI result after switching away and back", async () => {
  vi.mocked(bridge.getLive2dModelProfile).mockImplementation(async path => path === a ? cueProfile : profile(path));
  const pending = deferred<typeof suggestedCues>();
  const suggest = vi.spyOn(bridge, "suggestLive2dCues").mockReturnValueOnce(pending.promise);
  await render();
  const trigger = button(generate);
  await act(async () => { trigger.click(); trigger.click(); });
  expect(suggest).toHaveBeenCalledOnce();
  await click("Beta");
  await click("Anna");
  await act(async () => pending.resolve(suggestedCues));
  expect(button(apply)).toBeUndefined();
  expect(bridge.saveLive2dModelProfile).not.toHaveBeenCalled();
});

it("keeps an actionable error and never writes when generation fails or yields no additions", async () => {
  vi.spyOn(bridge, "suggestLive2dCues").mockRejectedValueOnce("unavailable").mockResolvedValueOnce({});
  await render();
  await click(generate);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("settings.model.mapping.ai.unavailable");
  await click(generate);
  expect(container.textContent).toContain("settings.model.mapping.ai.empty");
  expect(bridge.saveLive2dModelProfile).not.toHaveBeenCalled();
});

function typeCue(value: string) {
  return act(async () => {
    const input = cue()!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function editMappingRow(key: string) {
  const label = Array.from(container.querySelectorAll("p")).find(node => node.textContent === key)!;
  const editButton = Array.from(label.parentElement!.parentElement!.querySelectorAll("button"))
    .find(element => element.textContent === edit)!;
  return act(async () => editButton.click());
}

it("keeps an unsaved cue and its prompt flag available for retry after a failed write", async () => {
  vi.mocked(bridge.getLive2dModelProfile).mockResolvedValueOnce(profile(a, true));
  vi.mocked(bridge.saveLive2dModelProfile).mockRejectedValueOnce(new Error("Disk full"));
  await render();
  await click(edit);
  await typeCue("wave");
  await click(save);
  expect(cue()?.value).toBe("wave");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Disk full");
  await click(save);
  expect(bridge.saveLive2dModelProfile).toHaveBeenLastCalledWith(expect.objectContaining({
    cue_map: { wave: { motion_group: "Tap", expression: null, exclude_from_prompt: true } },
  }));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(cue()?.value).toBe("");
});

it("keeps later edits to a cue and uses the newly saved name for the next rename", async () => {
  const pending = deferred<bridge.Live2dModelProfile>();
  vi.mocked(bridge.saveLive2dModelProfile).mockReturnValueOnce(pending.promise);
  await render();
  await click(edit);
  await typeCue("wave");
  await click(save);
  await typeCue("wave again");
  await act(async () => pending.resolve(vi.mocked(bridge.saveLive2dModelProfile).mock.calls[0][0]));
  expect(cue()?.value).toBe("wave again");
  await click(save);
  expect(bridge.saveLive2dModelProfile).toHaveBeenLastCalledWith(expect.objectContaining({
    cue_map: { "wave again": profile(a).cue_map.alpha },
  }));
});

function mappedProfile(): bridge.Live2dModelProfile {
  const current = profile(a);
  return {
    ...current,
    cue_map: { ...current.cue_map, greet: current.cue_map.alpha },
    semantic_cue_map: {
      "interaction:tap_face": "alpha",
      "interaction:long_press_face": "alpha",
      "interaction:tap_head": "greet",
    },
  };
}

async function selectPromptCue(name: string) {
  await click("settings.model.mapping.prompt_exclusions.select_cue");
  const option = Array.from(document.querySelectorAll<HTMLElement>("#select-portal-root span"))
    .find(item => item.textContent === name)!;
  await act(async () => option.click());
}

it("keeps model interactions bound to the new name when renaming a cue", async () => {
  const current = mappedProfile();
  vi.mocked(bridge.getLive2dModelProfile).mockResolvedValueOnce(current);
  await render();
  await editMappingRow("alpha");
  await typeCue("wave");
  await click(save);
  expect(bridge.saveLive2dModelProfile).toHaveBeenCalledExactlyOnceWith({
    ...current,
    cue_map: { wave: current.cue_map.alpha, greet: current.cue_map.greet },
    semantic_cue_map: {
      "interaction:tap_face": "wave",
      "interaction:long_press_face": "wave",
      "interaction:tap_head": "greet",
    },
  });
});

it.each([false, true])("keeps unsaved selections valid after a cue rename (unrelated selection: %s)", async unrelated => {
  const current = mappedProfile();
  vi.mocked(bridge.getLive2dModelProfile).mockResolvedValueOnce(current);
  const pending = deferred<bridge.Live2dModelProfile>();
  const writes = vi.mocked(bridge.saveLive2dModelProfile).mockReturnValueOnce(pending.promise);
  await render();
  await editMappingRow("alpha");
  await typeCue("wave");
  await click(save);

  const interactionKey = unrelated ? "interaction:tap_head" : "interaction:tap_face";
  const nextCue = unrelated ? "greet" : "wave";
  await editMappingRow(unrelated ? "轻点 · 头部" : "轻点 · 脸部");
  await selectPromptCue(unrelated ? "greet" : "alpha");
  await act(async () => pending.resolve(writes.mock.calls[0][0]));

  await click(saveInteraction);
  expect(writes.mock.calls[1][0].semantic_cue_map[interactionKey]).toBe(nextCue);
  await click("settings.model.mapping.actions.exclude_from_prompt");
  expect(writes.mock.calls[2][0].cue_map[nextCue].exclude_from_prompt).toBe(true);
});

it("blocks a second full-profile write but lets the next mapping be drafted", async () => {
  const pending = deferred<bridge.Live2dModelProfile>();
  const current = { ...profile(a, true), semantic_cue_map: { "interaction:tap_face": "alpha" } };
  vi.mocked(bridge.getLive2dModelProfile).mockResolvedValueOnce(current);
  const writes = vi.mocked(bridge.saveLive2dModelProfile).mockReturnValueOnce(pending.promise);
  await render();
  await click(edit);
  const submit = button(save);
  await act(async () => { submit.click(); submit.click(); });
  expect(writes).toHaveBeenCalledOnce();
  await editMappingRow("轻点 · 脸部");
  expect(button(saveInteraction).disabled).toBe(true);
  expect(button("settings.model.mapping.actions.include_in_prompt").disabled).toBe(true);
  expect(button("common.actions.delete").disabled).toBe(true);
  await act(async () => pending.resolve(current));
  await click(saveInteraction);
  expect(writes).toHaveBeenCalledTimes(2);
});

it("localizes interaction rules and preserves custom hit areas on edit", async () => {
  const semantic_cue_map = { "interaction:*_*": "alpha", "interaction:long_press_left_hand": "alpha" };
  vi.mocked(bridge.getLive2dModelProfile).mockResolvedValueOnce({ ...profile(a), semantic_cue_map });
  await render();
  expect(container.textContent).toContain("任意手势 · 任意部位");
  expect(container.textContent).not.toContain("interaction:");
  await editMappingRow("长按 · left_hand");
  await click(saveInteraction);
  expect(bridge.saveLive2dModelProfile).toHaveBeenCalledWith(expect.objectContaining({ semantic_cue_map }));
});

it("keeps an interaction retryable and preserves the next interaction draft", async () => {
  const pending = deferred<bridge.Live2dModelProfile>();
  const current = { ...profile(a), semantic_cue_map: { "interaction:tap_face": "alpha", "interaction:rapid_tap_body": "alpha" } };
  vi.mocked(bridge.getLive2dModelProfile).mockResolvedValueOnce(current);
  vi.mocked(bridge.saveLive2dModelProfile).mockRejectedValueOnce(new Error("Busy")).mockReturnValueOnce(pending.promise);
  await render();
  await editMappingRow("轻点 · 脸部");
  await click(saveInteraction);
  expect(button(saveInteraction).disabled).toBe(false);
  await click(saveInteraction);
  await editMappingRow("快速连点 · 身体");
  await act(async () => pending.resolve(current));
  expect(button(saveInteraction).disabled).toBe(false);
  expect(button("快速连点")).toBeDefined();
});

it("loads other models independently and waits for a pending write before reopening the same model", async () => {
  const pending = deferred<bridge.Live2dModelProfile>();
  const writes = vi.mocked(bridge.saveLive2dModelProfile).mockReturnValueOnce(pending.promise);
  await render();
  await click(edit);
  await typeCue("wave");
  await click(save);
  await click("Beta");
  await click(edit);
  await click(save);
  expect(writes).toHaveBeenLastCalledWith(profile(b));
  await click("Anna");
  expect(cue()).toBeNull();
  const saved = writes.mock.calls[0][0];
  vi.mocked(bridge.getLive2dModelProfile).mockResolvedValueOnce(saved);
  await act(async () => pending.resolve(saved));
  await click(edit);
  expect(cue()?.value).toBe("wave");
});

it("retains a newer prompt exclusion selection until its own write", async () => {
  const pending = deferred<bridge.Live2dModelProfile>();
  const current = profile(a);
  current.cue_map.greet = current.cue_map.alpha;
  vi.mocked(bridge.getLive2dModelProfile).mockResolvedValueOnce(current);
  const writes = vi.mocked(bridge.saveLive2dModelProfile).mockReturnValueOnce(pending.promise);
  const select = async (label: string, next: string) => {
    await click(label);
    const option = Array.from(document.querySelectorAll<HTMLElement>("#select-portal-root span"))
      .find(item => item.textContent === next)!;
    await act(async () => option.click());
  };
  await render();
  const exclude = "settings.model.mapping.actions.exclude_from_prompt";
  await select("settings.model.mapping.prompt_exclusions.select_cue", "alpha");
  await click(exclude);
  await select("alpha", "greet");
  await act(async () => pending.resolve(writes.mock.calls[0][0]));
  await click(exclude);
  expect(writes.mock.calls[1][0].cue_map).toMatchObject({
    alpha: { exclude_from_prompt: true }, greet: { exclude_from_prompt: true },
  });
});

it("reloads the committed profile after a pending write fails during a panel remount", async () => {
  const pending = deferred<bridge.Live2dModelProfile>();
  vi.mocked(bridge.saveLive2dModelProfile).mockReturnValueOnce(pending.promise);
  await render();
  await click(edit);
  await typeCue("unsaved");
  await click(save);
  await act(async () => root.render(null));
  await render();
  expect(cue()).toBeNull();
  await act(async () => pending.reject(new Error("Old panel error")));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await click(edit);
  expect(cue()?.value).toBe("alpha");
  await click(save);
  expect(bridge.saveLive2dModelProfile).toHaveBeenCalledTimes(2);
});

it.each([true, false])("preserves exclude_from_prompt=%s when editing a cue", async hidden => {
  const current = profile(a, hidden);
  vi.mocked(bridge.getLive2dModelProfile).mockResolvedValueOnce(current);
  await render();
  await click(edit);
  await click(save);
  expect(bridge.saveLive2dModelProfile).toHaveBeenCalledExactlyOnceWith(current);
});

it("does not expose the previous editor while loading a different model", async () => {
  const next = deferred<bridge.Live2dModelProfile>();
  await render();
  await click(edit);
  expect(cue()?.value).toBe("alpha");
  vi.mocked(bridge.getLive2dModelProfile).mockReturnValueOnce(next.promise);
  await click("Beta");
  expect(cue()).toBeNull();
  await act(async () => next.resolve(profile(b)));
  expect(cue()?.value).toBe("");
});

it("keeps the selected model when the previous profile read finishes late", async () => {
  const first = deferred<bridge.Live2dModelProfile>();
  vi.mocked(bridge.getLive2dModelProfile).mockReturnValueOnce(first.promise);
  await render();
  await click("Beta");
  await act(async () => first.resolve(profile(a)));
  await click(edit);
  await click(save);
  expect(bridge.saveLive2dModelProfile).toHaveBeenCalledExactlyOnceWith(profile(b));
});

it("does not write a stale automatic cleanup after switching away and back", async () => {
  const first = deferred<bridge.Live2dModelProfile>();
  vi.mocked(bridge.getLive2dModelProfile).mockReturnValueOnce(first.promise);
  await render();
  await click("Beta");
  await click("Anna");
  await act(async () => first.resolve({ ...profile(a), semantic_cue_map: { "emotion:old": "alpha" } }));
  expect(bridge.saveLive2dModelProfile).not.toHaveBeenCalled();
});

it("does not let a late save replace the next profile or clear its active draft", async () => {
  const pending = deferred<bridge.Live2dModelProfile>();
  vi.mocked(bridge.saveLive2dModelProfile).mockReturnValueOnce(pending.promise);
  await render();
  await click(edit);
  await click(save);
  await click("Beta");
  await click(edit);
  expect(cue()?.value).toBe("beta");
  await act(async () => pending.resolve(profile(a)));
  expect(cue()?.value).toBe("beta");
  await click(save);
  expect(bridge.saveLive2dModelProfile).toHaveBeenLastCalledWith(profile(b));
});

it("previews bundled assets, preserves framing and leaves imports and the active stage alone", async () => {
  const vrm = vi.spyOn(bridge, "listVrmModels").mockResolvedValue([]);
  const external = vi.spyOn(bridge, "importVrmModel");
  function PreviewHarness() {
    const [mode, setMode] = useState<AvatarDisplayMode>("full");
    const [model, setModel] = useState<string | null>(null);
    return <ModelTab displayMode={mode} onDisplayModeChange={setMode} customModelPath={null}
      onCustomModelPathChange={vi.fn()} vrmModel={model} onVrmModelChange={setModel}
      renderFps={60} onRenderFpsChange={vi.fn()} />;
  }
  await act(async () => root.render(<PreviewHarness />));
  const image = () => container.querySelector<HTMLImageElement>(".model-art img")?.getAttribute("src");
  expect(image()).toBe(previewArt.live?.full);
  expect(vrm).not.toHaveBeenCalled();
  await click("settings.model.preview.upper_thigh");
  expect(container.querySelector(".model-art")?.getAttribute("data-crop")).toBe("hero");
  await click("VRM");
  expect(image()).toBe(previewArt.vrm?.hero);
  await click("settings.model.display_mode.upper");
  expect(image()).toBe(previewArt.vrm?.bust);
  await click("settings.model.preview.library");
  expect(container.querySelector(".model-library")?.hasAttribute("hidden")).toBe(false);
  await click("settings.model.preview.select");
  expect(image()).toBe(previewArt.vrm?.bust);
  expect(vrm).toHaveBeenCalledOnce();
  expect(external).not.toHaveBeenCalled();
  expect(container.querySelector("canvas")).toBeNull();
});

it("identifies a custom avatar instead of showing a different character's artwork", async () => {
  await render(false);
  expect(container.querySelector(".model-art img")).toBeNull();
  expect(container.querySelector(".model-placeholder strong")?.textContent).toBe("Anna");
  await click("settings.model.preview.library");
  await click("Beta");
  await click("settings.model.preview.select");
  expect(container.querySelector(".model-placeholder strong")?.textContent).toBe("Beta");
});

it("restores a previously hidden Hiyori entry through the model library", async () => {
  localStorage.setItem("modelTab.showBuiltin", "false");
  await render(false);
  await click("settings.model.preview.library");
  expect(button("settings.model.list.default")).toBeUndefined();
  await click("settings.model.list.show_builtin");
  expect(localStorage.getItem("modelTab.showBuiltin")).toBeNull();
  await click("settings.model.list.default");
  await click("settings.model.preview.select");
  expect(container.querySelector(".model-art img")?.getAttribute("src")).toBe(previewArt.live?.full);
});

it.skipIf(!import.meta.env.KOKORO_HAS_HIYORI && !import.meta.env.KOKORO_HAS_DEFAULT_VRM)("moves keyboard focus into the model library opened from the preview", async () => {
  await render(false);
  const openLibrary = button("settings.model.preview.library");
  await act(async () => {
    openLibrary.focus();
    openLibrary.click();
  });
  expect(openLibrary.isConnected).toBe(false);
  const back = button("settings.model.preview.select");
  expect(document.activeElement === back, "library Back should receive focus").toBe(true);
});

it.skipIf(!import.meta.env.KOKORO_HAS_HIYORI && !import.meta.env.KOKORO_HAS_DEFAULT_VRM)("restores keyboard focus to the preview's library button after Back", async () => {
  await render();
  const back = button("settings.model.preview.select");
  await act(async () => {
    back.focus();
    back.click();
  });
  expect(container.querySelector(".model-library")?.hasAttribute("hidden")).toBe(true);
  expect(document.activeElement === button("settings.model.preview.library"), "preview's library button should recover focus").toBe(true);
});

it.skipIf(!import.meta.env.KOKORO_HAS_DEFAULT_VRM)("keeps framing synchronized when expanding and closing the bundled model preview", async () => {
  function ExpandedPreviewHarness() {
    const [mode, setMode] = useState<AvatarDisplayMode>("full");
    return <ModelTab displayMode={mode} onDisplayModeChange={setMode} customModelPath={null}
      onCustomModelPathChange={vi.fn()} vrmModel={DEFAULT_VRM_MODEL_ID} onVrmModelChange={vi.fn()}
      renderFps={60} onRenderFpsChange={vi.fn()} />;
  }
  await act(async () => root.render(<ExpandedPreviewHarness />));
  const dialog = container.querySelector<HTMLDialogElement>("dialog.model-zoom")!;
  const showModal = vi.fn(() => dialog.setAttribute("open", ""));
  const close = vi.fn(() => dialog.removeAttribute("open"));
  Object.defineProperties(dialog, { showModal: { value: showModal }, close: { value: close } });
  const expand = container.querySelector<HTMLButtonElement>('[aria-label="settings.model.preview.expand"]')!;
  await act(async () => expand.click());
  expect(showModal).toHaveBeenCalledOnce();
  expect(dialog.hasAttribute("open")).toBe(true);
  await act(async () => {
    Array.from(dialog.querySelectorAll("button"))
      .find(element => element.textContent === "settings.model.preview.upper_thigh")!.click();
  });
  expect(dialog.querySelector(".model-art img")?.getAttribute("src")).toBe(previewArt.vrm?.hero);
  const inline = expand.closest(".model-stage")!;
  expect(inline.querySelector(".model-art img")?.getAttribute("src")).toBe(previewArt.vrm?.hero);
  await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="settings.model.preview.collapse"]')!.click());
  expect(close).toHaveBeenCalledOnce();
  expect(dialog.hasAttribute("open")).toBe(false);
  expect(inline.querySelector(".model-art img")?.getAttribute("src")).toBe(previewArt.vrm?.hero);
});

it("does not steal keyboard focus just by mounting the model tab", async () => {
  const prior = document.createElement("input");
  container.before(prior);
  try {
    prior.focus();
    await render(false);
    expect(document.activeElement === prior).toBe(true);
  } finally {
    prior.remove();
  }
});

it.skipIf(import.meta.env.KOKORO_HAS_HIYORI || import.meta.env.KOKORO_HAS_DEFAULT_VRM)(
  "starts in the library without bundled assets and moves focus only on explicit navigation", async () => {
    function CustomVrmHarness() {
      const [id, setId] = useState<string | null>(null);
      return <ModelTab displayMode="full" onDisplayModeChange={vi.fn()} customModelPath={null}
        onCustomModelPathChange={vi.fn()} vrmModel={id} onVrmModelChange={setId}
        renderFps={60} onRenderFpsChange={vi.fn()} />;
    }
    vi.spyOn(vrm, "listVrmModels").mockResolvedValue([]);
    await act(async () => root.render(<CustomVrmHarness />));
    expect(container.querySelector(".model-library")?.hasAttribute("hidden")).toBe(false);
    const back = button("settings.model.preview.select");
    expect(document.activeElement !== back).toBe(true);
    await act(async () => { back.focus(); back.click(); });
    expect(document.activeElement === button("settings.model.preview.library")).toBe(true);
    const format = container.querySelector<HTMLButtonElement>('.model-card[data-format="vrm"] button')!;
    await act(async () => { format.focus(); format.click(); });
    expect(document.activeElement === button("settings.model.preview.select")).toBe(true);
});

it("edits a cue in its own row, previews the draft locally and cancels without a write", async () => {
  const broadcast = vi.spyOn(bridge, "playCue");
  await render();
  await editMappingRow("alpha");
  expect(cue()?.closest('[data-editing="true"]')).toBeTruthy();
  expect(document.activeElement).toBe(cue());
  await typeCue("test draft");
  await click("settings.model.mapping.tryDraft");
  expect(broadcast).not.toHaveBeenCalled();
  expect(bridge.saveLive2dModelProfile).not.toHaveBeenCalled();
  await click("common.actions.cancel");
  expect(container.querySelector('[data-editing="true"]')).toBeNull();
  expect(cue()?.value).toBe("");
});
