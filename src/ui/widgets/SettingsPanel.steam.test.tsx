// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { APP_SETTING_KEYS } from "@/lib/app-settings";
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
const render = (activeTab?: SettingsTabId) => act(async () => {
  root.render(<SettingsPanel
    isOpen onClose={vi.fn()} activeTab={activeTab}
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
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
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

it("leaves updates to Steam and displays the bundled model credits", async () => {
  vi.stubGlobal("fetch", vi.fn());
  await render("about");
  expect(host.textContent).toContain("settings.about.steam_updates");
  expect(host.textContent).not.toContain("settings.about.check_updates");
  expect(host.textContent).not.toContain("settings.about.open_releases");
  expect(host.textContent).toContain("Hiyori Momose © Live2D Inc.");
  expect(host.textContent).toContain("settings.about.sample_terms");
  expect(fetch).not.toHaveBeenCalled();
});
