// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createOnboardingDraft, serializeOnboardingDraft } from "./features/onboarding/onboarding-flow";
import { deferred } from "./lib/chat/__tests__/harness";
import { emptyChatView } from "./lib/chat/application";
import { requestMemoryModelDialog } from "./lib/memory-model-gate";
import App from "./App";

vi.mock("@tauri-apps/api/core", async original => ({ ...await original<typeof import("@tauri-apps/api/core")>(), invoke: vi.fn(), convertFileSrc: (s: string) => s }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));
vi.mock("react-i18next", () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t, i18n: { language: "en", t, exists: () => false } }) };
});
vi.mock("./ui/layout/LayoutRenderer", () => ({ LayoutRenderer: ({ overlayLayer }: { overlayLayer: React.ReactNode }) => overlayLayer }));
vi.mock("./ui/widgets/SettingsPanel", () => ({
  default: ({ isOpen }: { isOpen: boolean }) => isOpen ? <div data-testid="test-settings-panel" /> : null,
  normalizeSettingsTabId: () => "general",
}));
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

it("pauses first-reply setup when ordinary Settings opens", async () => {
  localStorage.setItem("kokoro_onboarding_draft", serializeOnboardingDraft({
    ...createOnboardingDraft(), step: "provider", characterId: "kai", language: "en",
  }));
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === "list_characters" || command === "list_character_templates") return [];
    if (command === "get_committed_character_runtime" || command === "get_user_profile_settings") return null;
    if (command === "get_llm_config") return { active_provider: "test", providers: [{
      id: "test", provider_type: "ollama", base_url: "http://127.0.0.1:11434", model: "saved-model",
    }] };
    return new Promise(() => {});
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    await act(async () => vi.dynamicImportSettled());
    expect(host.querySelector("[data-onboarding-id=provider-setup]")).not.toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-button"]')!.click());
    await act(async () => vi.dynamicImportSettled());
    expect(host.querySelector('[data-testid="test-settings-panel"]')).not.toBeNull();
    expect(host.querySelector("[data-onboarding-id=provider-setup]")).toBeNull();
    expect(JSON.parse(localStorage.getItem("kokoro_onboarding_draft")!).dismissed).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("shows a dismissible in-app notice when a Telegram settings write has a stale revision", async () => {
  const save = vi.fn().mockRejectedValue({ code: "BotConfigConflict", message: "Settings changed" });
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "save_telegram_config") return save(args);
    if (command === "list_characters" || command === "list_character_templates") return [];
    if (command === "get_committed_character_runtime" || command === "get_user_profile_settings") return null;
    return new Promise(() => {});
  });
  const nativeAlert = vi.spyOn(window, "alert").mockImplementation(() => undefined);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    await act(async () => {
      document.dispatchEvent(new CustomEvent("kokoro:mod-action", {
        detail: { action: "save_telegram_config", data: { revision: 17, config: { enabled: false } } },
      }));
    });
    expect(save).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 17, config: { enabled: false } });
    const dialog = document.querySelector<HTMLDialogElement>(".kokoro-action-dialog[open]");
    expect(dialog?.textContent).toContain("bot.config_conflict.stale");
    expect(dialog?.getAttribute("aria-describedby")).toBeTruthy();
    await act(async () => document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    ));
    expect(document.querySelector(".kokoro-action-dialog[open]")).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
    expect(nativeAlert).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    nativeAlert.mockRestore();
  }
});

it("allows a startup character's local TTS offer to be dismissed before its runtime is ready", async () => {
  const profile = { id: "test-character", name: "Test character", persona: "", user_nickname: "",
    source_format: "manual", created_at: 1, updated_at: 1 };
  const runtime = {
    character_id: profile.id, character_name: profile.name, user_name: "", system_prompt: "",
    response_language: "en", proactive_enabled: false, current_conversation_id: "test-conversation",
    live2d_model: null, background: null, cue_profile: null,
    tts: { mode: "local_preset_confirmation", provider_id: null, provider_type: "gpt_sovits",
      local_preset: "gpt-sovits-loopback", endpoint: "http://127.0.0.1:9880", voice: null,
      speed: 1, pitch: 1, requires_save_confirmation: true },
  };
  const prepared = { revision: 1, nonce: "test-nonce", character_updated_at: 1, previous_committed: null,
    resolved_runtime: runtime, prompt: { character_name: profile.name, user_name: "", persona: "", example_dialogue: "" },
    target_conversation_id: "test-conversation", greeting_action: "none",
    recommendations: { vision: null, memory: null, mcp_servers: [], bot_platforms: [] } };
  const fallback = { ...prepared, revision: 2, resolved_runtime: { ...runtime,
    tts: { ...runtime.tts, mode: "text_only", local_preset: null, endpoint: null, requires_save_confirmation: false } } };
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true } as Response);
  const nativeAlert = vi.spyOn(window, "alert").mockImplementation(() => undefined);
  const nativeConfirm = vi.spyOn(window, "confirm").mockImplementation(() => false);
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    switch (command) {
      case "list_characters": return [profile];
      case "list_character_templates": return [];
      case "get_committed_character_runtime":
      case "get_user_profile_settings": return null;
      case "get_chat_view": return emptyChatView;
      case "prepare_character_activation":
        return args && "allowLocalPreset" in args && args.allowLocalPreset === false ? fallback : prepared;
      case "commit_character_activation": return { revision: 2, runtime: fallback.resolved_runtime,
        target_conversation_id: "test-conversation" };
      default: return new Promise(() => {});
    }
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const dialog = () => document.querySelector<HTMLDialogElement>(".kokoro-action-dialog[open]");
  try {
    await act(async () => root.render(<App />));
    expect(dialog()?.textContent).toContain("characterCatalog.ttsProbe.available");
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:9880", { method: "GET" });
    expect(vi.mocked(invoke).mock.calls.map(([name]) => name)).not.toContain("commit_character_activation");
    await act(async () => dialog()?.querySelector("form")?.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    ));
    expect(dialog()?.textContent).toContain("characterCatalog.ttsProbe.confirm");
    await act(async () => dialog()?.querySelector<HTMLButtonElement>('button[type="button"]')?.click());
    expect(dialog()).toBeNull();
    const commands = vi.mocked(invoke).mock.calls.map(([name]) => name);
    expect(commands).not.toContain("save_tts_config");
    expect(commands).toContain("commit_character_activation");
    expect(nativeAlert).not.toHaveBeenCalled();
    expect(nativeConfirm).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    fetchMock.mockRestore();
    nativeAlert.mockRestore();
    nativeConfirm.mockRestore();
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

it("retries startup activation after a transient catalog failure", async () => {
  let failed = false;
  vi.mocked(invoke).mockImplementation(async command => {
    switch (command) {
      case "get_user_profile_settings":
      case "get_committed_character_runtime": return null;
      case "list_character_templates": return [];
      case "list_characters":
        if (!failed) { failed = true; throw new Error("Catalog unavailable"); }
        return [{ id: "kokoro", name: "Kokoro", created_at: 1, updated_at: 1, persona: "Hello" }];
      case "get_chat_view": return emptyChatView;
      case "prepare_character_activation": throw new Error("Activation unavailable");
      default: return new Promise(() => {});
    }
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<StrictMode><App /></StrictMode>));
    expect(host.textContent).toContain("Catalog unavailable");
    const retry = host.querySelector<HTMLButtonElement>('[role="alert"] button');
    await act(async () => retry!.click());
    expect(host.textContent).toContain("Activation unavailable");
    expect(host.querySelector('[role="alert"] button')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});
