// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createOnboardingDraft, serializeOnboardingDraft } from "./features/onboarding/onboarding-flow";
import { deferred } from "./lib/chat/__tests__/harness";
import { requestMemoryModelDialog } from "./lib/memory-model-gate";
import App from "./App";

vi.mock("@tauri-apps/api/core", async original => ({ ...await original<typeof import("@tauri-apps/api/core")>(), invoke: vi.fn(), convertFileSrc: (s: string) => s }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }) }));
vi.mock("./ui/layout/LayoutRenderer", () => ({ LayoutRenderer: () => null }));
vi.mock("./ui/widgets/SettingsPanel", () => ({ default: () => null, normalizeSettingsTabId: () => "general" }));
vi.mock("./ui/widgets/WindowTitleBar", () => ({ default: () => null }));
vi.mock("./features/camera/CameraWatcher", () => ({ CameraWatcher: () => null }));
vi.mock("./core/init", () => ({ registerCoreComponents: () => {} }));
vi.mock("./core/services", () => ({ audioPlayer: { isPlaying: false, onPlayStateChange: () => () => {} }, ttsService: { init: () => {}, cleanup: () => {} } }));
vi.mock("./lib/db", () => ({ db: { getAllImages: async () => [] }, characterDb: { getAll: async () => [] } }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  localStorage.clear();
  vi.mocked(listen).mockReset();
  vi.clearAllMocks();
});

it("releases the first progress listener when StrictMode remounts before registration completes", async () => {
  const initial = deferred<() => void>();
  const stopInitial = vi.fn();
  const stopCurrent = vi.fn();
  let registrations = 0;
  vi.mocked(invoke).mockImplementation(() => new Promise(() => {}));
  vi.mocked(listen).mockImplementation(async name => {
    if (name !== "memory:embedding-model-progress") return () => {};
    return ++registrations === 1 ? initial.promise : stopCurrent;
  });

  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<StrictMode><App /></StrictMode>));
    expect(registrations).toBe(2);
    await act(async () => initial.resolve(stopInitial));
    expect(stopInitial).toHaveBeenCalledOnce();
    expect(stopCurrent).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
  expect(stopCurrent).toHaveBeenCalledOnce();
});

it("shows provider settings even when another startup request fails and others are pending", async () => {
  localStorage.setItem("kokoro_onboarding_draft", serializeOnboardingDraft({
    ...createOnboardingDraft(), step: "provider", characterId: "kai", language: "en",
  }));
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === "get_bot_status") throw new Error("Unavailable");
    if (command === "list_characters" || command === "list_character_templates") return [];
    if (command === "get_committed_character_runtime" || command === "get_user_profile_settings") return null;
    if (command === "get_llm_config") return { active_provider: "test", providers: [{
      id: "test", provider_type: "ollama", base_url: "http://127.0.0.1:11434", model: "saved-model",
    }] };
    return new Promise(() => {});
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    await act(async () => vi.dynamicImportSettled());
    expect(host.querySelector<HTMLInputElement>("#onboarding-provider-model")?.value).toBe("saved-model");
    expect(vi.mocked(invoke).mock.calls.map(([name]) => name)).not.toContain("get_memory_embedding_model_status");
  } finally {
    act(() => root.unmount());
  }
});

it.each(["downloading", "verifying"])("keeps the failed %s attempt retryable even when model files already exist", async stage => {
  localStorage.setItem("kokoro_onboarding_draft", serializeOnboardingDraft({
    ...createOnboardingDraft(), step: "chat", characterId: "kai", providerId: "local", language: "en",
    connectionTest: { status: "success", error: null },
  }));
  const first = deferred<unknown>();
  const second = deferred<unknown>();
  const status = (installed: boolean) => ({
    installed, repo_id: "local", download_url: "", install_dir: "models", model_path: "model.onnx",
    required_files: ["model.onnx"], missing_files: installed ? [] : ["model.onnx"],
  });
  // Status checks test file presence, not whether the local model could be loaded.
  const read = vi.fn().mockResolvedValueOnce(status(false)).mockResolvedValue(status(stage === "verifying"));
  const download = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  vi.mocked(invoke).mockImplementation(async command => {
    switch (command) {
      case "get_memory_embedding_model_status": return read();
      case "download_memory_embedding_model": return download();
      case "list_characters":
      case "list_character_templates": return [];
      case "get_committed_character_runtime":
      case "get_user_profile_settings": return null;
      // Do not start unrelated native services or provider calls.
      default: return new Promise(() => {});
    }
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    await act(async () => vi.dynamicImportSettled());
    expect(download).not.toHaveBeenCalled();
    expect(host.querySelector("[data-onboarding-chat-input]")).not.toBeNull();
    const startupCommands = vi.mocked(invoke).mock.calls.map(([command]) => command);
    expect(startupCommands).not.toContain("list_tts_voices");
    expect(startupCommands).not.toContain("list_tts_providers");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-onboarding-action="memory-model"]')!.click());
    expect(download).toHaveBeenCalledOnce();
    const handler = vi.mocked(listen).mock.calls.find(([name]) => name === "memory:embedding-model-progress")![1];
    const report = (stageName: string = stage) => act(async () => handler({ event: "memory:embedding-model-progress", id: 1, payload: {
      stage: stageName, current_file: "model.onnx", file_index: 1, file_count: 1, message: "",
      ...(stageName !== "downloading" ? { downloaded_bytes: 0, total_bytes: null } : { downloaded_bytes: 2, total_bytes: 4 }),
    }}));
    await report();
    expect(host.textContent).toContain("onboarding.memory_model.status." + stage);
    await act(async () => first.reject(new Error("Could not finish installation")));
    expect(download).toHaveBeenCalledOnce();
    expect(host.textContent).toContain("Could not finish installation");
    expect(host.textContent).toContain("onboarding.memory_model.status.error");
    expect(host.textContent).not.toContain("onboarding.memory_model.status.ready");
    const action = (key: string) => Array.from(host.querySelectorAll("button")).find(
      b => b.textContent === "onboarding.memory_model.actions." + key,
    );
    await act(async () => action("close")!.click());
    await vi.waitFor(() => expect(action("retry")).toBeUndefined());
    await act(async () => requestMemoryModelDialog());
    expect(download).toHaveBeenCalledOnce();
    expect(action("retry")?.disabled).toBe(false);
    read.mockResolvedValue(status(true));
    await act(async () => action("retry")!.click());
    expect(download).toHaveBeenCalledTimes(2);
    expect(host.textContent).not.toContain("Could not finish installation");
    // The final progress event can precede the command response.
    await report("ready");
    expect(action("downloading")?.disabled).toBe(true);
    await act(async () => second.resolve(status(true)));
    expect(host.textContent).toContain("onboarding.memory_model.status.ready");
    expect(host.textContent).not.toContain("Could not finish installation");
    expect(host.textContent).toContain("onboarding.memory_model.actions.continue");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
