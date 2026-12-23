// @vitest-environment jsdom
import { act, useState } from "react";
import { SettingsDialog } from "./settings/SettingsDialog";
import { SETTINGS_TAB_IDS } from "./settings/settings-groups";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { APP_SETTING_KEYS } from "@/lib/app-settings";
import { DEFAULT_VRM_MODEL_ID } from "@/lib/generated/ipc";
import { readVrmQuality } from "@/features/vrm/vrm-quality";
import { deferred } from "@/lib/chat/__tests__/harness";
import { deleteVrmModel, importVrmModel, listVrmModels } from "@/lib/vrm";
import { BUILTIN_LIVE2D_MODEL_PATH } from "@/lib/kokoro-bridge";
import { DEFAULT_BACKGROUND_CONFIG } from "../hooks/useBackgroundSlideshow";
import SettingsPanel, { type SettingsTabId } from "./SettingsPanel";

vi.hoisted(() => Object.defineProperty(window, "__KOKORO_DISTRIBUTION__", {
  value: { channel: "steam", allowCustomLive2d: false, allowJailbreak: false, restrictExplicitContent: true },
}));
vi.mock("react-i18next", () => ({
  Trans: () => null,
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("@/lib/vrm", () => ({ listVrmModels: vi.fn(), importVrmModel: vi.fn(), deleteVrmModel: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (name: string, args?: { modelPath?: string }) => {
    if (name === "list_tts_voices" || name === "list_tts_providers") return [];
    if (name === "get_engine_info") return { version: "0.4.6" };
    if (name === "get_live2d_model_profile") return {
      model_path: args?.modelPath, version: 3, available_expressions: [], available_motion_groups: {},
      available_hit_areas: [], semantic_cue_map: {}, cue_map: {},
    };
    return null;
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
const saveRuntime = vi.fn();
const saveGaze = vi.fn();
const render = (activeTab?: SettingsTabId, vrmModel: string | null = null, activeCharacterId = "anna") => act(async () => {
  root.render(<SettingsPanel
    isOpen onClose={vi.fn()} activeTab={activeTab}
    vrmModel={vrmModel} activeCharacterId={activeCharacterId}
    backgroundControls={{
      config: DEFAULT_BACKGROUND_CONFIG, setConfig: vi.fn(), images: [],
      importFiles: vi.fn(), removeImage: vi.fn(), clearImages: vi.fn(), imageCount: 0,
    }}
    displayMode="full" onDisplayModeChange={vi.fn()} renderFps={60} onRenderFpsChange={vi.fn()}
    customModelPath="Other/Other.model3.json" onCustomModelChange={vi.fn()} onGazeTrackingChange={saveGaze}
    onActivateCharacter={vi.fn()} onCharacterRuntimeChange={saveRuntime}
  />);
});

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  vi.mocked(listVrmModels).mockResolvedValue([]);
  vi.mocked(open).mockResolvedValue("D:/Models/Aki.vrm");
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const aki = { id: "a".repeat(64), name: "Aki", version: "1.0" };
const yuki = { id: "b".repeat(64), name: "Yuki", version: "0.x" };
const builtin = { id: DEFAULT_VRM_MODEL_ID, name: "Tsumugi", version: "0.0", built_in: true };
const button = (key: string) => [...host.querySelectorAll("button")].find(el => el.textContent?.trim() === key)!;
const click = (key: string) => act(async () => button(key).click());
const answerDelete = (accepted = true) => act(async () => {
  const dialog = document.querySelector("dialog[open]");
  expect(dialog).not.toBeNull();
  const key = accepted ? "common.actions.delete" : "common.actions.cancel";
  const control = [...dialog!.querySelectorAll("button")].find(button => button.textContent?.trim() === key);
  expect(control).toBeDefined();
  control!.click();
});
const save = () => host.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-save-button"]')!;
const modelRow = (id: string) => host.querySelector<HTMLButtonElement>(`[data-vrm-model-id="${id}"]`)!;

it("retains the Steam privacy page and excludes community-only entries even during search", async () => {
  await render("model");
  expect(host.querySelector("[data-settings-tab=privacy]")).toBeTruthy();
  await click("settings.model.preview.cueManagement");
  expect(host.querySelector(".model-library h3")?.textContent).toBe("Live2D · settings.model.preview.cueManagement");
  expect(host.querySelector(".model-library")?.hasAttribute("hidden")).toBe(false);
  expect(host.querySelector(".model-library")?.textContent).not.toContain("settings.model.import");
  const search = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "jailbreak");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(host.querySelector("[data-settings-tab=jailbreak]")).toBeNull();
  expect(host.querySelector(".settings-nav [role=status]")).toBeTruthy();
});

it("marks Steam privacy settings as drafts rather than immediately applied", async () => {
  await render("privacy");
  expect(host.querySelector(".settings-footer .settings-mode")?.textContent).toBe("settings.workflow.draft");
  expect(host.querySelector('[data-settings-panel="privacy"]')?.textContent).toContain("settings.privacy.apply");
});

it("can save the built-in VRM immediately and keeps it first and read-only after importing the same file", async () => {
  const listing = deferred<Array<typeof builtin | typeof aki>>();
  vi.mocked(listVrmModels).mockReturnValueOnce(listing.promise);
  await render("model");
  await act(async () => save().click());
  expect(saveRuntime).not.toHaveBeenCalled();
  await click("VRM");
  expect(modelRow(builtin.id).getAttribute("aria-pressed")).toBe("true");
  expect(modelRow(builtin.id).querySelector('[title="Tsumugi"]')).not.toBeNull();
  expect(modelRow(builtin.id).textContent).toContain("settings.model.list.builtin");
  expect(save().disabled).toBe(false);
  await act(async () => save().click());
  expect(saveRuntime).toHaveBeenCalledExactlyOnceWith({ vrmModel: builtin.id });
  await act(async () => listing.resolve([{ ...builtin, name: "AvatarSample_A · Kokoro" }, aki]));
  expect(modelRow(builtin.id).textContent).toContain(builtin.name);
  expect(modelRow(builtin.id).textContent).not.toContain("AvatarSample_A · Kokoro");
  expect(modelRow(aki.id).querySelector('[title="Aki"]')).not.toBeNull();
  expect(modelRow(builtin.id).textContent).toContain("settings.model.list.builtin");
  vi.mocked(importVrmModel).mockResolvedValueOnce(yuki).mockResolvedValueOnce(builtin);
  await click("settings.model.vrm.import");
  expect(host.querySelector("[data-vrm-model-id]")).toBe(modelRow(builtin.id));
  await click("settings.model.vrm.import");
  expect(host.querySelectorAll("[data-vrm-model-id]")).toHaveLength(3);
  expect(modelRow(builtin.id).getAttribute("aria-pressed")).toBe("true");
  expect(modelRow(builtin.id).parentElement?.querySelector('[aria-label="settings.model.vrm.delete"]')).toBeNull();
  expect(host.querySelectorAll('[aria-label="settings.model.vrm.delete"]')).toHaveLength(2);
  await act(async () => save().click());
  expect(saveRuntime).toHaveBeenCalledTimes(1);
});

it("keeps a custom selection across a temporary format switch and reverts to the built-in when removing an unsaved model", async () => {
  vi.mocked(listVrmModels).mockResolvedValue([builtin, aki]);
  await render("model");
  await click("VRM");
  await act(async () => modelRow(aki.id).click());
  await click("Live2D");
  await click("VRM");
  expect(modelRow(aki.id).getAttribute("aria-pressed")).toBe("true");
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="settings.model.vrm.delete"]')!.click());
  await answerDelete();
  expect(deleteVrmModel).toHaveBeenCalledExactlyOnceWith(aki.id);
  expect(modelRow(builtin.id).getAttribute("aria-pressed")).toBe("true");
  await act(async () => save().click());
  expect(saveRuntime).toHaveBeenCalledExactlyOnceWith({ vrmModel: builtin.id });
});

it("preserves a missing selection and allows a fresh import if listing fails", async () => {
  vi.mocked(listVrmModels).mockRejectedValueOnce(new Error("Library unavailable"));
  vi.mocked(importVrmModel).mockResolvedValueOnce(yuki);
  await render("model", aki.id);
  expect(host.querySelector(".model-options [role=alert]")?.textContent).toContain("Library unavailable");
  await click("settings.model.preview.library");
  expect(host.querySelector(".model-library h3")?.textContent).toBe("VRM · settings.model.preview.library");
  expect(modelRow(builtin.id).getAttribute("aria-pressed")).toBe("false");
  await act(async () => save().click());
  expect(saveRuntime).not.toHaveBeenCalled();
  await click("settings.model.vrm.import");
  expect(modelRow(yuki.id).getAttribute("aria-pressed")).toBe("true");
  await act(async () => save().click());
  expect(saveRuntime).toHaveBeenCalledExactlyOnceWith({ vrmModel: yuki.id });
});

it("keeps Steam VRM quality global across characters and cancels unsaved edits", async () => {
  vi.mocked(listVrmModels).mockResolvedValue([aki, yuki]);
  await render("model", aki.id);
  await click("settings.model.vrm_quality.high");
  expect(readVrmQuality()).toBe("standard");
  await render("model", yuki.id, "beta");
  expect(button("settings.model.vrm_quality.high").getAttribute("aria-pressed")).toBe("true");
  await act(async () => save().click());
  expect(readVrmQuality()).toBe("high");
  await click("settings.model.vrm_quality.eco");
  await act(async () => host.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-cancel-button"]')!.click());
  expect(button("settings.model.vrm_quality.high").getAttribute("aria-pressed")).toBe("true");
  expect(readVrmQuality()).toBe("high");
  expect(saveRuntime).not.toHaveBeenCalled();
  await click("Live2D");
  expect(host.querySelector("[data-vrm-quality-option]")).toBeNull();
  expect(host.textContent).not.toContain("settings.model.import.button");
});

it("imports VRM in Steam, saves only the selected ID and returns to Hiyori without enabling Live2D imports", async () => {
  vi.mocked(importVrmModel).mockResolvedValue(aki);
  await render("model");
  await click("VRM");
  expect(host.textContent).not.toContain("settings.model.mapping.cues.title");
  expect(host.textContent).toContain("settings.model.render_fps.label");
  expect(host.textContent).toContain("settings.model.gaze_tracking.label");
  await click("settings.model.vrm.import");
  expect(open).toHaveBeenCalledWith({ multiple: false, filters: [{ name: "VRM", extensions: ["vrm"] }] });
  expect(importVrmModel).toHaveBeenCalledExactlyOnceWith("D:/Models/Aki.vrm");
  expect(host.textContent).toContain(aki.name);
  expect(saveRuntime).not.toHaveBeenCalled();
  await act(async () => save().click());
  await act(async () => save().click());
  expect(saveRuntime).toHaveBeenCalledExactlyOnceWith({ vrmModel: aki.id });
  await click("Live2D");
  expect(host.textContent).toContain("settings.model.mapping.cues.title");
  expect(host.textContent).not.toContain("settings.model.import.button");
  await act(async () => save().click());
  expect(saveRuntime).toHaveBeenLastCalledWith({ vrmModel: null });
  expect(vi.mocked(invoke).mock.calls.some(([name]) => name === "list_live2d_models")).toBe(false);
});

it("preserves a missing VRM on save and reunites the imported file with its existing selection", async () => {
  vi.mocked(importVrmModel).mockResolvedValue(aki);
  await render("model", aki.id);
  expect(host.querySelector(".model-options [role=alert]")?.textContent).toContain("settings.model.vrm.missing");
  expect(host.querySelector(".model-placeholder")?.textContent).not.toContain("settings.model.preview.no_art");
  await act(async () => save().click());
  await click("settings.model.vrm.import");
  await click("settings.model.vrm.import");
  expect(host.querySelectorAll('[aria-label="settings.model.vrm.delete"]')).toHaveLength(1);
  expect(host.textContent).not.toContain("settings.model.vrm.missing");
  await act(async () => save().click());
  expect(saveRuntime).not.toHaveBeenCalled();
});

it("expires a pending VRM import when switching characters, including a switch back to the first", async () => {
  const pending = deferred<typeof aki>();
  vi.mocked(importVrmModel).mockReturnValueOnce(pending.promise);
  await render("model");
  await click("VRM");
  await click("settings.model.vrm.import");
  expect(save().disabled).toBe(true);
  await render("model", yuki.id, "beta");
  expect(save().disabled).toBe(false);
  await render("model");
  await act(async () => pending.resolve(aki));
  expect(button("Live2D").getAttribute("aria-pressed")).toBe("true");
  await act(async () => save().click());
  expect(saveRuntime).not.toHaveBeenCalled();
});

it("confirms VRM deletion, preserves an in-use file and removes only the unbound copy", async () => {
  vi.mocked(listVrmModels).mockResolvedValue([aki, yuki]);
  vi.mocked(deleteVrmModel).mockRejectedValueOnce({ code: "Validation", message: "vrm_model_in_use" });
  await render("model", aki.id);
  const remove = (index: number) => act(async () =>
    host.querySelectorAll<HTMLButtonElement>('[aria-label="settings.model.vrm.delete"]')[index].click());
  await remove(0);
  await answerDelete(false);
  expect(deleteVrmModel).not.toHaveBeenCalled();
  await remove(0);
  await answerDelete();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("settings.model.vrm.inUse");
  const card = (name: string) => [...host.querySelectorAll("button")].find(el => el.textContent?.startsWith(name))!;
  await act(async () => card(yuki.name).click());
  await remove(1);
  await answerDelete();
  expect(deleteVrmModel).toHaveBeenLastCalledWith(yuki.id);
  expect(host.textContent).toContain(aki.name);
  expect(card(aki.name).getAttribute("aria-pressed")).toBe("true");
  expect(host.textContent).not.toContain(yuki.name);
  await act(async () => save().click());
  expect(saveRuntime).not.toHaveBeenCalled();
});

it("falls back from a community-only tab and saves display changes without touching community data", async () => {
  localStorage.setItem(APP_SETTING_KEYS.settingsActiveTab, "jailbreak");
  await render();
  expect(localStorage.getItem(APP_SETTING_KEYS.settingsActiveTab)).toBe("bg");
  await render("jailbreak");
  expect(host.textContent).not.toContain("jailbreak");

  await render("model");
  expect(host.textContent).toContain("settings.model.render_fps.label");
  expect(host.textContent).not.toContain("settings.model.list.label");
  expect(host.textContent).not.toContain("settings.model.import.button");
  expect(host.textContent).not.toContain("settings.model.export.button");
  const gaze = host.querySelector<HTMLButtonElement>('[aria-label="settings.model.gaze_tracking.label"]')!;
  await act(async () => gaze.click());
  await act(async () => host.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-save-button"]')!.click());
  expect(saveGaze).toHaveBeenCalledExactlyOnceWith(false);
  expect(saveRuntime).not.toHaveBeenCalled();
  const requests = vi.mocked(invoke).mock.calls;
  expect(requests.filter(([name]) => name.includes("jailbreak") || name === "list_live2d_models")).toHaveLength(0);
  expect(requests.filter(([name]) => name === "get_live2d_model_profile").map(([, args]) => args))
    .toEqual([{ modelPath: BUILTIN_LIVE2D_MODEL_PATH }]);
});

it("offers voluntary private-by-default feedback routes without opening an external page", async () => {
  const launch = vi.spyOn(window, "open").mockReturnValue(null);
  await render("privacy");
  expect(host.textContent).toContain("settings.privacy.route");
  expect(host.textContent).toContain("settings.privacy.issue");
  expect(host.textContent).toContain("Steam Support");
  expect(launch).not.toHaveBeenCalled();
});

it("leaves updates to Steam and displays the bundled model credits", async () => {
  vi.stubGlobal("fetch", vi.fn());
  await render("about");
  expect(host.textContent).toContain("settings.about.steam_updates");
  expect(host.textContent).toContain("settings.about.steam_moderation");
  expect(host.textContent).not.toContain("settings.about.check_updates");
  expect(host.textContent).not.toContain("settings.about.open_releases");
  expect(host.textContent).toContain("Hiyori Momose © Live2D Inc.");
  expect(host.textContent).toContain("settings.about.sample_terms");
  expect(fetch).not.toHaveBeenCalled();
});

it("does not restore a deleted VRM after a format switch during deletion", async () => {
  const deleting = deferred<void>();
  vi.mocked(listVrmModels).mockResolvedValueOnce([builtin, aki]).mockResolvedValue([builtin]);
  vi.mocked(deleteVrmModel).mockReturnValueOnce(deleting.promise);
  await render("model");
  await click("VRM");
  await act(async () => modelRow(aki.id).click());
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="settings.model.vrm.delete"]')!.click());
  await answerDelete();
  expect(deleteVrmModel).toHaveBeenCalledExactlyOnceWith(aki.id);
  expect(save().disabled).toBe(true);
  expect(button("Live2D").disabled).toBe(true);
  await click("Live2D");
  await act(async () => deleting.resolve());
  await click("VRM");
  await act(async () => save().click());
  expect(saveRuntime).toHaveBeenCalledExactlyOnceWith({ vrmModel: builtin.id });
  expect(modelRow(builtin.id).getAttribute("aria-pressed")).toBe("true");
  expect(host.textContent).not.toContain("settings.model.vrm.missing");
  await click("Live2D");
  expect(button("Live2D").getAttribute("aria-pressed")).toBe("true");
});

it("does not delete the VRM being saved while its runtime write is pending", async () => {
  const writing = deferred<void>();
  vi.mocked(listVrmModels).mockResolvedValue([builtin, aki]);
  saveRuntime.mockReturnValueOnce(writing.promise);
  await render("model");
  await click("VRM");
  await act(async () => modelRow(aki.id).click());
  await act(async () => save().click());
  expect(saveRuntime).toHaveBeenCalledExactlyOnceWith({ vrmModel: aki.id });
  expect(save().disabled).toBe(true);
  const remove = host.querySelector<HTMLButtonElement>('[aria-label="settings.model.vrm.delete"]')!;
  expect(remove.disabled).toBe(true);
  await act(async () => remove.click());
  await act(async () => writing.resolve());
  expect(deleteVrmModel).not.toHaveBeenCalled();
  expect(remove.disabled).toBe(false);
  expect(modelRow(aki.id).getAttribute("aria-pressed")).toBe("true");
});

it("restores format selection and allows retry after a failed VRM deletion", async () => {
  vi.mocked(listVrmModels).mockResolvedValue([builtin, aki]);
  vi.mocked(deleteVrmModel).mockRejectedValueOnce(new Error("Delete failed"));
  await render("model", builtin.id);
  await act(async () => modelRow(aki.id).click());
  const remove = host.querySelector<HTMLButtonElement>('[aria-label="settings.model.vrm.delete"]')!;
  await act(async () => remove.click());
  await answerDelete();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Delete failed");
  expect(button("Live2D").disabled).toBe(false);
  expect(save().disabled).toBe(false);
  expect(modelRow(aki.id).getAttribute("aria-pressed")).toBe("true");
  await act(async () => remove.click());
  await answerDelete();
  expect(deleteVrmModel).toHaveBeenCalledTimes(2);
  expect(modelRow(builtin.id).getAttribute("aria-pressed")).toBe("true");
  await act(async () => save().click());
  expect(saveRuntime).not.toHaveBeenCalled();
});

it("still lets Live2D supersede an import in flight", async () => {
  const importing = deferred<typeof aki>();
  vi.mocked(importVrmModel).mockReturnValueOnce(importing.promise);
  await render("model");
  await click("VRM");
  await click("settings.model.vrm.import");
  expect(save().disabled).toBe(true);
  await click("Live2D");
  await act(async () => importing.resolve(aki));
  expect(button("Live2D").getAttribute("aria-pressed")).toBe("true");
  expect(save().disabled).toBe(false);
  await act(async () => save().click());
  expect(saveRuntime).not.toHaveBeenCalled();
});

it("walks every Steam settings page, including paired tabs, without saving", async () => {
  const onSave = vi.fn();
  function Tour() {
    const [activeTab, setActiveTab] = useState<SettingsTabId>("persona");
    return (
      <SettingsDialog isOpen tourFromWelcome activeTab={activeTab} onTabChange={setActiveTab}
        onCancel={vi.fn()} onSave={onSave} saved={false} saveError={null}
        settingsWritePending={false} displayDirty={false} resetDisplay={vi.fn()}>
        <div data-current={activeTab} />
      </SettingsDialog>
    );
  }
  await act(async () => root.render(<Tour />));
  const pages = ["persona", "model", "tts", "memory", "api", "stt", "vision", "imagegen",
    "bot", "mods", "mcp", "bg", "pet", "privacy", "backup", "about"];
  expect(new Set(pages)).toEqual(new Set(SETTINGS_TAB_IDS));
  const next = () => act(async () => host.querySelector<HTMLButtonElement>(".settings-tour-next")!.click());
  await next();
  await act(async () => button("settingsTour.prev")!.click());
  for (const page of pages) {
    expect(host.querySelector("[data-current]")?.getAttribute("data-current")).toBe(page);
    expect(host.querySelector(".settings-tour-copy")?.textContent).toContain("settingsTour." + page);
    await next();
  }
  expect(host.querySelector(".settings-tour")).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="settingsTour.start"]')!.click());
  expect(host.querySelector(".settings-tour-copy")?.textContent).toContain("settingsTour.about");
  expect(onSave).not.toHaveBeenCalled();
});
