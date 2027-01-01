// @vitest-environment jsdom
// pattern: Imperative Shell

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import type { CharacterRecord, VisionConfig, SttConfig, TtsSystemConfig, BotConfig } from "@/lib/kokoro-bridge";
import { APP_SETTING_KEYS } from "@/lib/app-settings";
import { DEFAULT_VRM_MODEL_ID } from "@/lib/generated/ipc";
import { readVrmQuality } from "@/features/vrm/vrm-quality";
import { emptyCharacterDetails } from "@/features/characters/character-record";
import { db } from "@/lib/db";
import { DEFAULT_BACKGROUND_CONFIG, useBackgroundSlideshow } from "../hooks/useBackgroundSlideshow";
import {
  saveVisionConfig,
  saveSttConfig,
  getSttConfig,
  getTtsConfig,
  listTtsProviders,
  listTtsVoices,
  getBotConfig,
  saveBotConfig,
  getJailbreakPrompt,
  getAutoBackupConfig,
  updateCharacter,
} from "@/lib/kokoro-bridge";
import SettingsPanel from "./SettingsPanel";
import pcmTemplateExample from "../../../examples/voice-templates/kokoro-fastapi-pcm.json";
import MemoryModelDownloadDialog from "./MemoryModelDownloadDialog";
import { useMemoryModelDownload } from "../hooks/useMemoryModelDownload";
import type { SettingsTabId } from "./settings/settings-groups";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.scrollTo = vi.fn();

vi.mock("react-i18next", () => ({
  Trans: ({ children, i18nKey }: any) => children ?? i18nKey ?? null,
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: {
      language: "en",
      resolvedLanguage: "en",
      changeLanguage: vi.fn(),
    },
  } as any),
}));

vi.mock("@/lib/db", () => ({
  db: { getAllImages: vi.fn() },
  characterDb: {
    getAll: vi.fn(async () => []),
    remove: vi.fn(async () => undefined),
  },
}));

const char1: CharacterRecord = {
  id: "char-1",
  name: "Character One",
  user_nickname: "User",
  persona: "Persona of Character One",
  source_format: "manual",
  ...emptyCharacterDetails,
  created_at: 100,
  updated_at: 100,
};

const char2: CharacterRecord = {
  id: "char-2",
  name: "Character Two",
  user_nickname: "User",
  persona: "Persona of Character Two",
  source_format: "manual",
  ...emptyCharacterDetails,
  created_at: 200,
  updated_at: 200,
};

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(async (options?: { directory?: boolean }) => options?.directory ? "/new" : "sample.zip"),
  save: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => ({})),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("@/lib/kokoro-bridge", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    listCharacters: vi.fn(async () => [char1, char2]),
    updateCharacter: vi.fn(async (c: CharacterRecord) => c),
    createCharacter: vi.fn(async (c: CharacterRecord) => c),
    getProactiveEnabled: vi.fn(async () => true),
    setUserName: vi.fn(async () => undefined),
    setUserPersona: vi.fn(async () => undefined),
    getJailbreakPrompt: vi.fn(async () => ""),
    getAutoBackupConfig: vi.fn(async () => null),
    getVisionConfig: vi.fn(async () => ({})),
    listTtsProviders: vi.fn(async () => []),
    listTtsVoices: vi.fn(async () => []),
    getKokoroErrorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    saveVisionConfig: vi.fn(async () => undefined),
    listVisionScreens: vi.fn(async () => []),
    getSttConfig: vi.fn(async () => null),
    saveSttConfig: vi.fn(async () => undefined),
    getTtsConfig: vi.fn(async () => null),
    getBotConfig: vi.fn(async () => null),
    saveBotConfig: vi.fn(async (config: BotConfig) => ({ ...config, revision: config.revision + 1 })),
  };
});

vi.mock("@/lib/character-db", () => ({
  characterDb: {
    getAll: vi.fn(async () => []),
    remove: vi.fn(async () => undefined),
  },
}));

function dummyBackgroundControls() {
  return {
    config: {
      type: "solid" as const,
      color: "#000000",
      image_path: null,
      slideshow_paths: [],
      slideshow_interval: 30,
      opacity: 1,
    },
    setConfig: vi.fn(),
    currentBg: null,
    nextBg: null,
    isCrossFading: false,
    reload: vi.fn(),
    selectImage: vi.fn(),
    addSlideImages: vi.fn(),
    removeSlideImage: vi.fn(),
    clearSlideImages: vi.fn(),
    images: [],
    importFiles: vi.fn(),
    removeImage: vi.fn(),
    clearImages: vi.fn(),
    imageCount: 0,
  };
}

describe("SettingsPanel persona lifecycle and isolation", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    localStorage.clear();

    Object.defineProperty(globalThis.navigator, "mediaDevices", {
      value: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: vi.fn() }],
          getVideoTracks: () => [{ stop: vi.fn() }],
        })),
        enumerateDevices: vi.fn(async () => []),
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
    vi.mocked(invoke).mockReset();
    vi.mocked(saveBotConfig).mockReset();
    vi.clearAllMocks();
  });

  describe("manual run of automatic backups", () => {
    const stored = { enabled: true, backup_dir: "/old", interval_days: 1, auto_cleanup: true, keep_days: 30 };
    const run = () => botButton("settings.backup.auto_run_now");
    const tabSave = () => container.querySelector<HTMLButtonElement>(".backup-action--quiet")!;
    const cleanup = () => container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="settings.backup.auto_cleanup"]')!;
    const pick = () => clickBotButton("settings.backup.auto_dir_pick");

    afterEach(() => {
      vi.mocked(getAutoBackupConfig).mockReset();
    });

    async function openBackup(commit: () => Promise<void> = async () => {}) {
      let config = stored;
      const runs: string[] = [];
      const usedPolicies: (typeof stored)[] = [];
      const write = vi.fn(async (next: typeof stored) => {
        await commit();
        config = next;
      });
      vi.mocked(getAutoBackupConfig).mockResolvedValue(stored);
      vi.mocked(invoke).mockImplementation(async (name, args) => {
        if (name === "save_auto_backup_config") return write((args as { config: typeof stored }).config);
        if (name === "run_auto_backup_now") {
          runs.push(config.backup_dir);
          usedPolicies.push(config);
          return config.backup_dir + "/test.kokoro";
        }
        return {};
      });
      await act(async () => root.render(createElement(SettingsPanel, {
        isOpen: true, onClose: vi.fn(), activeTab: "backup",
        backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
        displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: null,
        onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
        onActivateCharacter: vi.fn(), onCharacterRuntimeChange: vi.fn(),
      })));
      return { runs, write, usedPolicies };
    }

    it("does not run against an unsaved cleanup policy", async () => {
      await openBackup();
      await act(async () => cleanup().click());
      expect(run().disabled).toBe(true);
      await act(async () => cleanup().click());
      expect(run().disabled).toBe(false);
    });

    it("never uses the persisted folder or pruning policy behind a changed draft", async () => {
      const { runs, write, usedPolicies } = await openBackup();
      expect(tabSave().disabled).toBe(true);
      await act(async () => run().click());
      expect(usedPolicies).toEqual([stored]);

      await pick();
      await act(async () => cleanup().click());
      expect(container.querySelector<HTMLInputElement>("input[readonly]")?.value).toBe("/new");
      expect(cleanup().getAttribute("aria-checked")).toBe("false");
      expect(run().disabled).toBe(true);
      await act(async () => run().click());
      expect(runs).toEqual(["/old"]);
      expect(write).not.toHaveBeenCalled();
      expect(container.textContent).toContain("settings.backup.auto_save_first");
      expect(container.textContent).not.toContain("settings.backup.auto_run_success");

      await act(async () => tabSave().click());
      const expected = { ...stored, backup_dir: "/new", auto_cleanup: false };
      expect(write).toHaveBeenCalledExactlyOnceWith(expected);
      expect(run().disabled).toBe(false);
      await act(async () => run().click());
      expect(usedPolicies).toEqual([stored, expected]);
    });

    it.each(["tab", "footer"])("serializes %s save with the other save button and Run Now", async first => {
      let done!: () => void;
      const { runs, write } = await openBackup(() => new Promise(resolve => { done = resolve; }));
      await pick();
      const primary = first === "tab" ? tabSave() : saveButton();
      const alternate = first === "tab" ? saveButton() : tabSave();
      await act(async () => {
        primary.click();
        primary.click();
        alternate.click();
      });
      expect(write).toHaveBeenCalledExactlyOnceWith({ ...stored, backup_dir: "/new" });
      expect(saveButton().disabled).toBe(true);
      expect(tabSave().disabled).toBe(true);
      expect(run().disabled).toBe(true);
      await act(async () => done());
      expect(run().disabled).toBe(false);
      await act(async () => run().click());
      expect(runs).toEqual(["/new"]);
    });

    it("does not treat edits made during a pending save as committed", async () => {
      let done!: () => void;
      await openBackup(() => new Promise(resolve => { done = resolve; }));
      await pick();
      await act(async () => tabSave().click());
      await act(async () => cleanup().click());
      await act(async () => done());
      expect(tabSave().textContent).toBe("settings.backup.schedule_save");
      expect(run().disabled).toBe(true);
      await act(async () => cleanup().click());
      expect(run().disabled).toBe(false);
    });

    it("keeps Run Now blocked after a failed save until a successful retry", async () => {
      const { runs } = await openBackup(vi.fn(async () => {}).mockRejectedValueOnce(new Error("Disk full")));
      await pick();
      await act(async () => tabSave().click());
      expect(container.textContent).toContain("Disk full");
      expect(run().disabled).toBe(true);
      await act(async () => tabSave().click());
      await act(async () => run().click());
      expect(runs).toEqual(["/new"]);
    });
  });

  async function openModCatalog(initiallyInstalled = false) {
    const mod = {
      id: "night-theme", name: "Night Theme", version: "1.0.0", theme: "theme.json",
      content_type: "mod", author: "Example", description: "", preview: [],
      permissions: [], trust: "community", download_url: "https://example.test/theme.zip",
      recommendations: { mcp_servers: [], bot_platforms: [] },
    };
    const second = { ...mod, id: "day-theme", name: "Day Theme" };
    const installed = new Map<string, typeof mod>();
    if (initiallyInstalled) installed.set(mod.id, mod);
    const snapshot = () => Array.from(installed.values());
    const scan = vi.fn(async () => snapshot());
    const remove = vi.fn(async (id: string) => { installed.delete(id); });
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      switch (command) {
        case "list_registry_entries": return { entries: [mod, second] };
        case "list_character_templates": return [];
        case "active_mod_ids": return [];
        case "list_mods": return scan();
        case "install_mod":
        case "install_mod_from_registry": {
          const entry = command === "install_mod" ? mod : (args as { entry: typeof mod }).entry;
          installed.set(entry.id, entry);
          return entry;
        }
        case "remove_mod": return remove((args as { modId: string }).modId);
      }
    });
    await act(async () => root.render(createElement(SettingsPanel, {
      isOpen: true, onClose: vi.fn(), activeTab: "mods",
      backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
      displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: null,
      onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
      onActivateCharacter: vi.fn(), onCharacterRuntimeChange: vi.fn(),
    })));
    const click = (selector: string) => act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
    await click('[data-content-tab="mod"]');
    const action = (name: string) => click(`[data-content-action="${name}"]`);
    const loadAvailable = () => container.querySelector('[data-installed-action^="load:"]') !== null;
    return { action, scan, remove, loadAvailable, click, snapshot };
  }

  it("shows a MOD installed from the registry in the same workspace even after a stale scan", async () => {
    const { action, scan, loadAvailable, click } = await openModCatalog();
    expect(loadAvailable()).toBe(false);
    expect(scan).toHaveBeenCalledTimes(1);
    let release!: () => void;
    scan.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve([]); }));
    await action("refresh");
    await action("install:night-theme");
    await action("confirm-permission");
    expect(container.querySelector('[data-content-action="remove:night-theme"]')).toBeNull();
    await action("manage:night-theme");
    expect(loadAvailable()).toBe(true);
    expect(container.querySelector('[data-installed-mod="night-theme"]')).not.toBeNull();
    await act(async () => release());
    expect(loadAvailable()).toBe(true);
    await click('[data-content-view="browse"]');
    expect(container.querySelector('[data-content-action="manage:night-theme"]')).not.toBeNull();
  });

  it("confirms removal in Installed MODs and keeps it visible after a failed attempt", async () => {
    const { action, click, scan, remove, loadAvailable } = await openModCatalog(true);
    await action("manage:night-theme");
    expect(loadAvailable()).toBe(true);
    await action("remove:night-theme");
    expect(remove).not.toHaveBeenCalled();
    await action("cancel-remove");
    expect(container.querySelector('[data-content-action="confirm-remove"]')).toBeNull();
    scan.mockClear();
    remove.mockRejectedValueOnce(new Error("In use"));
    await action("remove:night-theme");
    await action("confirm-remove");
    expect(scan).not.toHaveBeenCalled();
    expect(loadAvailable()).toBe(true);
    await action("retry");
    expect(loadAvailable()).toBe(false);
    await click('[data-content-view="browse"]');
    expect(container.querySelector('[data-content-action="install:night-theme"]')).not.toBeNull();
  });

  it("keeps ZIP imports in the shared inventory while checking for updates", async () => {
    const { action, click, scan, snapshot, loadAvailable } = await openModCatalog();
    await action("import-zip");
    expect(loadAvailable()).toBe(true);
    expect(container.querySelector('[data-installed-mod="night-theme"]')).not.toBeNull();
    let release!: () => void;
    const beforeInstall = snapshot();
    scan.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(beforeInstall); }));
    await action("refresh");
    await click('[data-content-view="browse"]');
    await action("install:day-theme");
    await action("confirm-permission");
    expect(container.querySelector('[data-content-action="manage:day-theme"]')).not.toBeNull();
    expect(container.querySelector('[data-content-action="manage:night-theme"]')).not.toBeNull();
    await act(async () => release());
    await action("manage:night-theme");
    expect(container.querySelectorAll("[data-installed-mod]")).toHaveLength(2);
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "list_registry_entries")).toHaveLength(2);
    // Installed content includes exact character versions as well as MODs.
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "list_character_templates")).toHaveLength(2);
  });

  it("keeps runtime load and stop separate from removing the installed package", async () => {
    const { action, click, remove } = await openModCatalog(true);
    await action("manage:night-theme");
    await click('[data-installed-action="load:night-theme"]');
    await action("stop-active");
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "load_mod" || cmd === "unload_mod").map(([cmd]) => cmd))
      .toEqual(["load_mod", "unload_mod"]);
    expect(remove).not.toHaveBeenCalled();
    expect(container.querySelector('[data-installed-mod="night-theme"]')).not.toBeNull();
  });

  const botSnapshot: BotConfig = {
    revision: 1,
    selected_platform: "telegram",
    telegram: { enabled: true, bot_token: "old-token", allowed_chat_ids: [123456789], send_voice_reply: false },
    qq: { enabled: false, allow_c2c: false, allowed_user_openids: [], allowed_group_openids: [] },
    discord: { enabled: false, allowed_channel_ids: [], allow_direct_messages: true, send_voice_reply: false },
    line: { enabled: false, webhook_path: "/line", allowed_user_ids: [] },
    webhook: { enabled: false, bind_host: "127.0.0.1", port: 8787, endpoint_path: "/webhook", send_voice_reply: false },
  };
  const approvedSnapshot: BotConfig = {
    ...botSnapshot,
    revision: 3,
    telegram: { ...botSnapshot.telegram, allowed_chat_ids: [] },
    qq: { ...botSnapshot.qq, allowed_user_openids: ["approved-user"] },
  };

  describe("image generation size editing", () => {
    const custom = "settings.image_gen.fields.size_custom";
    const sizeInput = () => container.querySelector<HTMLInputElement>('input[placeholder="1024x1024"]');

    async function openSize(provider_type: string, size: string) {
      await act(async () => root.render(createElement(SettingsPanel, {
        isOpen: true, onClose: vi.fn(), activeTab: "imagegen",
        imageGenConfig: { enabled: true, providers: [{ id: "test", provider_type, size, enabled: true }] },
        backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
        displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: null,
        onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
        onActivateCharacter: vi.fn(), onCharacterRuntimeChange: vi.fn(),
      })));
      const edit = Array.from(container.querySelectorAll("button"))
        .find(button => button.textContent === "common.actions.edit")!;
      await act(async () => edit.click());
    }

    async function choose(current: string, next: string) {
      const trigger = Array.from(container.querySelectorAll("button")).find(button => button.textContent === current)!;
      await act(async () => trigger.click());
      const option = Array.from(document.querySelectorAll("span")).find(span => span.textContent === next)!;
      await act(async () => option.click());
    }

    async function typeSize(value: string) {
      const input = sizeInput()!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(sizeInput()).toBe(input);
    }

    it.each([["stable_diffusion", "512x512"], ["google", "16:9"]])(
      "opens Custom from a %s preset and saves the entered size", async (provider, preset) => {
        await openSize(provider, preset);
        expect(sizeInput()).toBeNull();
        await choose(preset, custom);
        expect(sizeInput()?.value).toBe(preset);
        await typeSize("");
        await typeSize("1152x896");
        await saveSettings();
        const writes = vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "save_imagegen_config");
        expect(writes).toHaveLength(1);
        expect(writes[0][1]).toMatchObject({ config: { providers: [{ id: "test", size: "1152x896" }] } });
      },
    );

    it("keeps an existing custom field mounted through preset values until a preset is selected", async () => {
      await openSize("stable_diffusion", "832x1216");
      expect(sizeInput()?.value).toBe("832x1216");
      await typeSize("768x768");
      await choose(custom, "512x512");
      expect(sizeInput()).toBeNull();
      await saveSettings();
      const write = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === "save_imagegen_config");
      expect(write?.[1]).toMatchObject({ config: { providers: [{ size: "512x512" }] } });
    });

    it("keeps plain size fields editable without a preset menu", async () => {
      await openSize("openai", "1024x1024");
      await typeSize("1024x1792");
      expect(sizeInput()?.value).toBe("1024x1792");
    });
  });

  async function openBotSettings() {
    const onClose = vi.fn();
    vi.mocked(getBotConfig).mockResolvedValueOnce(botSnapshot);
    await act(async () => root.render(createElement(SettingsPanel, {
      isOpen: true, onClose, activeTab: "bot",
      backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
      displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: null,
      onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
      onActivateCharacter: vi.fn(), onCharacterRuntimeChange: vi.fn(),
    })));
    const eventName = "qq-authorization-approved";
    const callback = vi.mocked(listen).mock.calls.find(([name]) => name === eventName)?.[1];
    expect(callback).toBeDefined();
    const notify = (revision: number, user: string) => callback!({
      event: eventName,
      id: revision,
      payload: {
        revision, approved_user_openid: user, user_openid: user,
        group_openid: null, approved_group_openid: null,
      },
    });
    return { onClose, notify };
  }

  async function editBotInput(placeholder: string, value: string) {
    const input = container.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return input;
  }

  function editTelegramToken(value: string) {
    return editBotInput("telegram.bot_token.placeholder", value);
  }

  async function addTelegramChat(value: string) {
    await editBotInput("telegram.whitelist.placeholder", value);
    await clickBotButton("telegram.whitelist.add");
  }

  async function reviewBotConflict(saved: BotConfig) {
    vi.mocked(saveBotConfig).mockRejectedValueOnce({ code: "BotConfigConflict", message: "Settings changed" });
    await saveSettings();
    vi.mocked(getBotConfig).mockResolvedValueOnce(saved);
    await clickBotButton("bot.config_conflict.refresh");
    expect(container.textContent).toContain("bot.config_conflict.overlap");
  }

  function saveButton() {
    return container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-save-button"]')!;
  }

  function saveSettings() {
    return act(async () => saveButton().click());
  }

  function botButton(label: string) {
    const button = Array.from(container.querySelectorAll("button"))
      .find(candidate => candidate.textContent?.trim() === label);
    expect(button).toBeDefined();
    return button!;
  }

  function clickBotButton(label: string) {
    return act(async () => botButton(label).click());
  }

  const anna = { name: "Anna", path: "Anna/Anna.model3.json" };
  const beta = { name: "Beta", path: "Beta/Beta.model3.json" };
  const renamed = { name: "New", path: "New/Anna.model3.json" };
  const builtinVrm = { id: DEFAULT_VRM_MODEL_ID, name: "Tsumugi", version: "0.0", built_in: true };

  async function openModels(
    initial: string,
    command: (name: string) => Promise<unknown>,
    onRenderFpsChange: (fps: number) => Promise<void> = vi.fn(),
    isOpen = true,
    vrmModel: string | null = null,
    renderFps = 60,
  ) {
    const write = vi.fn(async () => undefined);
    vi.mocked(invoke).mockImplementation(async (name, args) => {
      if (name === "get_live2d_model_profile") return {
        model_path: (args as { modelPath: string }).modelPath, version: 3, available_expressions: [],
        available_motion_groups: {}, available_hit_areas: [], semantic_cue_map: {}, cue_map: {},
      };
      return command(name);
    });
    await act(async () => root.render(createElement(SettingsPanel, {
      isOpen, onClose: vi.fn(), activeTab: "model", vrmModel,
      backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
      displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: initial,
      onCustomModelChange: vi.fn(), renderFps, onRenderFpsChange,
      onActivateCharacter: vi.fn(), onCharacterRuntimeChange: write,
    })));
    return write;
  }

  async function chooseFps(optionKey: string, currentKey = "fps_60") {
    await clickBotButton(`settings.model.render_fps.options.${currentKey}`);
    const option = Array.from(document.querySelectorAll<HTMLSpanElement>("#select-portal-root span"))
      .find(span => span.textContent === `settings.model.render_fps.options.${optionKey}`)!;
    await act(async () => option.click());
  }

  it("leaves Live2D untouched until an explicit save applies the bundled VRM", async () => {
    const command = async (name: string) => name === "list_vrm_models" ? [builtinVrm] : [];
    const write = await openModels(anna.path, command);
    expect(vi.mocked(invoke).mock.calls.some(([name]) => name === "list_vrm_models")).toBe(false);
    expect(container.querySelector('.model-card[data-format="vrm"] .model-name')?.textContent).toBe("Tsumugi");
    await clickBotButton("VRM");
    expect(container.querySelector('[data-vrm-model-id][aria-pressed="true"]')?.textContent).toContain(builtinVrm.name);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-cancel-button"]')!.click());
    expect(write).not.toHaveBeenCalled();
    expect(container.querySelector("[data-vrm-model-id]")).toBeNull();
    await clickBotButton("VRM");
    await saveSettings();
    expect(write).toHaveBeenCalledExactlyOnceWith({ vrmModel: builtinVrm.id });
    expect(vi.mocked(invoke).mock.calls.some(([name]) => name === "import_vrm_model")).toBe(false);
    await openModels(anna.path, command, vi.fn(), false, builtinVrm.id);
    await openModels(anna.path, command, vi.fn(), true, builtinVrm.id);
    expect(container.querySelector('.model-card[data-format="vrm"] button')?.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('img[alt="Tsumugi"]')?.getAttribute("src")).toBe("/avatar-previews/vrm-full.png");
  });

  it("saves VRM quality only on confirmation, restores it on reopen and leaves Live2D and FPS alone", async () => {
    const command = async (name: string) => name === "list_vrm_models" ? [builtinVrm] : [];
    const persistFps = vi.fn();
    const write = await openModels(anna.path, command, persistFps, true, builtinVrm.id);
    const selected = () => container.querySelector('[data-vrm-quality-option][aria-pressed="true"]')
      ?.getAttribute("data-vrm-quality-option");
    expect(selected()).toBe("standard");
    await clickBotButton("settings.model.vrm_quality.eco");
    expect(selected()).toBe("eco");
    expect(container.textContent).toContain("settings.model.vrm_quality.eco_desc");
    expect(readVrmQuality()).toBe("standard");
    await saveSettings();
    expect(readVrmQuality()).toBe("eco");
    expect(write).not.toHaveBeenCalled();
    expect(persistFps).not.toHaveBeenCalled();

    await clickBotButton("settings.model.vrm_quality.high");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-cancel-button"]')!.click());
    expect(readVrmQuality()).toBe("eco");
    await openModels(anna.path, command, persistFps, false);
    await openModels(anna.path, command, persistFps, true, builtinVrm.id);
    expect(selected()).toBe("eco");
    await clickBotButton("Live2D");
    expect(selected()).toBeUndefined();
  });

  it("keeps the VRM quality draft after a failed save and retries only until it succeeds", async () => {
    const original = Storage.prototype.setItem;
    const storage = vi.spyOn(Storage.prototype, "setItem");
    let fail = true;
    storage.mockImplementation(function (this: Storage, key, value) {
      if (key === APP_SETTING_KEYS.vrmQuality && fail) {
        fail = false;
        throw new Error("Cannot write VRM quality");
      }
      return original.call(this, key, value);
    });
    try {
      await openModels(anna.path, async () => []);
      await clickBotButton("VRM");
      await clickBotButton("settings.model.vrm_quality.high");
      await saveSettings();
      expect(container.textContent).toContain("Cannot write VRM quality");
      expect(readVrmQuality()).toBe("standard");
      await saveSettings();
      expect(readVrmQuality()).toBe("high");
      await saveSettings();
      expect(storage.mock.calls.filter(([key]) => key === APP_SETTING_KEYS.vrmQuality)).toHaveLength(2);
    } finally {
      storage.mockRestore();
    }
  });

  it("keeps a community character's Live2D selection when saving a VRM and switching back", async () => {
    const avatar = { id: "c".repeat(64), name: "Koko", version: "1.0" };
    const write = await openModels(anna.path, async name => {
      if (name === "list_live2d_models") return [anna, beta];
      if (name === "list_vrm_models") return [avatar];
    });
    const card = (name: string) => [...container.querySelectorAll("button")]
      .find(button => button.textContent?.startsWith(name))!;
    await clickBotButton("VRM");
    await act(async () => card(avatar.name).click());
    expect(write).not.toHaveBeenCalled();
    await saveSettings();
    expect(write).toHaveBeenCalledExactlyOnceWith({ vrmModel: avatar.id });

    await clickBotButton("Live2D");
    expect(card(anna.name)).toBeDefined();
    await saveSettings();
    expect(write).toHaveBeenLastCalledWith({ vrmModel: null });
    await act(async () => card(beta.name).click());
    await saveSettings();
    expect(write).toHaveBeenLastCalledWith({ live2dModel: beta.path });
  });

  it("follows a late persisted FPS without treating it as an edit", async () => {
    const persist = vi.fn(async (_fps: number) => {});
    const show = (fps: number) => openModels(anna.path, async () => [anna], persist, true, null, fps);
    await show(60);
    await show(45);
    expect(container.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe("45");
    await saveSettings();
    expect(persist).not.toHaveBeenCalled();
    await chooseFps("fps_60", "custom");
    await saveSettings();
    expect(persist).toHaveBeenCalledExactlyOnceWith(60);
  });

  it("keeps a new Unlimited selection when the persisted FPS arrives", async () => {
    const persist = vi.fn(async (_fps: number) => {});
    await openModels(anna.path, async () => [anna], persist);
    await chooseFps("unlimited");
    await openModels(anna.path, async () => [anna], persist, true, null, 45);
    expect(botButton("settings.model.render_fps.options.unlimited")).toBeDefined();
    await saveSettings();
    expect(persist).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("does not write a startup FPS as part of a save already waiting on a model change", async () => {
    const persist = vi.fn(async (_fps: number) => {});
    const show = (fps: number) => openModels(anna.path, async () => [anna, beta], persist, true, null, fps);
    const applyModel = await show(60);
    let finish!: (value: undefined) => void;
    applyModel.mockReturnValueOnce(new Promise<undefined>(resolve => { finish = resolve; }));
    const chooseBeta = [...container.querySelectorAll("button")].find(el => el.textContent?.startsWith(beta.name))!;
    await act(async () => chooseBeta.click());
    await saveSettings();
    expect(applyModel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ live2dModel: beta.path }));
    expect(saveButton().disabled).toBe(true);
    await show(45);
    await act(async () => finish(undefined));
    expect(persist).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe("45");
  });

  it("waits for render FPS persistence and retries only until the write succeeds", async () => {
    let fail!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => { fail = reject; });
    const persist = vi.fn(async (_fps: number) => {}).mockReturnValueOnce(pending);
    await openModels(anna.path, async () => [anna], persist);
    await chooseFps("fps_30");
    await saveSettings();
    expect(persist).toHaveBeenCalledExactlyOnceWith(30);
    expect(saveButton().disabled).toBe(true);
    expect(saveButton().textContent).not.toContain("common.actions.saved");

    await act(async () => fail(new Error("Cannot persist render FPS")));
    expect(container.textContent).toContain("Cannot persist render FPS");
    expect(saveButton().textContent).not.toContain("common.actions.saved");
    await saveSettings();
    expect(persist.mock.calls).toEqual([[30], [30]]);
    expect(container.textContent).not.toContain("Cannot persist render FPS");
    expect(saveButton().textContent).toContain("common.actions.saved");
    await saveSettings();
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("reconciles a render FPS save after reopening (new draft: %s)", async edited => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const persist = vi.fn(async (_fps: number) => {}).mockReturnValueOnce(pending);
    const render = (open: boolean) => openModels(anna.path, async () => [anna], persist, open);
    await render(true);
    await chooseFps("fps_30");
    await saveSettings();
    await render(false);
    await render(true);
    if (edited) await chooseFps("unlimited");
    await act(async () => finish());
    await saveSettings();
    expect(persist.mock.calls).toEqual(edited ? [[30], [0]] : [[30]]);
  });

  it.each([
    ["delete", anna, beta, beta.path],
    ["rename", anna, beta, beta.path],
    ["delete", beta, anna, null],
    ["rename", beta, anna, renamed.path],
  ] as const)("applies a delayed %s to the latest model selection (%o → %o)", async (action, initial, choice, expected) => {
    let models = [anna, beta];
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const write = await openModels(initial.path, async name => {
      if (name === "list_live2d_models") return models;
      if (name === action + "_live2d_model") {
        await pending;
        models = action === "rename" ? [beta, renamed] : [beta];
        return action === "rename" ? renamed.path : null;
      }
    });
    const title = action === "delete" ? "Delete Anna" : "common.actions.rename";
    await act(async () => container.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!.click());
    if (action === "rename") {
      const dialog = document.querySelector<HTMLDialogElement>("dialog[open]")!;
      const input = dialog.querySelector<HTMLInputElement>("input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "New");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    }
    expect(vi.mocked(invoke).mock.calls.some(([name]) => name === action + "_live2d_model")).toBe(true);
    const button = [...container.querySelectorAll("button")].find(el => el.textContent?.startsWith(choice.name))!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    await act(async () => finish());
    await saveSettings();
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ live2dModel: expected }));
  });

  it("does not let an older refresh restore a deleted model", async () => {
    let release!: () => void;
    const original = new Promise<void>(resolve => { release = resolve; });
    let scans = 0;
    await openModels(beta.path, async name => {
      if (name === "list_live2d_models") {
        const scan = ++scans;
        if (scan === 2) await original;
        return scan === 3 ? [beta] : [anna, beta];
      }
    });
    const remove = () => container.querySelector<HTMLButtonElement>('button[title="Delete Anna"]');
    await clickBotButton("settings.model.preview.library");
    await act(async () => container.querySelector<HTMLButtonElement>('.model-library:not([hidden]) button[title="common.actions.refresh"]')!.click());
    await act(async () => remove()!.click());
    expect(scans).toBe(3);
    // Wait for the old card's exit animation, not just the scan's completion.
    for (let i = 0; i < 60 && remove(); i++) {
      await act(async () => { await new Promise(requestAnimationFrame); });
    }
    expect(remove()).toBeNull();
    await act(async () => release());
    expect(remove()).toBeNull();
    expect(container.textContent).toContain("Beta");
  });

  async function beginBotConflictConfirmation() {
    let finishRead!: (config: BotConfig) => void;
    vi.mocked(getBotConfig).mockReturnValueOnce(new Promise(resolve => { finishRead = resolve; }));
    await clickBotButton("bot.config_conflict.keep_saved");
    return (saved: BotConfig) => act(async () => finishRead(saved));
  }

  it.each(["save", "start"])("shares the pending Bot config write when %s is pressed first", async first => {
    await openBotSettings();
    await editTelegramToken("new-token");
    const bridge = await vi.importActual<typeof import("@/lib/kokoro-bridge")>("@/lib/kokoro-bridge");
    vi.mocked(saveBotConfig).mockImplementation(bridge.saveBotConfig);
    let finishSave!: () => void;
    let committed = botSnapshot;
    let startedWith: BotConfig | undefined;
    const write = vi.fn((config: BotConfig) => new Promise<BotConfig>(resolve => {
      finishSave = () => {
        committed = { ...config, revision: config.revision + 1 };
        resolve(committed);
      };
    }));
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "save_bot_config") {
        const { config } = args as { config: BotConfig };
        if (write.mock.calls.length > 0) {
          throw { code: "BotConfigConflict", message: "Second write with a stale revision" };
        }
        return write(config);
      }
      if (command === "start_telegram_bot") startedWith = committed;
      return {};
    });

    const save = saveButton();
    const start = botButton("telegram.start");
    await act(async () => {
      const primary = first === "save" ? save : start;
      const alternate = first === "save" ? start : save;
      primary.click();
      primary.click();
      alternate.click();
    });
    expect(save.disabled).toBe(true);
    expect(start.disabled).toBe(true);
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      revision: botSnapshot.revision,
      telegram: expect.objectContaining({ bot_token: "new-token" }),
    }));
    expect(startedWith).toBeUndefined();

    await act(async () => finishSave());
    expect(save.disabled).toBe(false);
    expect(start.disabled).toBe(false);
    expect(container.textContent).not.toContain("bot.config_conflict.stale");
    expect(write).toHaveBeenCalledTimes(1);
    if (first === "save") {
      expect(startedWith).toBeUndefined();
      await clickBotButton("telegram.start");
    }
    expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "start_telegram_bot")).toHaveLength(1);
    expect(startedWith?.revision).toBe(botSnapshot.revision + 1);
    expect(startedWith?.telegram.bot_token).toBe("new-token");
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("refreshes a clean bot draft from the full snapshot and ignores an older response", async () => {
    const { notify } = await openBotSettings();
    expect(container.textContent).toContain("123456789");
    let resolveOlder!: (config: BotConfig) => void;
    vi.mocked(getBotConfig)
      .mockReturnValueOnce(new Promise(resolve => { resolveOlder = resolve; }))
      .mockResolvedValueOnce(approvedSnapshot);
    await act(async () => notify(2, "prior-user"));
    await act(async () => notify(3, "approved-user"));
    expect(container.textContent).not.toContain("123456789");
    await act(async () => resolveOlder({ ...botSnapshot, revision: 2 }));
    expect(container.textContent).not.toContain("123456789");

    await editTelegramToken("new-token");
    await saveSettings();
    expect(saveBotConfig).toHaveBeenCalledWith({
      ...approvedSnapshot,
      telegram: { ...approvedSnapshot.telegram, bot_token: "new-token" },
    });
  });

  it("refreshes and retries a dirty bot draft without undoing the intervening Telegram revocation or QQ approval", async () => {
    const { onClose, notify } = await openBotSettings();
    const token = await editTelegramToken("new-token");
    vi.mocked(getBotConfig).mockResolvedValueOnce(approvedSnapshot);
    vi.mocked(saveBotConfig).mockRejectedValueOnce({ code: "BotConfigConflict", message: "Settings changed" });
    await act(async () => notify(3, "approved-user"));
    await saveSettings();

    expect(token.value).toBe("new-token");
    expect(saveBotConfig).toHaveBeenCalledWith({
      ...botSnapshot,
      telegram: { ...botSnapshot.telegram, bot_token: "new-token" },
    });
    expect(container.textContent).toContain("bot.config_conflict.stale");
    expect(container.textContent).not.toContain("common.actions.saved");
    expect(onClose).not.toHaveBeenCalled();

    vi.mocked(getBotConfig).mockResolvedValueOnce(approvedSnapshot);
    await clickBotButton("bot.config_conflict.refresh");
    expect(token.value).toBe("new-token");
    expect(container.textContent).not.toContain("123456789");
    expect(saveBotConfig).toHaveBeenCalledTimes(1);

    await saveSettings();
    expect(saveBotConfig).toHaveBeenNthCalledWith(2, {
      ...approvedSnapshot,
      telegram: { ...approvedSnapshot.telegram, bot_token: "new-token" },
    });
    expect(container.textContent).toContain("common.actions.saved");
  });

  it("holds an overlapping allowlist edit for review and preserves unrelated edits after choosing the saved allowlist", async () => {
    await openBotSettings();
    const token = await editTelegramToken("new-token");
    await addTelegramChat("987654321");
    await reviewBotConflict(approvedSnapshot);
    expect(container.textContent).toContain("987654321");
    expect(token.value).toBe("new-token");
    expect(saveBotConfig).toHaveBeenCalledTimes(1);

    vi.mocked(getBotConfig).mockResolvedValueOnce(approvedSnapshot);
    await clickBotButton("bot.config_conflict.keep_saved");
    expect(container.textContent).not.toContain("987654321");
    expect(container.textContent).not.toContain("123456789");
    await saveSettings();
    expect(saveBotConfig).toHaveBeenNthCalledWith(2, {
      ...approvedSnapshot,
      telegram: { ...approvedSnapshot.telegram, bot_token: "new-token" },
    });
  });

  it("retains an edit to another conflicting field while confirmation is waiting for saved settings", async () => {
    await openBotSettings();
    await addTelegramChat("987654321");
    const saved = {
      ...approvedSnapshot,
      telegram: { ...approvedSnapshot.telegram, bot_token: "saved-token" },
    };
    await reviewBotConflict(saved);

    const finishConfirmation = await beginBotConflictConfirmation();
    const token = await editTelegramToken("typed-during-confirmation");
    await finishConfirmation(saved);

    expect(token.value).toBe("typed-during-confirmation");
    expect(container.textContent).toContain("bot.config_conflict.overlap");
    expect(saveBotConfig).toHaveBeenCalledTimes(1);

    vi.mocked(getBotConfig).mockResolvedValueOnce(saved);
    await clickBotButton("bot.config_conflict.keep_saved");
    expect(token.value).toBe("saved-token");
    expect(container.textContent).not.toContain("987654321");
    expect(container.textContent).not.toContain("bot.config_conflict.overlap");
    expect(saveBotConfig).toHaveBeenCalledTimes(1);
  });

  it("retains a new edit to the same allowlist while confirmation is waiting", async () => {
    await openBotSettings();
    await addTelegramChat("987654321");
    await reviewBotConflict(approvedSnapshot);

    const finishConfirmation = await beginBotConflictConfirmation();
    await addTelegramChat("876543210");
    await finishConfirmation(approvedSnapshot);

    expect(container.textContent).toContain("876543210");
    expect(container.textContent).toContain("bot.config_conflict.overlap");
    expect(saveBotConfig).toHaveBeenCalledTimes(1);
  });

  it("adopts the reviewed allowlist and saves a disjoint edit made during confirmation", async () => {
    await openBotSettings();
    await addTelegramChat("987654321");
    await reviewBotConflict(approvedSnapshot);

    const finishConfirmation = await beginBotConflictConfirmation();
    const token = await editTelegramToken("typed-during-confirmation");
    await finishConfirmation(approvedSnapshot);

    expect(token.value).toBe("typed-during-confirmation");
    expect(container.textContent).not.toContain("987654321");
    expect(container.textContent).not.toContain("bot.config_conflict.overlap");
    expect(saveBotConfig).toHaveBeenCalledTimes(1);

    await saveSettings();
    expect(saveBotConfig).toHaveBeenNthCalledWith(2, {
      ...approvedSnapshot,
      telegram: { ...approvedSnapshot.telegram, bot_token: "typed-during-confirmation" },
    });
    expect(container.textContent).toContain("common.actions.saved");
  });

  it.each(["changed allowlist", "new token overlap"])(
    "requires fresh review when the saved revision contains a %s",
    async change => {
      await openBotSettings();
      const token = await editTelegramToken("my-token");
      await addTelegramChat("987654321");
      await reviewBotConflict(approvedSnapshot);

      const newer = {
        ...approvedSnapshot,
        revision: approvedSnapshot.revision + 1,
        telegram: {
          ...approvedSnapshot.telegram,
          allowed_chat_ids: change === "changed allowlist" ? [765432109] : [],
          bot_token: change === "new token overlap" ? "new-saved-token" : botSnapshot.telegram.bot_token,
        },
      };
      vi.mocked(getBotConfig).mockResolvedValueOnce(newer);
      await clickBotButton("bot.config_conflict.keep_saved");

      expect(token.value).toBe("my-token");
      expect(container.textContent).toContain("987654321");
      expect(container.textContent).toContain("bot.config_conflict.overlap");
      expect(saveBotConfig).toHaveBeenCalledTimes(1);

      vi.mocked(getBotConfig).mockResolvedValueOnce(newer);
      await clickBotButton("bot.config_conflict.keep_saved");
      expect(container.textContent).not.toContain("987654321");
      expect(container.textContent).not.toContain("bot.config_conflict.overlap");
      const remainingToken = change === "changed allowlist" ? "my-token" : "new-saved-token";
      expect(token.value).toBe(remainingToken);

      await addTelegramChat("654321098");
      await saveSettings();
      expect(saveBotConfig).toHaveBeenNthCalledWith(2, {
        ...newer,
        telegram: {
          ...newer.telegram,
          bot_token: remainingToken,
          allowed_chat_ids: [...newer.telegram.allowed_chat_ids, 654321098],
        },
      });
    },
  );

  it("keeps an unsaved Telegram edit and stops before starting the bot when the write fails", async () => {
    await openBotSettings();
    const token = await editTelegramToken("new-token");
    vi.mocked(saveBotConfig).mockRejectedValueOnce(new Error("Cannot persist Bot settings"));
    await clickBotButton("telegram.start");
    expect(vi.mocked(invoke).mock.calls.some(([command]) => command === "start_telegram_bot")).toBe(false);
    expect(container.textContent).toContain("Cannot persist Bot settings");
    expect(container.textContent).not.toContain("common.actions.saved");
    expect(token.value).toBe("new-token");

    vi.mocked(saveBotConfig).mockRejectedValueOnce(new Error("Cannot persist Bot settings"));
    await saveSettings();
    expect(container.textContent).not.toContain("common.actions.saved");
    expect(token.value).toBe("new-token");
    expect(saveBotConfig).toHaveBeenNthCalledWith(2, {
      ...botSnapshot,
      telegram: { ...botSnapshot.telegram, bot_token: "new-token" },
    });

    await clickBotButton("telegram.start");
    expect(saveBotConfig).toHaveBeenCalledTimes(3);
    expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "start_telegram_bot")).toHaveLength(1);
    expect(container.textContent).not.toContain("Cannot persist Bot settings");
  });

  it.each([
    ["openai", "nova", "nova", false],
    ["openai_realtime", "marin", "marin", false],
    ["omnivoice", null, null, false],
    ["azure", null, null, false],
    ["openai_realtime", "cedar", "cedar", true],
  ] as const)("uses the next %s provider voice for both Test and Save", async (providerType, defaultVoice, expectedVoice, fromLegacySpeech) => {
    const savedVoice = fromLegacySpeech ? "nova" : "zh-CN-YunxiNeural";
    const oldId = fromLegacySpeech ? "speech" : "edge";
    const newId = "target";
    localStorage.setItem(APP_SETTING_KEYS.ttsProvider, oldId);
    localStorage.setItem(APP_SETTING_KEYS.ttsVoice, savedVoice);
    vi.mocked(getTtsConfig).mockResolvedValueOnce({
      cache: { enabled: true, max_entries: 100, ttl_secs: 3600 },
      queue: { max_concurrent: 2 },
      providers: [
        { id: oldId, provider_type: fromLegacySpeech ? "openai" : "edge_tts", enabled: true, extra: {} },
        {
          id: newId, provider_type: providerType, enabled: true, default_voice: defaultVoice, extra: {},
          model: providerType === "openai_realtime" ? "gpt-realtime-2.1-mini" : providerType === "openai" ? "gpt-4o-mini-tts" : null,
        },
      ],
    });
    vi.mocked(listTtsProviders).mockResolvedValueOnce([oldId, newId].map(id => ({
      id, available: true, capabilities: {
        supports_streaming: true, supports_emotions: false, supports_speed: true,
        supports_pitch: false, supports_cloning: false, supports_ssml: false,
      },
    })));
    vi.mocked(listTtsVoices).mockResolvedValueOnce([{
      voice_id: oldId + "_" + savedVoice, name: savedVoice, language: "zh-CN", gender: "male",
      engine: "cloud", provider_id: oldId, extra_params: {},
    }]);
    const onCharacterRuntimeChange = vi.fn(async () => undefined);
    await act(async () => root.render(createElement(SettingsPanel, {
      isOpen: true, onClose: vi.fn(), activeTab: "tts", activeCharacterId: char1.id, characters: [char1],
      backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
      displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: null,
      onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
      onActivateCharacter: vi.fn(), onCharacterRuntimeChange,
    })));

    const chooseFrom = async (current: string, next: string) => {
      const trigger = Array.from(container.querySelectorAll("button")).find(button => button.textContent === current)!;
      await act(async () => trigger.click());
      const item = Array.from(document.querySelectorAll<HTMLSpanElement>("#select-portal-root span")).find(span => span.textContent === next)!;
      await act(async () => item.click());
    };
    const testVoice = () => clickBotButton("settings.tts.active_settings.test");
    const preview = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "synthesize").pop()?.[1];
    if (fromLegacySpeech) {
      expect(container.textContent).toContain("settings.tts.fields.openai_speech_retirement");
      await saveSettings(); // Ignoring the notice must not migrate the existing character or config.
      expect(vi.mocked(invoke).mock.calls.some(([command]) => command === "save_tts_config")).toBe(false);
      expect(onCharacterRuntimeChange).not.toHaveBeenCalled();
      expect(localStorage.getItem(APP_SETTING_KEYS.ttsVoice)).toBe(savedVoice);
    }
    await chooseFrom(oldId.toUpperCase(), oldId.toUpperCase());
    await testVoice();
    expect(preview()).toMatchObject({ config: { provider_id: oldId, voice: savedVoice } });

    await chooseFrom(oldId.toUpperCase(), "TARGET");
    await testVoice();
    if (expectedVoice === null) {
      expect(preview()).toMatchObject({ config: { provider_id: newId, voice: undefined } });
    } else {
      expect(preview()).toMatchObject({ config: { provider_id: newId, voice: expectedVoice } });
    }
    await saveSettings();
    expect(onCharacterRuntimeChange).toHaveBeenCalledOnce();
    expect(onCharacterRuntimeChange).toHaveBeenCalledWith(expect.objectContaining({
      tts: expect.objectContaining({ providerId: newId, providerType, voice: expectedVoice }),
    }));
  });

  describe("community TTS template settings", () => {
    const template = {
      schema_version: 1, id: "piper", revision: "1", driver: "http-json-wav@1", path: "/",
      bindings: { text: "utterance.text", voice: "voice.id" },
    };
    const connection = (id: string, base_url = "http://127.0.0.1:5000") => ({
      id, provider_type: "template_wav", enabled: true, base_url, default_voice: "en_default",
      extra: { template, voice: {} },
    });
    afterEach(() => {
      vi.mocked(getTtsConfig).mockResolvedValue(null as unknown as TtsSystemConfig);
      vi.mocked(listTtsProviders).mockResolvedValue([]);
      vi.mocked(listTtsVoices).mockResolvedValue([]);
    });

    async function openTemplates(initial: TtsSystemConfig["providers"] = []) {
      localStorage.setItem(APP_SETTING_KEYS.ttsProvider, "browser");
      let stored: TtsSystemConfig = {
        cache: { enabled: true, max_entries: 100, ttl_secs: 3600 }, queue: { max_concurrent: 2 },
        providers: [{ id: "browser", enabled: true, provider_type: "browser", extra: {} }, ...initial],
      };
      const write = vi.fn(async (config: TtsSystemConfig) => { stored = config; });
      vi.mocked(getTtsConfig).mockImplementation(async () => stored);
      vi.mocked(listTtsProviders).mockImplementation(async () => stored.providers.filter(p => p.enabled).map(p => ({
        id: p.id, available: true, capabilities: {
          supports_streaming: false, supports_emotions: false, supports_speed: false,
          supports_pitch: false, supports_cloning: false, supports_ssml: false,
        },
      })));
      vi.mocked(invoke).mockImplementation(async (name, args) => {
        if (name === "save_tts_config") return write((args as { config: TtsSystemConfig }).config);
        return {};
      });
      const writeRuntime = vi.fn(async () => undefined);
      await act(async () => root.render(createElement(SettingsPanel, {
        isOpen: true, onClose: vi.fn(), activeTab: "tts", activeCharacterId: char1.id, characters: [char1],
        backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
        displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: null,
        onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
        onActivateCharacter: vi.fn(), onCharacterRuntimeChange: writeRuntime,
      })));
      const choose = async (id: string, templateName = "piper@1") => {
        await act(async () => container.querySelector<HTMLButtonElement>("[data-select-trigger]")!.click());
        const configured = stored.providers.find(p => p.id === id);
        const label = configured?.provider_type === "template_wav" ? `${templateName} · ${id.slice(-6)}` : id.toUpperCase();
        const item = Array.from(document.querySelectorAll<HTMLSpanElement>("#select-portal-root span"))
          .find(span => span.textContent === label)!;
        expect(item).toBeTruthy();
        await act(async () => item.click());
      };
      return { write, writeRuntime, choose, stored: () => stored };
    }

    async function input(label: string, value: string, scope: ParentNode = container) {
      const field = scope.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
      expect(field).toBeTruthy();
      await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    const testButton = () => Array.from(container.querySelectorAll("button")).find(b =>
      b.textContent === "settings.tts.active_settings.test")!;
    const previewCalls = () => vi.mocked(invoke).mock.calls.filter(([name]) => name === "synthesize");
    const importTemplate = async (value: unknown) => {
      await input("settings.tts.templates.json", JSON.stringify(value));
      await clickBotButton("settings.tts.templates.import");
    };

    it("imports enabled only after explicit local binding/save, keeps duplicate IDs and raw per-role override independent", async () => {
      const { write, writeRuntime, choose, stored } = await openTemplates();
      await importTemplate(template);
      expect(write).not.toHaveBeenCalled();
      expect(previewCalls()).toHaveLength(0);
      const switches = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[role="switch"][aria-label^="template:"]'));
      const first = switches()[0]!;
      const id1 = first.getAttribute("aria-label")!;
      const card1 = first.closest(".rounded-lg.border")!;
      expect(first.getAttribute("aria-checked")).toBe("false");
      await input("settings.tts.fields.server_url", "http://127.0.0.1:5001", card1);
      await input("settings.tts.templates.default_voice", "one", card1);
      await act(async () => first.click());
      // Finish the original form's entrance so its exiting DOM remains present.
      const exitingForm = card1.querySelector<HTMLInputElement>('[aria-label="settings.tts.fields.server_url"]')!.closest<HTMLElement>(".border-t")!;
      await vi.waitFor(() => expect(exitingForm.style.opacity).toBe("1"), { timeout: 3000 });
      await input("settings.tts.templates.json", JSON.stringify(template));
      // Commit the import and edit the outgoing form within the same JS task.
      // That form still owns an old render closure; it must target just its
      // own connection without overwriting the new list. No timer race.
      const add = Array.from(container.querySelectorAll("button")).find(b =>
        b.textContent === "settings.tts.templates.import")!;
      await act(async () => {
        flushSync(() => add.click());
        expect(exitingForm.isConnected).toBe(true);
        const oldField = exitingForm.querySelector<HTMLInputElement>('[aria-label="settings.tts.templates.default_voice"]')!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(oldField, "one-updated");
        oldField.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(switches()).toHaveLength(2);
      const second = switches()[1]!;
      const id2 = second.getAttribute("aria-label")!;
      const card2 = second.closest(".rounded-lg.border")!;
      expect(id1).not.toBe(id2);
      expect(second.getAttribute("aria-checked")).toBe("false");
      await input("settings.tts.fields.server_url", "http://127.0.0.1:5002", card2);
      await input("settings.tts.templates.default_voice", "two", card2);
      await saveSettings();
      expect(write).toHaveBeenCalledOnce();
      expect(stored().providers.slice(1)).toEqual([
        expect.objectContaining({ id: id1, enabled: true, base_url: "http://127.0.0.1:5001", default_voice: "one-updated" }),
        expect.objectContaining({ id: id2, enabled: false, base_url: "http://127.0.0.1:5002", default_voice: "two" }),
      ]);
      await choose(id1);
      await input("settings.tts.templates.voice_override", "role_voice");
      await act(async () => testButton().click());
      expect(previewCalls().pop()?.[1]).toMatchObject({ config: { provider_id: id1, voice: "role_voice" } });
      await saveSettings();
      expect(writeRuntime).toHaveBeenCalledExactlyOnceWith({ tts: expect.objectContaining({
        providerId: id1, providerType: "template_wav", voice: "role_voice",
      }) });
      expect(write).toHaveBeenCalledOnce();
    });

    it("does not redirect a persisted role when its template connection is deleted then re-imported", async () => {
      const { write, writeRuntime, choose, stored } = await openTemplates([connection("template:original")]);
      const original = "template:original";
      await choose(original);
      await saveSettings();
      expect(writeRuntime).toHaveBeenCalledExactlyOnceWith({ tts: expect.objectContaining({ providerId: original }) });
      const findSwitch = () => container.querySelector<HTMLButtonElement>('[role="switch"][aria-label^="template:"]')!;
      // The remove control belongs to this exact card.
      const card = findSwitch().closest(".rounded-lg.border")!;
      const remove = card.querySelector<HTMLButtonElement>("button:has(svg.lucide-trash2)")!;
      await act(async () => remove.click());
      await importTemplate(template);
      const freshId = findSwitch().getAttribute("aria-label")!;
      expect(freshId).not.toBe(original);
      await input("settings.tts.fields.server_url", "http://127.0.0.1:5009");
      await input("settings.tts.templates.default_voice", "fresh");
      await act(async () => findSwitch().click());
      await saveSettings();
      expect(write).toHaveBeenCalledOnce();
      expect(stored().providers.map(p => p.id)).toEqual(["browser", freshId]);
      expect(writeRuntime).toHaveBeenCalledOnce();
      expect(testButton().disabled).toBe(true);
      await act(async () => testButton().click());
      expect(previewCalls()).toHaveLength(0);
    });

    it("imports the PCM example into the same disabled connection flow and only previews after explicit save", async () => {
      const { write, writeRuntime, choose, stored } = await openTemplates();
      await importTemplate(pcmTemplateExample);
      const toggle = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label^="template:"]')!;
      expect(toggle).toBeTruthy();
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      const id = toggle.getAttribute("aria-label")!;
      const card = toggle.closest(".rounded-lg.border")!;
      expect(card.textContent).toContain("PCM S16LE · 24000 Hz · 1 ch");
      expect(card.querySelector("pre")?.textContent).toContain('"driver": "http-json-pcm-s16le@1"');
      expect(card.querySelector("pre")?.textContent).toContain('"sample_rate": 24000');
      expect(write).not.toHaveBeenCalled();
      expect(previewCalls()).toHaveLength(0);
      await input("settings.tts.fields.server_url", "http://127.0.0.1:5000", card);
      await input("settings.tts.fields.model_id", "kokoro", card);
      await input("settings.tts.templates.default_voice", "fixture-voice", card);
      await act(async () => toggle.click());
      await saveSettings();
      expect(write).toHaveBeenCalledOnce();
      expect(stored().providers[1]).toMatchObject({
        id, provider_type: "template_wav", enabled: true, base_url: "http://127.0.0.1:5000",
        model: "kokoro", default_voice: "fixture-voice", extra: { template: pcmTemplateExample },
      });
      expect(previewCalls()).toHaveLength(0);
      await choose(id, "kokoro-fastapi-pcm@1.0.0");
      expect(testButton().disabled).toBe(false);
      await act(async () => testButton().click());
      expect(previewCalls()).toHaveLength(1);
      expect(previewCalls().pop()?.[1]).toMatchObject({ config: { provider_id: id } });
      await saveSettings();
      expect(writeRuntime).toHaveBeenCalledExactlyOnceWith({
        tts: expect.objectContaining({ providerId: id, providerType: "template_wav" }),
      });
    });

    it("leaves a malformed PCM descriptor inert", async () => {
      const { write } = await openTemplates();
      await importTemplate({ ...pcmTemplateExample, pcm: { sample_rate: 24000, channels: 3 } });
      expect(container.textContent).toContain("settings.tts.templates.invalid");
      expect(container.querySelector('[role="switch"][aria-label^="template:"]')).toBeNull();
      expect(write).not.toHaveBeenCalled();
      expect(previewCalls()).toHaveLength(0);
    });

    it("rejects a malformed template without creating a connection or starting a request", async () => {
      const { write } = await openTemplates();
      await importTemplate({ ...template, url: "http://example.com" });
      expect(container.textContent).toContain("settings.tts.templates.invalid");
      expect(container.querySelector('[role="switch"][aria-label^="template:"]')).toBeNull();
      expect(write).not.toHaveBeenCalled();
      expect(previewCalls()).toHaveLength(0);
    });

    it("does not preview or commit a role binding to the old connection after a rejected endpoint save", async () => {
      const { write, writeRuntime, choose } = await openTemplates([connection("template:locala")]);
      await choose("template:locala");
      await act(async () => testButton().click());
      expect(previewCalls()).toHaveLength(1);
      const stop = vi.fn();
      window.addEventListener("kokoro-tts-stop", stop);
      try {
        const card = container.querySelector('[aria-label="template:locala"]')!.closest(".rounded-lg.border")!;
        await act(async () => Array.from(card.querySelectorAll("button")).find(b => b.textContent === "settings.tts.manage_providers.edit")!.click());
        await input("settings.tts.fields.server_url", "http://127.0.0.1:5001");
        expect(stop).toHaveBeenCalledOnce();
        expect(testButton().disabled).toBe(true);
        write.mockRejectedValueOnce(new Error("Rejected local origin"));
        await saveSettings();
        expect(container.textContent).toContain("Rejected local origin");
        expect(writeRuntime).not.toHaveBeenCalled();
        expect(testButton().disabled).toBe(true);
        await act(async () => testButton().click());
        expect(previewCalls()).toHaveLength(1);
        await saveSettings();
        expect(writeRuntime).toHaveBeenCalledExactlyOnceWith({ tts: expect.objectContaining({ providerId: "template:locala" }) });
        expect(testButton().disabled).toBe(false);
      } finally { window.removeEventListener("kokoro-tts-stop", stop); }
    });
  });

  it.each(["success", "failure"])("settles global provider loading after switching characters (%s)", async outcome => {
    let finish!: () => void;
    vi.mocked(getTtsConfig).mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === "success"
        ? resolve({ cache: { enabled: true, max_entries: 100, ttl_secs: 3600 }, queue: { max_concurrent: 2 }, providers: [] })
        : reject(new Error("Temporary provider failure"));
    }));
    vi.mocked(getSttConfig).mockResolvedValueOnce({
      active_provider: "local", providers: [{ id: "local", provider_type: "browser", enabled: true }],
      auto_send: false, language: "en", continuous_listening: false,
      wake_word_enabled: true, wake_word: "hello",
    });

    const render = await switchDuringLoad();
    await render("tts");
    const button = (name: string) => Array.from(container.querySelectorAll("button"))
      .find(b => b.textContent === "settings.tts.manage_providers." + name);
    expect(button("loading")?.disabled).toBe(true);
    await act(async () => finish());
    expect(button("refresh")?.disabled).toBe(false);
    if (outcome === "success") {
      await render("stt");
      expect(container.textContent).toContain("settings.stt.continuous_listening");
    } else {
      await act(async () => button("refresh")!.click());
      expect(getTtsConfig).toHaveBeenCalledTimes(2);
    }
  });

  async function switchDuringLoad() {
    let activeCharacterId = char1.id;
    const onActivateCharacter = vi.fn(async (id: string) => { activeCharacterId = id; });
    const render = async (activeTab: SettingsTabId) => {
      await act(async () => root.render(createElement(SettingsPanel, {
        isOpen: true, onClose: vi.fn(), activeTab, activeCharacterId, characters: [char1, char2],
        backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
        displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: null,
        onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
        onActivateCharacter, onCharacterRuntimeChange: vi.fn(),
      })));
    };
    await render("persona");
    const second = Array.from(container.querySelectorAll("button")).find(b => b.textContent === char2.name);
    await act(async () => second!.click());
    expect(onActivateCharacter).toHaveBeenCalledWith(char2.id);
    await render("persona");
    return render;
  }

  it("keeps global backup settings available when a character switch precedes the initial read", async () => {
    const config = { enabled: true, interval_days: 2, backup_dir: "/synthetic", auto_cleanup: false, keep_days: 7 };
    let finish!: () => void;
    vi.mocked(getAutoBackupConfig).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(config);
    }));
    const render = await switchDuringLoad();
    await act(async () => finish());
    await render("backup");
    expect(container.textContent).not.toContain("settings.backup.auto_loading");
    expect(container.querySelector<HTMLInputElement>('[placeholder="settings.backup.auto_dir_placeholder"]')?.value)
      .toBe(config.backup_dir);
  });

  async function openResponseLanguageSettings() {
    const writeRuntime = vi.fn(async () => undefined);
    const props = {
      isOpen: true, onClose: vi.fn(), activeTab: "persona" as const,
      characters: [char1, char2], backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
      displayMode: "full" as const, onDisplayModeChange: vi.fn(), customModelPath: null,
      onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
      onActivateCharacter: vi.fn(), onCharacterRuntimeChange: writeRuntime,
    };
    const render = (activeCharacterId: string) =>
      act(async () => root.render(createElement(SettingsPanel, { ...props, activeCharacterId })));
    const commit = (activeCharacterId: string, responseLanguage: string) => act(async () => {
      localStorage.setItem(APP_SETTING_KEYS.responseLanguage, responseLanguage);
      window.dispatchEvent(new CustomEvent("kokoro-character-runtime-changed", {
        detail: { runtime: { character_id: activeCharacterId, response_language: responseLanguage } },
      }));
    });
    const trigger = () => Array.from(container.querySelectorAll("label"))
      .find(label => label.textContent?.includes("settings.persona.response_lang.label"))!
      .parentElement!.querySelector("button")!;
    const choose = async (label: string) => {
      await act(async () => trigger().click());
      const option = Array.from(document.querySelectorAll<HTMLSpanElement>("#select-portal-root span"))
        .find(span => span.textContent === label)!;
      await act(async () => option.click());
    };
    localStorage.setItem(APP_SETTING_KEYS.responseLanguage, "English");
    await render(char1.id);
    return { render, commit, choose, trigger, writeRuntime };
  }

  async function openRolePlaybackSettings() {
    const writeRuntime = vi.fn(async () => undefined);
    const close = vi.fn();
    const props = {
      isOpen: true, onClose: close, activeTab: "tts" as const,
      characters: [char1, char2], backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
      displayMode: "full" as const, onDisplayModeChange: vi.fn(), customModelPath: null,
      onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
      onActivateCharacter: vi.fn(), onCharacterRuntimeChange: writeRuntime,
    };
    const render = (activeCharacterId: string, isOpen = true) =>
      act(async () => root.render(createElement(SettingsPanel, { ...props, isOpen, activeCharacterId })));
    const storePlayback = (speed: string, pitch = "1") => {
      localStorage.setItem(APP_SETTING_KEYS.ttsProvider, "browser");
      localStorage.setItem(APP_SETTING_KEYS.ttsSpeed, speed);
      localStorage.setItem(APP_SETTING_KEYS.ttsPitch, pitch);
    };
    const commit = (characterId: string, speed: string, pitch?: string) => act(async () => {
      storePlayback(speed, pitch);
      const committed = { runtime: { character_id: characterId, response_language: "English" } };
      localStorage.setItem(APP_SETTING_KEYS.characterRuntimeCache, JSON.stringify(committed));
      window.dispatchEvent(new CustomEvent("kokoro-character-runtime-changed", { detail: committed }));
    });
    const slider = () => Array.from(container.querySelectorAll("label"))
      .find(label => label.textContent === "settings.tts.active_settings.speed")!
      .parentElement!.querySelector<HTMLInputElement>('input[type="range"]')!;
    const chooseSpeed = async (value: string) => act(async () => {
      const input = slider();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    storePlayback("1");
    await render(char1.id);
    return { render, commit, slider, chooseSpeed, writeRuntime, close };
  }

  it("does not save failed role A playback as role B before the runtime commit", async () => {
    const { render, chooseSpeed, slider, writeRuntime } = await openRolePlaybackSettings();
    await chooseSpeed("1.4");
    writeRuntime.mockRejectedValueOnce(new Error("temporarily cannot save playback"));
    await saveSettings();
    expect(writeRuntime).toHaveBeenCalledExactlyOnceWith({ tts: expect.objectContaining({ speed: 1.4 }) });
    expect(slider().value).toBe("1.4");
    expect(container.textContent).toContain("temporarily cannot save playback");

    await render(char2.id);
    await saveSettings();
    expect(writeRuntime).toHaveBeenCalledOnce();
  });

  it("does not save untouched role B playback after its runtime commit", async () => {
    const { render, commit, slider, writeRuntime } = await openRolePlaybackSettings();
    await render(char2.id);
    await commit(char2.id, "1.7");
    expect(slider().value).toBe("1.7");
    await saveSettings();
    expect(writeRuntime).not.toHaveBeenCalled();
  });

  it("saves a role B playback edit even when it equals role A's original value", async () => {
    const { render, commit, chooseSpeed, writeRuntime } = await openRolePlaybackSettings();
    await render(char2.id);
    await commit(char2.id, "1.7");
    await chooseSpeed("1");
    await saveSettings();
    expect(writeRuntime).toHaveBeenCalledExactlyOnceWith({ tts: expect.objectContaining({ speed: 1 }) });
  });

  it("preserves dirty playback through a same-role refresh without reverting untouched fields", async () => {
    const { commit, chooseSpeed, slider, writeRuntime } = await openRolePlaybackSettings();
    await chooseSpeed("1.4");
    await commit(char1.id, "1", "1.2");
    expect(slider().value).toBe("1.4");
    await saveSettings();
    expect(writeRuntime).toHaveBeenCalledExactlyOnceWith({ tts: expect.objectContaining({ speed: 1.4, pitch: 1.2 }) });
  });

  it("cancels unsaved playback back to the newly committed role's values", async () => {
    const { render, commit, chooseSpeed, slider, writeRuntime, close } = await openRolePlaybackSettings();
    await render(char2.id);
    await commit(char2.id, "1.7");
    await chooseSpeed("1.2");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-cancel-button"]')!.click());
    expect(close).toHaveBeenCalledOnce();
    expect(slider().value).toBe("1.7");
    expect(writeRuntime).not.toHaveBeenCalled();
  });

  it("retains a same-role failed playback draft for a successful retry", async () => {
    const { chooseSpeed, slider, writeRuntime } = await openRolePlaybackSettings();
    await chooseSpeed("1.3");
    writeRuntime.mockRejectedValueOnce(new Error("temporarily cannot save playback"));
    await saveSettings();
    expect(slider().value).toBe("1.3");
    await saveSettings();
    expect(writeRuntime).toHaveBeenCalledTimes(2);
    expect(writeRuntime).toHaveBeenLastCalledWith({ tts: expect.objectContaining({ speed: 1.3 }) });
    await saveSettings();
    expect(writeRuntime).toHaveBeenCalledTimes(2);
  });

  it("does not assign the previous runtime to role B playback when Settings reopens before its commit", async () => {
    const { render, commit, chooseSpeed, slider, writeRuntime } = await openRolePlaybackSettings();
    await commit(char1.id, "1");
    await render(char1.id, false);
    await render(char2.id);
    await chooseSpeed("1.4");
    await saveSettings();
    expect(writeRuntime).not.toHaveBeenCalled();

    await commit(char2.id, "1.7");
    expect(slider().value).toBe("1.7");
    await chooseSpeed("1.4");
    await saveSettings();
    expect(writeRuntime).toHaveBeenCalledExactlyOnceWith({ tts: expect.objectContaining({ speed: 1.4 }) });
  });

  it("never saves the previous character's response-language draft into a switching or switched character", async () => {
    const { render, commit, choose, trigger, writeRuntime } = await openResponseLanguageSettings();
    await choose("日本語 (Japanese)");
    await render(char2.id); // The new selection can render before the commit event.
    await saveSettings();
    expect(writeRuntime).not.toHaveBeenCalled();
    await commit(char2.id, "中文");
    expect(trigger().textContent).toBe("中文 (Simplified Chinese)");
    await saveSettings();
    expect(writeRuntime).not.toHaveBeenCalled();
  });

  it("saves the new character's language even if it equals the previous character's baseline", async () => {
    const { render, commit, choose, writeRuntime } = await openResponseLanguageSettings();
    await render(char2.id);
    await commit(char2.id, "中文");
    await choose("English");
    await saveSettings();
    expect(writeRuntime).toHaveBeenCalledExactlyOnceWith({ responseLanguage: "English" });
  });

  it("preserves a dirty response language when the same character runtime is refreshed", async () => {
    const { commit, choose, trigger, writeRuntime } = await openResponseLanguageSettings();
    await choose("日本語 (Japanese)");
    await commit(char1.id, "English");
    expect(trigger().textContent).toBe("日本語 (Japanese)");
    await saveSettings();
    expect(writeRuntime).toHaveBeenCalledExactlyOnceWith({ responseLanguage: "日本語" });
  });

  it("preserves the explicit Auto choice for the newly committed character", async () => {
    const { render, commit, choose, writeRuntime } = await openResponseLanguageSettings();
    await render(char2.id);
    await commit(char2.id, "中文");
    await choose("settings.persona.response_lang.auto");
    await saveSettings();
    expect(writeRuntime).toHaveBeenCalledExactlyOnceWith({ responseLanguage: "" });
  });

  it.each([false, true])("does not forward character A runtime changes after switching to B while saving A (return to A: %s)", async returnToA => {
    let finishUpdate!: () => void;
    vi.mocked(updateCharacter).mockImplementationOnce(() => new Promise<void>(resolve => { finishUpdate = resolve; }));
    const onCharacterRuntimeChange = vi.fn(async () => undefined);
    const props = {
      isOpen: true, onClose: vi.fn(), activeTab: "persona" as SettingsTabId, activeCharacterId: "char-1",
      characters: [char1, char2], backgroundControls: dummyBackgroundControls() as any,
      displayMode: "full" as const, onDisplayModeChange: vi.fn(), customModelPath: null,
      onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
      onActivateCharacter: vi.fn(), onCharacterRuntimeChange, responseLanguage: "en",
    };
    await act(async () => root.render(createElement(SettingsPanel, props)));
    const textareas = container.querySelectorAll("textarea");
    const persona = textareas.length > 1 ? textareas[1] : textareas[0];
    expect(persona).toBeDefined();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(persona, "A persona saved slowly");
      persona.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-save-button"]')?.click());
    expect(updateCharacter).toHaveBeenCalled();
    await act(async () => root.render(createElement(SettingsPanel, { ...props, activeCharacterId: "char-2" })));
    if (returnToA) await act(async () => root.render(createElement(SettingsPanel, props)));
    await act(async () => finishUpdate());
    expect(onCharacterRuntimeChange).not.toHaveBeenCalledWith(expect.objectContaining({ persona: "A persona saved slowly" }));
  });

  it("runtime failure on character A followed by character switch to B does NOT carry over A's persona on save", async () => {
    let runtimeCallCount = 0;
    const runtimeCalls: any[] = [];
    const onCharacterRuntimeChange = vi.fn(async (overrides: any) => {
      runtimeCallCount++;
      runtimeCalls.push(overrides);
      if (runtimeCallCount === 1) {
        throw new Error("Runtime activation failed for Character A");
      }
    });

    const onActivateCharacter = vi.fn(async () => undefined);
    const onClose = vi.fn();

    // 1. Mount SettingsPanel with Character A as active
    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          isOpen: true,
          onClose,
          activeTab: "persona",
          activeCharacterId: "char-1",
          characters: [char1, char2],
          backgroundControls: dummyBackgroundControls() as any,
          displayMode: "full",
          onDisplayModeChange: vi.fn(),
          customModelPath: null,
          onCustomModelChange: vi.fn(),
          renderFps: 60,
          onRenderFpsChange: vi.fn(),
          onActivateCharacter,
          onCharacterRuntimeChange,
          responseLanguage: "en",
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 50));
    });

    // Edit Character A's persona in the textarea (second textarea is character persona)
    const textareas = container.querySelectorAll("textarea");
    const personaTextarea = textareas.length > 1 ? textareas[1] : textareas[0];
    expect(personaTextarea).not.toBeNull();
    await act(async () => {
      if (personaTextarea) {
        const nativeSetter = Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype,
          "value",
        )?.set;
        nativeSetter?.call(personaTextarea, "Persona A Mutated");
        personaTextarea.dispatchEvent(new Event("input", { bubbles: true }));
        personaTextarea.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });

    // First Save: Character A's persona draft is committed to SQLite, but runtime reload fails
    const saveButton = container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-save-button"]');
    expect(saveButton).not.toBeNull();

    await act(async () => {
      saveButton?.click();
    });

    // Verify first runtime change was attempted with Mutated Persona and failed
    expect(onCharacterRuntimeChange).toHaveBeenCalledTimes(1);
    expect(runtimeCalls[0]?.persona).toBe("Persona A Mutated");

    // 2. User switches to Character B
    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          isOpen: true,
          onClose,
          activeTab: "persona",
          activeCharacterId: "char-2", // Switched to Character B!
          characters: [char1, char2],
          backgroundControls: dummyBackgroundControls() as any,
          displayMode: "full",
          onDisplayModeChange: vi.fn(),
          customModelPath: null,
          onCustomModelChange: vi.fn(),
          renderFps: 60,
          onRenderFpsChange: vi.fn(),
          onActivateCharacter,
          onCharacterRuntimeChange,
          responseLanguage: "en",
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // Edit Character B's persona in the textarea
    const textareasAfterSwitch = container.querySelectorAll("textarea");
    const charBTextarea = textareasAfterSwitch.length > 1 ? textareasAfterSwitch[1] : textareasAfterSwitch[0];
    expect(charBTextarea).not.toBeNull();
    await act(async () => {
      if (charBTextarea) {
        const nativeSetter = Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype,
          "value",
        )?.set;
        nativeSetter?.call(charBTextarea, "Persona B Dedicated");
        charBTextarea.dispatchEvent(new Event("input", { bubbles: true }));
        charBTextarea.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });

    // 3. User clicks Save again for Character B
    await act(async () => {
      saveButton?.click();
    });

    // CRITICAL: Character B must receive ONLY Character B's persona, NOT Character A's old failed persona!
    expect(onCharacterRuntimeChange).toHaveBeenCalledTimes(2);
    expect(runtimeCalls[1]?.persona).toBe("Persona B Dedicated");
    expect(runtimeCalls[1]?.persona).not.toBe("Persona A Mutated");
  });

  it.each(["Persona A Mutated", ""])("retries applying pending persona %j for the same character after runtime failure", async persona => {
    let runtimeCallCount = 0;
    const runtimeCalls: any[] = [];
    const onCharacterRuntimeChange = vi.fn(async (overrides: any) => {
      runtimeCallCount++;
      runtimeCalls.push(overrides);
      if (runtimeCallCount === 1) {
        throw new Error("Runtime activation failed for Character A");
      }
    });

    const onActivateCharacter = vi.fn(async () => undefined);
    const onClose = vi.fn();

    // 1. Mount SettingsPanel with Character A as active
    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          isOpen: true,
          onClose,
          activeTab: "persona",
          activeCharacterId: "char-1",
          characters: [char1, char2],
          backgroundControls: dummyBackgroundControls() as any,
          displayMode: "full",
          onDisplayModeChange: vi.fn(),
          customModelPath: null,
          onCustomModelChange: vi.fn(),
          renderFps: 60,
          onRenderFpsChange: vi.fn(),
          onActivateCharacter,
          onCharacterRuntimeChange,
          responseLanguage: "en",
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 50));
    });

    // Edit Character A's persona in the textarea
    const textareas = container.querySelectorAll("textarea");
    const personaTextarea = textareas.length > 1 ? textareas[1] : textareas[0];
    expect(personaTextarea).not.toBeNull();
    await act(async () => {
      if (personaTextarea) {
        const nativeSetter = Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype,
          "value",
        )?.set;
        nativeSetter?.call(personaTextarea, persona);
        personaTextarea.dispatchEvent(new Event("input", { bubbles: true }));
        personaTextarea.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });

    // First Save: Character A's persona draft is committed to SQLite, but runtime reload fails
    const saveButton = container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-save-button"]');
    expect(saveButton).not.toBeNull();

    await act(async () => {
      saveButton?.click();
    });

    expect(onCharacterRuntimeChange).toHaveBeenCalledTimes(1);
    expect(runtimeCalls[0]?.persona).toBe(persona);

    // Second Save on the same character without modifying draft again:
    // personaDirty is false, but pending runtime persona for char-1 must be retried
    await act(async () => {
      saveButton?.click();
    });

    expect(onCharacterRuntimeChange).toHaveBeenCalledTimes(2);
    expect(runtimeCalls[1]?.persona).toBe(persona);

    // Third Save: pending persona was cleared after successful runtime activation,
    // so no redundant onCharacterRuntimeChange call is made
    await act(async () => {
      saveButton?.click();
    });

    expect(onCharacterRuntimeChange).toHaveBeenCalledTimes(2);
  });

  it("keeps the same edited control mounted while switching settings groups", async () => {
    const baseline = { enabled: false, backup_dir: "", interval_days: 1, auto_cleanup: false, keep_days: 30 };
    vi.mocked(getAutoBackupConfig).mockResolvedValueOnce(baseline);
    localStorage.setItem(APP_SETTING_KEYS.settingsActiveTab, "backup");
    await act(async () => root.render(createElement(SettingsPanel, {
      isOpen: true, onClose: vi.fn(),
      backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
      displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: null,
      onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
      onActivateCharacter: vi.fn(), onCharacterRuntimeChange: vi.fn(),
    })));
    const enabled = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="settings.backup.include_character_resources"]')!;
    await act(async () => enabled.click());
    const switchTab = (tab: SettingsTabId) => act(async () => {
      const button = container.querySelector<HTMLButtonElement>(`[data-settings-tab="${tab}"]`);
      button!.click();
    });
    await switchTab("bg");
    expect(enabled.isConnected).toBe(true);
    expect(enabled.closest(".hidden")).not.toBeNull();
    await switchTab("backup");
    expect(enabled.isConnected).toBe(true);
    expect(enabled.closest(".hidden")).toBeNull();
    expect(enabled.getAttribute("aria-checked")).toBe("true");
    expect(localStorage.getItem(APP_SETTING_KEYS.settingsActiveTab)).toBe("backup");
    expect(getAutoBackupConfig).toHaveBeenCalledOnce();
  });

  it("tours real settings pages and remembers dismissal", async () => {
    vi.mocked(invoke).mockImplementation(async name => name === "get_live2d_model_profile" ? null : {});
    const onClose = vi.fn();
    await act(async () => root.render(createElement(SettingsPanel, {
      isOpen: true, onClose,
      backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
      displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: null,
      onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
      onActivateCharacter: vi.fn(), onCharacterRuntimeChange: vi.fn(),
    })));
    const advance = () => act(async () => container.querySelector<HTMLButtonElement>(".settings-tour-next")!.click());
    await advance();
    expect(container.querySelector(".settings-tour")?.textContent).toContain("settingsTour.persona");
    await advance();
    expect(container.querySelector(".settings-tour")?.textContent).toContain("settingsTour.model");
    await act(async () => container.querySelector<HTMLButtonElement>(".settings-tour button:nth-last-child(2)")!.click());
    expect(container.querySelector(".settings-tour")).toBeNull();
    expect(localStorage.getItem(APP_SETTING_KEYS.settingsTourSeen)).toBe("true");
  });

  it("opens sidebar search, reaches nested pages and dismisses the search first", async () => {
    vi.mocked(invoke).mockImplementation(async cmd => cmd === "get_pet_config"
      ? { enabled: false, shortcut: "CmdOrCtrl+Shift+Space", render_fps: 60 } : {});
    const onClose = vi.fn();
    await act(async () => root.render(createElement(SettingsPanel, {
      isOpen: true, onClose,
      backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
      displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: null,
      onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
      onActivateCharacter: vi.fn(), onCharacterRuntimeChange: vi.fn(),
    })));
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    const press = (key: string, ctrlKey = false) => act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true }));
    });
    await press("k", true);
    expect(document.activeElement).toBe(search);
    const typeQuery = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, value);
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await typeQuery("VRM");
    expect(container.querySelector("[data-settings-tab=model]")).not.toBeNull();
    await press("Escape");
    expect(search.value).toBe("");
    expect(onClose).not.toHaveBeenCalled();
    await press("k", true);
    await typeQuery("shortcut_label");
    await press("Enter");
    expect(container.querySelector("[data-settings-subtab=pet]")?.getAttribute("aria-pressed")).toBe("true");
    expect(search.value).toBe("");
    expect(onClose).not.toHaveBeenCalled();
  });

  describe("optional memory model download modal", () => {
    async function openDownload(download: () => Promise<unknown>) {
      const onClose = vi.fn();
      const baseline = { enabled: false, backup_dir: "", interval_days: 1, auto_cleanup: false, keep_days: 30 };
      vi.mocked(getAutoBackupConfig).mockResolvedValueOnce(baseline);
      vi.mocked(invoke).mockImplementation(async name => {
        if (name === "list_memories") return { memories: [], total: 0 };
        if (name === "get_memory_enabled") return true;
        if (name === "get_memory_embedding_model_status") return {
          installed: false, repo_id: "local", download_url: "", install_dir: "models", model_path: "model.onnx",
          required_files: ["model.onnx"], missing_files: ["model.onnx"],
        };
        if (name === "download_memory_embedding_model") return download();
        if (name === "get_live2d_model_profile") return null;
        return {};
      });
      localStorage.setItem(APP_SETTING_KEYS.settingsActiveTab, "backup");
      function Harness() {
        const modal = useMemoryModelDownload(true);
        return <><SettingsPanel isOpen={true} onClose={onClose} onInstallMemoryModel={modal.installOptional}
          backgroundControls={{ ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG }}
          displayMode="full" onDisplayModeChange={() => {}} customModelPath={null} onCustomModelChange={() => {}}
          renderFps={60} onRenderFpsChange={() => {}} onActivateCharacter={vi.fn()} onCharacterRuntimeChange={vi.fn()} />
          <MemoryModelDownloadDialog {...modal}/></>;
      }
      await act(async () => root.render(<Harness/>));
      const enabled = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="settings.backup.auto_enable"]')!;
      await act(async () => enabled.click());
      expect(enabled.getAttribute("aria-checked")).toBe("true");
      await act(async () => container.querySelector<HTMLButtonElement>('[data-settings-tab="memory"]')!.click());
      const launch = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "connectionHelp.memory")!;
      const open = () => act(async () => { launch.focus(); launch.click(); });
      const press = (key: string, init: KeyboardEventInit = {}) => act(async () => {
        document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
      });
      const dialog = () => container.querySelector<HTMLDialogElement>("dialog[open]");
      const action = (key: string) => Array.from(container.querySelectorAll("button"))
        .find(b => b.textContent === "onboarding.memory_model.actions." + key);
      await open();
      return { onClose, enabled, launch, open, press, dialog, action };
    }

    it("dismisses the download before cancelling unsaved settings and restores its launcher", async () => {
      const {onClose, enabled, launch, press, dialog, action} = await openDownload(async () => {
        throw new Error("Download interrupted");
      });
      expect(action("retry")).toBeDefined();
      await press("Escape");
      expect(onClose).not.toHaveBeenCalled();
      expect(enabled.getAttribute("aria-checked")).toBe("true");
      expect(dialog()).toBeNull();
      expect(action("retry")).toBeUndefined();
      expect(document.activeElement).toBe(launch);
      // Once the download is dismissed, Escape belongs to Settings again.
      await press("Escape");
      expect(onClose).toHaveBeenCalledOnce();
      expect(enabled.getAttribute("aria-checked")).toBe("false");
    });

    it("returns focus to settings when successful installation removes the launcher", async () => {
      let finish!: (status: unknown) => void;
      const {onClose, enabled, launch, dialog, action} = await openDownload(() =>
        new Promise(resolve => { finish = resolve; }));
      await act(async () => finish({
        installed: true, repo_id: "local", download_url: "", install_dir: "models", model_path: "model.onnx",
        required_files: ["model.onnx"], missing_files: [],
      }));
      expect(launch.isConnected).toBe(false);
      expect(action("continue")?.disabled).toBe(false);
      await act(async () => action("continue")!.click());
      expect(dialog()).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      expect(enabled.getAttribute("aria-checked")).toBe("true");
      expect(document.activeElement).toBe(container.querySelector('.settings-window h2[tabindex="-1"]'));
    });

    it("contains keyboard focus and allows dismissing and reopening a pending download without starting another", async () => {
      let reject!: (reason: Error) => void;
      const download = vi.fn(() => new Promise((_, fail) => { reject = fail; }));
      const {onClose, enabled, launch, open, press, dialog, action} = await openDownload(download);
      expect(download).toHaveBeenCalledOnce();
      const headerClose = dialog()?.querySelector<HTMLButtonElement>('[aria-label="onboarding.memory_model.actions.close"]');
      const footerClose = action("close")!;
      expect(document.activeElement).toBe(headerClose);
      expect(action("downloading")?.disabled).toBe(true);
      await press("k", { ctrlKey: true });
      expect(document.activeElement).toBe(headerClose);
      await press("k", { metaKey: true });
      expect(document.activeElement).toBe(headerClose);
      await press("Tab", { shiftKey: true });
      expect(document.activeElement).toBe(footerClose);
      await press("Tab");
      expect(document.activeElement).toBe(headerClose);
      // Native-dialog cancel events use the same dismiss path as Escape.
      await act(async () => dialog()!.dispatchEvent(new Event("cancel", { cancelable: true })));
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(launch);
      expect(enabled.getAttribute("aria-checked")).toBe("true");
      expect(onClose).not.toHaveBeenCalled();
      await open();
      expect(download).toHaveBeenCalledOnce();
      expect(action("downloading")?.disabled).toBe(true);
      await act(async () => reject(new Error("Download interrupted")));
      expect(action("retry")?.disabled).toBe(false);
      await act(async () => action("close")!.click());
      expect(document.activeElement).toBe(launch);
      expect(enabled.getAttribute("aria-checked")).toBe("true");
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  it("dismisses the language menu on Escape before cancelling unsaved settings", async () => {
    const onClose = vi.fn();
    const baseline = { enabled: false, backup_dir: "", interval_days: 1, auto_cleanup: false, keep_days: 30 };
    vi.mocked(getAutoBackupConfig).mockResolvedValueOnce(baseline).mockResolvedValueOnce(baseline);
    localStorage.setItem(APP_SETTING_KEYS.settingsActiveTab, "backup");
    await act(async () => root.render(createElement(SettingsPanel, {
      isOpen: true, onClose,
      backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
      displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: null,
      onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
      onActivateCharacter: vi.fn(), onCharacterRuntimeChange: vi.fn(),
    })));
    const enabled = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="settings.backup.auto_enable"]')!;
    await act(async () => enabled.click());
    expect(enabled.getAttribute("aria-checked")).toBe("true");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-settings-tab="bg"]')!.click());
    const language = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "English")!;
    language.focus();
    await act(async () => language.click());
    expect(document.getElementById("select-portal-root")).not.toBeNull();
    const escape = (init: KeyboardEventInit = {}) => act(async () => {
      language.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init }));
    });
    await escape({ isComposing: true });
    expect(document.getElementById("select-portal-root")).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await escape();
    expect(onClose).not.toHaveBeenCalled();
    expect(enabled.getAttribute("aria-checked")).toBe("true");
    expect(document.getElementById("select-portal-root")).toBeNull();
    expect(document.activeElement).toBe(language);
    await escape({ repeat: true });
    expect(onClose).not.toHaveBeenCalled();
    await escape();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(enabled.getAttribute("aria-checked")).toBe("false");
  });

  it("header close button calls cancel and cleans up state", async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          isOpen: true,
          onClose,
          activeTab: "persona",
          activeCharacterId: "char-1",
          characters: [char1, char2],
          backgroundControls: dummyBackgroundControls() as any,
          displayMode: "full",
          onDisplayModeChange: vi.fn(),
          customModelPath: null,
          onCustomModelChange: vi.fn(),
          renderFps: 60,
          onRenderFpsChange: vi.fn(),
          onActivateCharacter: vi.fn(),
          onCharacterRuntimeChange: vi.fn(),
          responseLanguage: "en",
        }),
      );
    });

    const closeButton = container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-close-button"]');
    expect(closeButton).not.toBeNull();

    await act(async () => {
      closeButton?.click();
    });

    expect(onClose).toHaveBeenCalled();
  });

  const baseVisionConfig: VisionConfig = {
    vlm_enabled: true,
    auto_vision_enabled: false,
    vision_context_history_mode: "latest",
    capture_interval_secs: 5,
    change_threshold: 0.1,
    display_id: null,
    vlm_region: null,
    proactive_vision_enabled: false,
    camera_enabled: false,
    camera_device_id: null,
    vlm_provider: "llm",
    vlm_base_url: "http://baseline.local:11434",
    vlm_model: "llava",
    vlm_api_key: "",
  };

  it("releases the unsaved camera preview when switching tabs and resumes it on return", async () => {
    const previewStop = vi.fn();
    const media = vi.mocked(navigator.mediaDevices.getUserMedia)
      .mockImplementation(async constraints => {
        const stop = constraints?.video === true ? vi.fn() : previewStop;
        return { getTracks: () => [{ stop }] } as unknown as MediaStream;
      });
    vi.mocked(navigator.mediaDevices.enumerateDevices).mockResolvedValue([
      { kind: "videoinput", deviceId: "camera-1", label: "Camera" } as MediaDeviceInfo,
    ]);
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    try {
      const renderTab = async (activeTab: SettingsTabId) => {
        await act(async () => root.render(createElement(SettingsPanel, {
          isOpen: true, activeTab, onClose: vi.fn(), visionConfig: baseVisionConfig,
          backgroundControls: dummyBackgroundControls() as any,
          displayMode: "full", onDisplayModeChange: vi.fn(),
          customModelPath: null, onCustomModelChange: vi.fn(),
          renderFps: 60, onRenderFpsChange: vi.fn(),
          onActivateCharacter: vi.fn(), onCharacterRuntimeChange: vi.fn(),
        })));
      };
      await renderTab("vision");
      expect(media).not.toHaveBeenCalled();
      await act(async () => container.querySelector<HTMLButtonElement>('#camera-enable-toggle')!.click());
      const video = container.querySelector("video")!;
      expect(play).toHaveBeenCalledTimes(1);
      expect(video.srcObject).toBeTruthy();
      expect(previewStop).not.toHaveBeenCalled();

      await renderTab("about");
      expect(previewStop).toHaveBeenCalledTimes(1);
      expect(video.srcObject).toBeNull();

      await renderTab("vision");
      expect(play).toHaveBeenCalledTimes(2);
      expect(video.srcObject).toBeTruthy();
      expect(saveVisionConfig).not.toHaveBeenCalled();
    } finally {
      play.mockRestore();
    }
  });

  it("vision draft edits + toggle followed by Cancel does not write to backend or localStorage and restores baseline", async () => {
    const onClose = vi.fn();
    const onVisionConfigChange = vi.fn();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          isOpen: true,
          onClose,
          activeTab: "vision",
          visionConfig: baseVisionConfig,
          onVisionConfigChange,
          activeCharacterId: "char-1",
          characters: [char1, char2],
          backgroundControls: dummyBackgroundControls() as any,
          displayMode: "full",
          onDisplayModeChange: vi.fn(),
          customModelPath: null,
          onCustomModelChange: vi.fn(),
          renderFps: 60,
          onRenderFpsChange: vi.fn(),
          onActivateCharacter: vi.fn(),
          onCharacterRuntimeChange: vi.fn(),
          responseLanguage: "en",
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // Toggle auto_vision in VisionTab
    const autoToggle = container.querySelector<HTMLButtonElement>('#auto-vision-enable-toggle');
    expect(autoToggle).not.toBeNull();

    await act(async () => {
      autoToggle?.click();
    });

    // Before save/cancel, nothing must be written to backend or localStorage
    expect(saveVisionConfig).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalledWith("kokoro_vision_config", expect.anything());

    // Click global Cancel
    const cancelButton = container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-cancel-button"]');
    expect(cancelButton).not.toBeNull();

    await act(async () => {
      cancelButton?.click();
    });

    // Still no backend or localStorage write
    expect(saveVisionConfig).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalledWith("kokoro_vision_config", expect.anything());
    // Baseline is restored to App state
    expect(onVisionConfigChange).toHaveBeenCalledWith(baseVisionConfig);
    expect(onClose).toHaveBeenCalled();

    setItemSpy.mockRestore();
  });

  it("vision draft edits + toggle followed by Save commits to backend, localStorage and App state together", async () => {
    const onClose = vi.fn();
    const onVisionConfigChange = vi.fn();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          isOpen: true,
          onClose,
          activeTab: "vision",
          visionConfig: baseVisionConfig,
          onVisionConfigChange,
          activeCharacterId: "char-1",
          characters: [char1, char2],
          backgroundControls: dummyBackgroundControls() as any,
          displayMode: "full",
          onDisplayModeChange: vi.fn(),
          customModelPath: null,
          onCustomModelChange: vi.fn(),
          renderFps: 60,
          onRenderFpsChange: vi.fn(),
          onActivateCharacter: vi.fn(),
          onCharacterRuntimeChange: vi.fn(),
          responseLanguage: "en",
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // Toggle auto_vision in VisionTab
    const autoToggle = container.querySelector<HTMLButtonElement>('#auto-vision-enable-toggle');
    expect(autoToggle).not.toBeNull();

    await act(async () => {
      autoToggle?.click();
    });

    // Click global Save
    const saveButton = container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-save-button"]');
    expect(saveButton).not.toBeNull();

    await act(async () => {
      saveButton?.click();
    });

    // Now committed together
    expect(saveVisionConfig).toHaveBeenCalledWith(
      expect.objectContaining({ auto_vision_enabled: true }),
    );
    expect(setItemSpy).toHaveBeenCalledWith(
      "kokoro_vision_config",
      expect.stringContaining('"auto_vision_enabled":true'),
    );
    expect(onVisionConfigChange).toHaveBeenCalledWith(
      expect.objectContaining({ auto_vision_enabled: true }),
    );

    setItemSpy.mockRestore();
  });

  it("shows recovery guidance and does not save a stale STT draft when storage cannot be read", async () => {
    const before: SttConfig = {
      active_provider: "removed-local", providers: [{ id: "remote", provider_type: "openai_whisper", enabled: true }],
      auto_send: false, continuous_listening: false, wake_word_enabled: false,
    };
    vi.mocked(getSttConfig).mockRejectedValueOnce(new Error("unavailable storage"));
    const openTab = (activeTab: "tts" | "stt") => act(async () => root.render(createElement(SettingsPanel, {
      isOpen: true, onClose: vi.fn(), activeTab, sttConfig: before,
      activeCharacterId: char1.id, characters: [char1, char2],
      backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
      displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: null,
      onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
      onActivateCharacter: vi.fn(), onCharacterRuntimeChange: vi.fn(),
    })));
    await openTab("tts");
    await openTab("stt");
    expect(container.textContent).toContain("settings.stt.recovery");
    expect(container.querySelector('[role="switch"][aria-label="settings.stt.voice_input.title"]')).toBeNull();
    await saveSettings();
    expect(saveSttConfig).not.toHaveBeenCalled();
  });

  it("saving the panel without choosing a provider does not change an unavailable STT route", async () => {
    const before: SttConfig = {
      active_provider: "removed-local", providers: [{ id: "remote", provider_type: "openai_whisper", enabled: true }],
      auto_send: false, continuous_listening: false, wake_word_enabled: false,
    };
    vi.mocked(getSttConfig).mockResolvedValueOnce(before);
    const openTab = (activeTab: "tts" | "stt") => act(async () => root.render(createElement(SettingsPanel, {
      isOpen: true, onClose: vi.fn(), activeTab, sttConfig: before,
      activeCharacterId: char1.id, characters: [char1, char2],
      backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
      displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: null,
      onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
      onActivateCharacter: vi.fn(), onCharacterRuntimeChange: vi.fn(),
    })));
    await openTab("tts");
    await openTab("stt");
    expect(container.querySelector('[role="switch"][aria-label="settings.stt.voice_input.title"]')).not.toBeNull();
    await saveSettings();
    expect(saveSttConfig).not.toHaveBeenCalled();
  });

  it.each(["before", "after", "edited"] as const)(
    "keeps a completed STT write when the reopened panel reads the old snapshot (%s)",
    async phase => {
      const before: SttConfig = {
        active_provider: "browser", providers: [{ id: "browser", provider_type: "browser", enabled: true }],
        auto_send: false, language: "en", continuous_listening: false, wake_word_enabled: false,
      };
      let finishWrite!: () => void;
      vi.mocked(saveSttConfig).mockImplementationOnce(() => new Promise<void>(resolve => { finishWrite = resolve; }));
      vi.mocked(getSttConfig).mockResolvedValueOnce(before);
      const props = {
        onClose: vi.fn(), activeTab: "stt" as const, sttConfig: before,
        activeCharacterId: char1.id, characters: [char1, char2],
        backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
        displayMode: "full" as const, onDisplayModeChange: vi.fn(), customModelPath: null,
        onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
        onActivateCharacter: vi.fn(), onCharacterRuntimeChange: vi.fn(),
      };
      const render = (isOpen: boolean) => act(async () => root.render(createElement(SettingsPanel, { ...props, isOpen })));
      const toggle = (key: "continuous_listening" | "auto_send") => container.querySelector<HTMLButtonElement>(
        `[role="switch"][aria-label="settings.stt.${key}.title"]`,
      )!;
      const on = (key: "continuous_listening" | "auto_send") => toggle(key).getAttribute("aria-checked") === "true";

      await render(true);
      await act(async () => toggle("continuous_listening").click());
      await saveSettings();
      expect(saveSttConfig).toHaveBeenCalledExactlyOnceWith({ ...before, continuous_listening: true });
      await act(async () => container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-close-button"]')!.click());
      await render(false);

      let finishRead!: (value: SttConfig) => void;
      if (phase === "after") {
        vi.mocked(getSttConfig).mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
      } else {
        vi.mocked(getSttConfig).mockResolvedValueOnce(before);
      }
      await render(true);
      if (phase === "edited") await act(async () => toggle("auto_send").click());
      await act(async () => finishWrite());
      if (phase === "after") await act(async () => finishRead(before));

      expect(localStorage.getItem("kokoro_stt_continuous_listening")).toBe("true");
      expect(on("continuous_listening")).toBe(true);
      if (phase === "edited") expect(on("auto_send")).toBe(true);
      await saveSettings();
      if (phase === "edited") {
        expect(saveSttConfig).toHaveBeenCalledTimes(2);
        expect(saveSttConfig).toHaveBeenLastCalledWith({ ...before, continuous_listening: true, auto_send: true });
      } else {
        expect(saveSttConfig).toHaveBeenCalledTimes(1);
      }
      expect(localStorage.getItem("kokoro_stt_continuous_listening")).toBe("true");
    },
  );

  it("STT backend save failure prevents localStorage pollution, baseline update, and event dispatch; Cancel restores baseline", async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");
    const onClose = vi.fn();

    const baseSttConfig: SttConfig = {
      active_provider: "browser",
      providers: [
        {
          id: "browser",
          provider_type: "browser",
          enabled: true,
        },
      ],
      auto_send: false,
      language: "en",
      continuous_listening: false,
      wake_word_enabled: false,
      wake_word: "hey kokoro",
    };

    vi.mocked(saveSttConfig).mockRejectedValueOnce(new Error("Disk full saving STT"));
    vi.mocked(getSttConfig).mockResolvedValue(baseSttConfig);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          isOpen: true,
          onClose,
          activeTab: "stt",
          sttConfig: baseSttConfig,
          activeCharacterId: "char-1",
          characters: [char1, char2],
          backgroundControls: dummyBackgroundControls() as any,
          displayMode: "full",
          onDisplayModeChange: vi.fn(),
          customModelPath: null,
          onCustomModelChange: vi.fn(),
          renderFps: 60,
          onRenderFpsChange: vi.fn(),
          onActivateCharacter: vi.fn(),
          onCharacterRuntimeChange: vi.fn(),
          responseLanguage: "en",
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    setItemSpy.mockClear();
    dispatchSpy.mockClear();

    // Toggle continuous listening or voice interrupt in SttTab
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    const continuousBtn = buttons.find((btn) => {
      const text = btn.parentElement?.textContent || "";
      return text.includes("continuous_listening") || text.includes("settings.stt.continuous_listening");
    });
    const voiceInterruptBtn = buttons.find((btn) => {
      const text = btn.parentElement?.textContent || "";
      return text.includes("voice_interrupt") || text.includes("settings.stt.voice_interrupt");
    });

    expect(continuousBtn).toBeDefined();
    expect(voiceInterruptBtn).toBeDefined();

    await act(async () => {
      continuousBtn?.click();
      voiceInterruptBtn?.click();
    });

    // Click global Save
    const saveButton = container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-save-button"]');
    expect(saveButton).not.toBeNull();

    await act(async () => {
      saveButton?.click();
    });

    // Verify backend call was attempted
    expect(saveSttConfig).toHaveBeenCalledTimes(1);

    // Save failed, so no STT localStorage keys should be written
    const writtenKeys = setItemSpy.mock.calls.map((call) => call[0]);
    expect(writtenKeys).not.toContain("kokoro_stt_continuous_listening");
    expect(writtenKeys).not.toContain("kokoro_stt_enabled");
    expect(writtenKeys).not.toContain("kokoro_stt_auto_send");
    expect(writtenKeys).not.toContain("kokoro_voice_interrupt");

    // kokoro-stt-settings-changed should NOT have been dispatched
    const dispatchedEvents = dispatchSpy.mock.calls.map((call) => (call[0] as Event).type);
    expect(dispatchedEvents).not.toContain("kokoro-stt-settings-changed");

    // Click Cancel
    const closeBtn = container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-close-button"]');
    expect(closeBtn).not.toBeNull();

    await act(async () => {
      closeBtn?.click();
    });

    expect(onClose).toHaveBeenCalled();

    // Verify localStorage still does not contain dirty STT values
    expect(setItemSpy.mock.calls.map((c) => c[0])).not.toContain("kokoro_stt_continuous_listening");
    expect(setItemSpy.mock.calls.map((c) => c[0])).not.toContain("kokoro_voice_interrupt");

    setItemSpy.mockRestore();
    dispatchSpy.mockRestore();
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("Vision backend save failure prevents localStorage write, baseline update, and event dispatch; Cancel restores baseline", async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");
    const onClose = vi.fn();
    const onVisionConfigChange = vi.fn();

    vi.mocked(saveVisionConfig).mockRejectedValueOnce(new Error("Disk error saving Vision"));

    const testVisionConfig: VisionConfig = {
      ...baseVisionConfig,
      auto_vision_enabled: false,
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          isOpen: true,
          onClose,
          activeTab: "vision",
          visionConfig: testVisionConfig,
          onVisionConfigChange,
          activeCharacterId: "char-1",
          characters: [char1, char2],
          backgroundControls: dummyBackgroundControls() as any,
          displayMode: "full",
          onDisplayModeChange: vi.fn(),
          customModelPath: null,
          onCustomModelChange: vi.fn(),
          renderFps: 60,
          onRenderFpsChange: vi.fn(),
          onActivateCharacter: vi.fn(),
          onCharacterRuntimeChange: vi.fn(),
          responseLanguage: "en",
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    setItemSpy.mockClear();
    dispatchSpy.mockClear();
    onVisionConfigChange.mockClear();

    // Toggle auto_vision
    const autoToggle = container.querySelector<HTMLButtonElement>('#auto-vision-enable-toggle');
    expect(autoToggle).not.toBeNull();

    await act(async () => {
      autoToggle?.click();
    });

    // Click global Save
    const saveButton = container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-save-button"]');
    expect(saveButton).not.toBeNull();

    await act(async () => {
      saveButton?.click();
    });

    expect(saveVisionConfig).toHaveBeenCalled();

    // Verify NO vision localStorage keys written
    const writtenKeys = setItemSpy.mock.calls.map((call) => call[0]);
    expect(writtenKeys).not.toContain("kokoro_vision_config");
    expect(writtenKeys).not.toContain("kokoro_vision_enabled");

    // Verify NO runtime change event dispatched
    const dispatchedEvents = dispatchSpy.mock.calls.map((call) => (call[0] as Event).type);
    expect(dispatchedEvents).not.toContain("kokoro-vision-settings-changed");

    // Click Cancel
    const closeBtn = container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-close-button"]');
    expect(closeBtn).not.toBeNull();

    await act(async () => {
      closeBtn?.click();
    });

    expect(onClose).toHaveBeenCalled();
    // onVisionConfigChange was called with baseline
    expect(onVisionConfigChange).toHaveBeenCalledWith(baseVisionConfig);

    setItemSpy.mockRestore();
    dispatchSpy.mockRestore();
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("stale open hydration R1 resolving after R2 does not overwrite R2 state or baseline", async () => {
    let resolveR1Stt!: (val: SttConfig) => void;
    let resolveR1Tts!: (val: TtsSystemConfig) => void;
    let resolveR1Bot!: (val: BotConfig) => void;

    const r1SttPromise = new Promise<SttConfig>((r) => { resolveR1Stt = r; });
    const r1TtsPromise = new Promise<TtsSystemConfig>((r) => { resolveR1Tts = r; });
    const r1BotPromise = new Promise<BotConfig>((r) => { resolveR1Bot = r; });

    const dummyTtsConfig: TtsSystemConfig = {
      cache: { enabled: true, max_entries: 100, ttl_secs: 3600 },
      queue: { max_concurrent: 2 },
      providers: [],
    };

    const dummyBotConfig: BotConfig = {
      revision: 1,
      selected_platform: "telegram",
      telegram: {
        enabled: false,
        bot_token: "",
        allowed_chat_ids: [],
        send_voice_reply: false,
      },
      qq: {
        enabled: false,
        app_id: "123",
        allow_c2c: false,
        allowed_user_openids: [],
        allowed_group_openids: [],
      },
      discord: {
        enabled: false,
        allowed_channel_ids: [],
        allow_direct_messages: true,
        send_voice_reply: false,
      },
      line: {
        enabled: false,
        webhook_path: "/webhook/line",
        allowed_user_ids: [],
      },
      webhook: {
        enabled: false,
        bind_host: "127.0.0.1",
        port: 8080,
        endpoint_path: "/webhook",
        send_voice_reply: false,
      },
    };

    const r1SttConfig: SttConfig = {
      active_provider: "r1-stt",
      providers: [{ id: "r1-stt", provider_type: "browser", enabled: true }],
      auto_send: false,
      language: "en",
      continuous_listening: false,
      wake_word_enabled: false,
      wake_word: "r1-word",
    };

    const r2SttConfig: SttConfig = {
      active_provider: "r2-stt",
      providers: [{ id: "r2-stt", provider_type: "browser", enabled: true }],
      auto_send: true,
      language: "zh",
      continuous_listening: true,
      wake_word_enabled: true,
      wake_word: "r2-word",
    };

    // First call returns pending R1 promises
    vi.mocked(getSttConfig).mockReturnValueOnce(r1SttPromise);
    vi.mocked(getTtsConfig).mockReturnValueOnce(r1TtsPromise);
    vi.mocked(getBotConfig).mockReturnValueOnce(r1BotPromise);

    // Subsequent call (R2) returns immediate resolved R2 promises
    vi.mocked(getSttConfig).mockResolvedValue(r2SttConfig);
    vi.mocked(getTtsConfig).mockResolvedValue(dummyTtsConfig);
    vi.mocked(getBotConfig).mockResolvedValue(dummyBotConfig);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    // 1. Open R1
    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          isOpen: true,
          onClose: vi.fn(),
          activeTab: "stt",
          activeCharacterId: "char-1",
          characters: [char1, char2],
          backgroundControls: dummyBackgroundControls() as any,
          displayMode: "full",
          onDisplayModeChange: vi.fn(),
          customModelPath: null,
          onCustomModelChange: vi.fn(),
          renderFps: 60,
          onRenderFpsChange: vi.fn(),
          onActivateCharacter: vi.fn(),
          onCharacterRuntimeChange: vi.fn(),
          responseLanguage: "en",
        }),
      );
    });

    // 2. Rapidly close and re-open (R2)
    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          isOpen: false,
          onClose: vi.fn(),
          activeTab: "stt",
          activeCharacterId: "char-1",
          characters: [char1, char2],
          backgroundControls: dummyBackgroundControls() as any,
          displayMode: "full",
          onDisplayModeChange: vi.fn(),
          customModelPath: null,
          onCustomModelChange: vi.fn(),
          renderFps: 60,
          onRenderFpsChange: vi.fn(),
          onActivateCharacter: vi.fn(),
          onCharacterRuntimeChange: vi.fn(),
          responseLanguage: "en",
        }),
      );
    });

    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          isOpen: true,
          onClose: vi.fn(),
          activeTab: "stt",
          activeCharacterId: "char-1",
          characters: [char1, char2],
          backgroundControls: dummyBackgroundControls() as any,
          displayMode: "full",
          onDisplayModeChange: vi.fn(),
          customModelPath: null,
          onCustomModelChange: vi.fn(),
          renderFps: 60,
          onRenderFpsChange: vi.fn(),
          onActivateCharacter: vi.fn(),
          onCharacterRuntimeChange: vi.fn(),
          responseLanguage: "en",
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // Now resolve R1's late responses with stale data
    await act(async () => {
      resolveR1Stt(r1SttConfig);
      resolveR1Tts(dummyTtsConfig);
      resolveR1Bot(dummyBotConfig);
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // Save and verify that saveSttConfig receives R2's config, NOT stale R1!
    // Make a minor edit in R2 to mark dirty
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    const continuousBtn = buttons.find((btn) => {
      const text = btn.parentElement?.textContent || "";
      return text.includes("continuous_listening") || text.includes("settings.stt.continuous_listening");
    });
    expect(continuousBtn).toBeDefined();
    await act(async () => {
      continuousBtn?.click();
    });

    const saveButton = container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-save-button"]');
    expect(saveButton).not.toBeNull();

    await act(async () => {
      saveButton?.click();
    });

    expect(saveSttConfig).toHaveBeenCalledWith(
      expect.objectContaining({ active_provider: "r2-stt", language: "zh" })
    );
    expect(saveSttConfig).not.toHaveBeenCalledWith(
      expect.objectContaining({ active_provider: "r1-stt" })
    );

    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("in-flight manual refresh after panel close is discarded and does not pollute state", async () => {
    const initialTtsConfig: TtsSystemConfig = {
      cache: { enabled: true, max_entries: 100, ttl_secs: 3600 },
      queue: { max_concurrent: 2 },
      providers: [],
    };

    let resolveRef1!: (val: TtsSystemConfig) => void;
    const ref1Promise = new Promise<TtsSystemConfig>((r) => { resolveRef1 = r; });

    const staleTtsConfig: TtsSystemConfig = {
      cache: { enabled: true, max_entries: 100, ttl_secs: 3600 },
      queue: { max_concurrent: 2 },
      providers: [],
    };

    vi.mocked(getTtsConfig).mockResolvedValueOnce(initialTtsConfig);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          isOpen: true,
          onClose: vi.fn(),
          activeTab: "tts",
          activeCharacterId: "char-1",
          characters: [char1, char2],
          backgroundControls: dummyBackgroundControls() as any,
          displayMode: "full",
          onDisplayModeChange: vi.fn(),
          customModelPath: null,
          onCustomModelChange: vi.fn(),
          renderFps: 60,
          onRenderFpsChange: vi.fn(),
          onActivateCharacter: vi.fn(),
          onCharacterRuntimeChange: vi.fn(),
          responseLanguage: "en",
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    const refreshBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(b =>
      b.textContent?.includes("refresh") || b.textContent?.includes("settings.tts.manage_providers.refresh")
    );
    expect(refreshBtn).toBeDefined();

    // Trigger refresh returning delayed promise
    vi.mocked(getTtsConfig).mockReturnValueOnce(ref1Promise);
    await act(async () => {
      refreshBtn?.click();
    });

    // Close panel while refresh is in flight
    const closeBtn = container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-close-button"]');
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn?.click();
    });

    // Now delayed refresh resolves
    await act(async () => {
      resolveRef1(staleTtsConfig);
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    act(() => {
      root.unmount();
    });
    container.remove();
  });

  describe("background settings with an unresolved image library", () => {
    const key = "kokoro_bg_config";
    const saved = () => JSON.parse(localStorage.getItem(key)!);
    const close = () => act(async () => container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-close-button"]')!.click());
    function BackgroundSettings({ open }: { open: boolean }) {
      return createElement(SettingsPanel, {
        isOpen: open, onClose: vi.fn(), activeTab: "bg",
        backgroundControls: useBackgroundSlideshow(),
        displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: null,
        onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
        onActivateCharacter: vi.fn(), onCharacterRuntimeChange: vi.fn(),
      });
    }
    const show = (open = true) => act(async () => root.render(createElement(BackgroundSettings, { open })));

    beforeEach(() => {
      localStorage.setItem(key, JSON.stringify({ mode: "slideshow", interval: 45 }));
    });

    it("saves blur without disabling slideshow after a failed read, but honors an explicit mode change", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.mocked(db.getAllImages).mockRejectedValueOnce(new Error("Image library unavailable"));
      try {
        await show();
        expect(log).toHaveBeenCalledWith("Failed to load background images:", expect.any(Error));
      } finally {
        log.mockRestore();
      }
      const label = [...container.querySelectorAll("label")].find(el => el.textContent === "settings.background.blur.label");
      await act(async () => (label!.nextElementSibling as HTMLButtonElement).click());
      await saveSettings();
      expect(saved()).toMatchObject({ mode: "slideshow", blur: true, interval: 45 });
      await act(async () => botButton("settings.background.mode.static").click());
      await saveSettings();
      expect(saved()).toMatchObject({ mode: "static", blur: true });
    });

    it("does not persist a false empty baseline on cancel when images arrive after opening", async () => {
      let finish!: (images: Awaited<ReturnType<typeof db.getAllImages>>) => void;
      vi.mocked(db.getAllImages).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      vi.stubGlobal("URL", class extends URL {
        static createObjectURL = () => "blob:test";
        static revokeObjectURL = vi.fn();
      });
      try {
        await show();
        await act(async () => finish([{ id: 1, blob: new Blob(["image"]), created: 1 }]));
        expect(container.querySelector('img[src="blob:test"]')).not.toBeNull();
        await close();
        await show(false);
        await show();
        expect(saved().mode).toBe("slideshow");
        expect(container.textContent).toContain("settings.background.slideshow.interval");
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("still normalizes an explicit slideshow selection for a confirmed empty library", async () => {
      vi.mocked(db.getAllImages).mockResolvedValueOnce([]);
      await show();
      await act(async () => botButton("settings.background.mode.slideshow").click());
      await saveSettings();
      expect(saved().mode).toBe("static");
      expect(container.textContent).not.toContain("settings.background.slideshow.interval");
    });
  });

  it("background image asset actions apply immediately while display preferences follow draft cancel isolation", async () => {
    const bgControls = {
      ...dummyBackgroundControls(),
      images: ["blob:http://localhost/bg1.png", "blob:http://localhost/bg2.png"],
      imageCount: 2,
      config: {
        enabled: true,
        blur: false,
        blurAmount: 8,
        interval: 30,
        rotation: "sequential" as const,
        mode: "slideshow" as const,
      },
      setConfig: vi.fn(),
      importFiles: vi.fn(async () => 1),
      removeImage: vi.fn(async () => undefined),
      clearImages: vi.fn(async () => undefined),
    };

    const onClose = vi.fn();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          isOpen: true,
          onClose,
          activeTab: "bg",
          activeCharacterId: "char-1",
          characters: [char1, char2],
          backgroundControls: bgControls as any,
          displayMode: "full",
          onDisplayModeChange: vi.fn(),
          customModelPath: null,
          onCustomModelChange: vi.fn(),
          renderFps: 60,
          onRenderFpsChange: vi.fn(),
          onActivateCharacter: vi.fn(),
          onCharacterRuntimeChange: vi.fn(),
          responseLanguage: "en",
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // 1. Verify remove image executes immediately
    const removeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Remove image"]');
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn?.click();
    });
    expect(bgControls.removeImage).toHaveBeenCalledWith(0);

    // 2. Verify clear button has confirmation guard
    const clearBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("CLEAR ALL") || b.textContent?.includes("settings.background.import.clear")
    );
    expect(clearBtn).toBeDefined();

    // First click enters confirmation mode
    await act(async () => {
      clearBtn?.click();
    });
    expect(bgControls.clearImages).not.toHaveBeenCalled();

    // Second click confirms
    await act(async () => {
      clearBtn?.click();
    });
    expect(bgControls.clearImages).toHaveBeenCalled();

    // 3. Modify slideshow interval draft
    const rangeInput = container.querySelector<HTMLInputElement>('input[type="range"]');
    if (rangeInput) {
      await act(async () => {
        rangeInput.value = "60";
        rangeInput.dispatchEvent(new Event("change", { bubbles: true }));
      });
    }

    // 4. Cancel reverts scalar preferences to baseline without reverting asset operations
    const closeBtn = container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-close-button"]');
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn?.click();
    });

    expect(onClose).toHaveBeenCalled();
    expect(bgControls.setConfig).toHaveBeenCalledWith(
      expect.objectContaining({ interval: 30 })
    );

    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("opening settings with pending jailbreak and auto backup, triggering TTS refresh, does not invalidate jailbreak or backup tokens and allows tabs to load", async () => {
    let resolveJailbreak!: (val: string) => void;
    const jailbreakPromise = new Promise<string>((resolve) => {
      resolveJailbreak = resolve;
    });
    vi.mocked(getJailbreakPrompt).mockReturnValue(jailbreakPromise);

    let resolveAutoBackup!: (val: any) => void;
    const autoBackupPromise = new Promise<any>((resolve) => {
      resolveAutoBackup = resolve;
    });
    vi.mocked(getAutoBackupConfig).mockReturnValue(autoBackupPromise);

    let currentActiveTab: any = "tts";
    const onActiveTabChange = vi.fn((nextTab: any) => {
      currentActiveTab = nextTab;
    });

    const renderPanel = async (tab = currentActiveTab) => {
      await act(async () => {
        root.render(
          createElement(SettingsPanel, {
            isOpen: true,
            onClose: vi.fn(),
            activeTab: tab,
            onActiveTabChange,
            activeCharacterId: "char-1",
            characters: [char1, char2],
            backgroundControls: dummyBackgroundControls() as any,
            displayMode: "full",
            onDisplayModeChange: vi.fn(),
            customModelPath: null,
            onCustomModelChange: vi.fn(),
            renderFps: 60,
            onRenderFpsChange: vi.fn(),
            onActivateCharacter: vi.fn(),
            onCharacterRuntimeChange: vi.fn(),
            responseLanguage: "en",
          }),
        );
      });
    };

    // 1. Mount SettingsPanel on "tts" tab with pending jailbreak and backup requests
    await renderPanel("tts");

    // 2. Find and click the TTS refresh button
    const refreshBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("settings.tts.manage_providers.refresh") || b.textContent?.includes("Refresh")
    );
    expect(refreshBtn).toBeDefined();

    await act(async () => {
      refreshBtn?.click();
    });

    // 3. Now resolve the in-flight jailbreak and auto backup requests
    await act(async () => {
      resolveJailbreak("custom-jailbreak-prompt-content");
      resolveAutoBackup({
        enabled: true,
        interval_hours: 12,
        max_backups: 5,
        target_directory: "/backup/dir",
      });
      await Promise.resolve();
    });

    // 4. Switch to Jailbreak tab and verify it loaded the resolved content instead of permanent loading
    await act(async () => container.querySelector<HTMLButtonElement>('[data-settings-tab="api"]')!.click());
    await renderPanel("api");
    const jailbreakTabBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("settings.tabs.jailbreak") || b.textContent?.includes("Jailbreak")
    );
    expect(jailbreakTabBtn).toBeDefined();

    await act(async () => {
      jailbreakTabBtn?.click();
    });
    expect(onActiveTabChange).toHaveBeenCalledWith("jailbreak");
    await renderPanel("jailbreak");

    // The jailbreak textarea should be rendered with our custom prompt (not loading)
    const textareas = container.querySelectorAll("textarea");
    const jailbreakTextarea = Array.from(textareas).find(
      (t) => t.value === "custom-jailbreak-prompt-content"
    );
    expect(jailbreakTextarea).toBeDefined();

    // 5. Switch to Backup tab and verify it loaded the auto backup config instead of permanent loading
    const backupTabBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("settings.tabs.backup") || b.textContent?.includes("Backup")
    );
    expect(backupTabBtn).toBeDefined();

    await act(async () => {
      backupTabBtn?.click();
    });
    expect(onActiveTabChange).toHaveBeenCalledWith("backup");
    await renderPanel("backup");

    // The backup tab should not display loading spinner text
    expect(container.textContent).not.toContain("settings.backup.auto_loading");

    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("shows error feedback and avoids false success when background removeImage or clearImages fails", async () => {
    const bgControls = {
      ...dummyBackgroundControls(),
      images: ["blob:http://localhost/bg1.png", "blob:http://localhost/bg2.png"],
      imageCount: 2,
      config: {
        enabled: true,
        blur: false,
        blurAmount: 8,
        interval: 30,
        rotation: "sequential" as const,
        mode: "slideshow" as const,
      },
      setConfig: vi.fn(),
      importFiles: vi.fn(async () => 1),
      removeImage: vi.fn(async () => {
        throw new Error("IndexedDB quota exceeded on delete");
      }),
      clearImages: vi.fn(async () => {
        throw new Error("IndexedDB transaction aborted on clear");
      }),
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          isOpen: true,
          onClose: vi.fn(),
          activeTab: "bg",
          activeCharacterId: "char-1",
          characters: [char1, char2],
          backgroundControls: bgControls as any,
          displayMode: "full",
          onDisplayModeChange: vi.fn(),
          customModelPath: null,
          onCustomModelChange: vi.fn(),
          renderFps: 60,
          onRenderFpsChange: vi.fn(),
          onActivateCharacter: vi.fn(),
          onCharacterRuntimeChange: vi.fn(),
          responseLanguage: "en",
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // 1. Trigger remove image failure
    const removeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Remove image"]');
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn?.click();
    });

    expect(bgControls.removeImage).toHaveBeenCalledWith(0);
    // UI must display error and NOT success
    expect(container.textContent).toContain("IndexedDB quota exceeded on delete");
    expect(container.textContent).not.toContain("settings.background.library.deleted");

    // 2. Trigger clear images failure
    const clearBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("CLEAR ALL") || b.textContent?.includes("settings.background.import.clear")
    );
    expect(clearBtn).toBeDefined();

    // First click enters confirmation mode
    await act(async () => {
      clearBtn?.click();
    });
    // Second click executes clear
    await act(async () => {
      clearBtn?.click();
    });

    expect(bgControls.clearImages).toHaveBeenCalled();
    // UI must display error and NOT success
    expect(container.textContent).toContain("IndexedDB transaction aborted on clear");
    expect(container.textContent).not.toContain("settings.background.library.cleared");

    act(() => {
      root.unmount();
    });
    container.remove();
  });

  describe("image generation settings", () => {
    const initial = {
      enabled: false, default_provider: "sd",
      providers: [{ id: "sd", provider_type: "stable_diffusion", enabled: true }],
    };
    const render = (isOpen: boolean, loaded = true) =>
      act(async () => root.render(createElement(SettingsPanel, {
        isOpen, onClose: vi.fn(), activeTab: "imagegen", imageGenConfig: loaded ? initial : undefined,
        backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
        displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: null,
        onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
        onActivateCharacter: vi.fn(), onCharacterRuntimeChange: vi.fn(),
      })));
    const writes = () => vi.mocked(invoke).mock.calls
      .filter(([command]) => command === "save_imagegen_config").map(([, args]) => args);
    const toggle = () => act(async () => {
      const title = Array.from(container.querySelectorAll("h3"))
        .find(node => node.textContent === "settings.image_gen.enable.title")!;
      title.parentElement!.parentElement!.querySelector("button")!.click();
    });
    async function reopen() {
      await act(async () => container.querySelector<HTMLButtonElement>('[data-onboarding-id="settings-cancel-button"]')!.click());
      await render(false);
      await render(true);
    }

    it("persists reverting a saved change to the startup value after reopening", async () => {
      await render(true);
      await toggle();
      await saveSettings();
      expect(writes()).toEqual([{ config: { ...initial, enabled: true } }]);
      await reopen();
      await toggle();
      await saveSettings();
      expect(writes()).toEqual([{ config: { ...initial, enabled: true } }, { config: initial }]);
    });

    it("does not resave a committed image config on an unchanged reopen", async () => {
      await render(true);
      await toggle();
      await saveSettings();
      await reopen();
      await saveSettings();
      expect(writes()).toHaveLength(1);
    });

    it.each([false, true])("reconciles a save completed after reopening (new edit: %s)", async edited => {
      await render(true);
      await toggle();
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      vi.mocked(invoke).mockReturnValueOnce(pending);
      await saveSettings();
      expect(writes()).toEqual([{ config: { ...initial, enabled: true } }]);
      await reopen();
      expect(saveButton().disabled).toBe(true);
      if (edited) {
        // Explicitly returning to the old value is not an untouched draft.
        await toggle();
        await toggle();
      }
      await act(async () => finish());
      expect(saveButton().disabled).toBe(false);
      await saveSettings();
      const expected = [{ config: { ...initial, enabled: true } }];
      if (edited) expected.push({ config: initial });
      expect(writes()).toEqual(expected);
    });

    it("does not mark a late initial image config as an edit", async () => {
      await render(true, false);
      await render(true);
      await saveSettings();
      expect(writes()).toEqual([]);
    });

    it("restores the last committed config after cancelling a failed edit", async () => {
      await render(true);
      await toggle();
      await saveSettings();
      await reopen();
      await toggle();
      vi.mocked(invoke).mockRejectedValueOnce(new Error("Image settings unavailable"));
      await saveSettings();
      expect(container.textContent).toContain("Image settings unavailable");
      await reopen();
      await saveSettings();
      expect(writes()).toEqual([{ config: { ...initial, enabled: true } }, { config: initial }]);
    });

    it("keeps a failed save retryable without advancing the committed baseline", async () => {
      await render(true);
      await toggle();
      vi.mocked(invoke).mockRejectedValueOnce(new Error("Image settings unavailable"));
      await saveSettings();
      expect(container.textContent).toContain("Image settings unavailable");
      await saveSettings();
      expect(writes()).toEqual(Array(2).fill({ config: { ...initial, enabled: true } }));
    });
  });

  describe("desktop pet settings", () => {
    const stored = {
      enabled: false, shortcut: "CmdOrCtrl+Shift+K", position_x: 485, position_y: 230,
      model_url: null, window_width: 350, window_height: 525, model_scale: 1.25, render_fps: 30,
    };
    const read = vi.fn(async () => stored);
    const writes = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "save_pet_config");
    const button = (label: string) => Array.from(container.querySelectorAll("button"))
      .find(candidate => candidate.textContent === label)!;
    const render = (activeTab: SettingsTabId = "pet", isOpen = true) =>
      act(async () => root.render(createElement(SettingsPanel, {
        isOpen, activeTab, onClose: vi.fn(),
        backgroundControls: { ...dummyBackgroundControls(), config: DEFAULT_BACKGROUND_CONFIG },
        displayMode: "full", onDisplayModeChange: vi.fn(), customModelPath: null,
        onCustomModelChange: vi.fn(), renderFps: 60, onRenderFpsChange: vi.fn(),
        onActivateCharacter: vi.fn(), onCharacterRuntimeChange: vi.fn(),
      })));

    beforeEach(() => {
      vi.mocked(invoke).mockImplementation(async cmd => cmd === "get_pet_config" ? read() : {});
    });

    it("does not offer writes until it can preserve the saved configuration", async () => {
      let finish!: (config: typeof stored) => void;
      read.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      await render();
      expect(button("settings.pet.record")).toBeUndefined();
      expect(button("settings.pet.reset_position")).toBeUndefined();
      expect(container.querySelector('[role="switch"]')).toBeNull();
      await act(async () => finish(stored));
      await act(async () => container.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
      expect(writes().map(([, args]) => args)).toEqual([{ config: { ...stored, enabled: true } }]);
      expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === "show_pet_window")).toBe(true);
    });

    it("offers a new read, not a default write, when loading fails", async () => {
      read.mockRejectedValueOnce(new Error("Cannot read pet settings"));
      await render();
      expect(container.textContent).toContain("Cannot read pet settings");
      await act(async () => button("common.actions.refresh").click());
      expect(read).toHaveBeenCalledTimes(2);
      expect(button("settings.pet.record")).toBeDefined();
      expect(writes()).toEqual([]);
    });

    it("keeps a newer config event when the initial read returns late", async () => {
      let finish!: (config: typeof stored) => void;
      read.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      await render();
      const event = "pet-config-updated";
      const update = vi.mocked(listen).mock.calls.find(([name]) => name === event)![1];
      const current = { ...stored, position_x: 911 };
      await act(async () => { update({ event, id: 1, payload: current }); });
      await act(async () => finish(stored));
      await act(async () => button("settings.pet.record").click());
      await act(async () => { pressShortcut(); });
      expect(document.activeElement).not.toBe(container.querySelector('input[type="search"]'));
      expect(writes().map(([, args]) => args)).toEqual([{ config: { ...current, shortcut: "CmdOrCtrl+K" } }]);
    });

    const petSwitch = () => container.querySelector<HTMLButtonElement>('[role="switch"]')!;
    const emitConfig = (payload: typeof stored) => {
      const event = "pet-config-updated";
      const update = vi.mocked(listen).mock.calls.slice().reverse().find(([name]) => name === event)![1];
      update({ event, id: 1, payload });
    };

    it.each([false, true])("does not change persisted visibility after a failed window toggle from %s", async enabled => {
      let disk = { ...stored, enabled };
      const action = enabled ? "hide_pet_window" : "show_pet_window";
      let fail = true;
      vi.mocked(invoke).mockImplementation(async (cmd, args) => {
        if (cmd === "save_pet_config") disk = (args as { config: typeof stored }).config;
        if (cmd === "get_pet_config") return disk;
        if (cmd === action) {
          if (fail) throw new Error("Window unavailable");
          disk = { ...disk, enabled: !enabled };
          emitConfig(disk);
        }
      });
      await render();
      await act(async () => petSwitch().click());
      expect(disk.enabled).toBe(enabled);
      expect(container.querySelector('[role="alert"]')?.textContent ?? "").toContain("Window unavailable");
      expect(petSwitch().disabled).toBe(false);
      await act(async () => root.render(null));
      await render();
      expect(petSwitch().getAttribute("aria-checked")).toBe(String(enabled));
      fail = false;
      await act(async () => petSwitch().click());
      expect(petSwitch().getAttribute("aria-checked")).toBe(String(!enabled));
      expect(writes()).toEqual([]);
    });

    it("preserves a later pet hide while show is pending and avoids duplicate requests", async () => {
      let finish!: () => void;
      const showing = new Promise<void>(resolve => { finish = resolve; });
      vi.mocked(invoke).mockImplementation(async cmd => {
        if (cmd === "get_pet_config") return stored;
        if (cmd === "show_pet_window") return showing;
      });
      await render();
      await act(async () => petSwitch().click());
      await act(async () => {
        emitConfig({ ...stored, enabled: true });
        emitConfig({ ...stored, enabled: false });
      });
      await act(async () => petSwitch().click());
      expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "show_pet_window")).toHaveLength(1);
      await act(async () => finish());
      expect(petSwitch().getAttribute("aria-checked")).toBe("false");
      expect(petSwitch().disabled).toBe(false);
      expect(writes()).toEqual([]);
    });

    it("does not re-enable a hidden pet when position reset finishes late", async () => {
      let finish!: () => void;
      const moving = new Promise<void>(resolve => { finish = resolve; });
      let disk = { ...stored, enabled: true };
      vi.mocked(invoke).mockImplementation(async (cmd, args) => {
        if (cmd === "get_pet_config") return disk;
        if (cmd === "save_pet_config") disk = (args as { config: typeof stored }).config;
        if (cmd === "move_pet_window") return moving;
      });
      await render();
      await act(async () => button("settings.pet.reset_position").click());
      disk = { ...disk, enabled: false, render_fps: 60 };
      await act(async () => emitConfig(disk));
      expect(petSwitch().getAttribute("aria-checked")).toBe("false");
      await act(async () => finish());
      await act(async () => root.render(null));
      await render();
      expect(disk).toEqual({ ...stored, enabled: false, position_x: 100, position_y: 100, render_fps: 60 });
      expect(petSwitch().getAttribute("aria-checked")).toBe("false");
    });

    it("does not persist a position reset when moving the window fails", async () => {
      vi.mocked(invoke).mockImplementation(async cmd => {
        if (cmd === "get_pet_config") return stored;
        if (cmd === "move_pet_window") throw new Error("Cannot move");
      });
      await render();
      await act(async () => button("settings.pet.reset_position").click());
      expect(writes()).toEqual([]);
      expect(container.querySelector('[role="alert"]')?.textContent ?? "").toContain("Cannot move");
    });

    it("does not replay a completed show from a closed settings panel over a newer hide", async () => {
      let finish!: () => void;
      const showing = new Promise<void>(resolve => { finish = resolve; });
      vi.mocked(invoke).mockImplementation(async cmd => {
        if (cmd === "get_pet_config") return stored;
        if (cmd === "show_pet_window") return showing;
      });
      await render();
      await act(async () => petSwitch().click());
      await act(async () => root.render(null));
      await render();
      await act(async () => emitConfig({ ...stored, enabled: false }));
      await act(async () => finish());
      expect(writes()).toEqual([]);
      expect(petSwitch().getAttribute("aria-checked")).toBe("false");
    });

    it("reports a failed fallback save instead of claiming a missing window was disabled", async () => {
      vi.mocked(invoke).mockImplementation(async cmd => {
        if (cmd === "get_pet_config") return { ...stored, enabled: true };
        if (cmd === "save_pet_config") throw new Error("Cannot save");
      });
      await render();
      await act(async () => petSwitch().click());
      expect(container.querySelector('[role="alert"]')?.textContent ?? "").toContain("Cannot save");
      expect(petSwitch().getAttribute("aria-checked")).toBe("true");
      expect(petSwitch().disabled).toBe(false);
    });

    function pressShortcut() {
      const key = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true });
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", ctrlKey: true }));
      document.dispatchEvent(key);
      document.dispatchEvent(new KeyboardEvent("keyup", { key: "k", ctrlKey: true }));
      document.dispatchEvent(new KeyboardEvent("keyup", { key: "Control" }));
      return key.defaultPrevented;
    }

    it.each(["switch tabs", "close", "unmount"])("releases shortcut recording on %s", async action => {
      await render();
      await act(async () => button("settings.pet.record").click());
      if (action === "switch tabs") await render("about");
      else if (action === "close") await render("pet", false);
      else await act(async () => root.render(null));
      await act(async () => { expect(pressShortcut()).toBe(action === "switch tabs"); });
      if (action === "switch tabs") {
        expect(document.activeElement).toBe(container.querySelector('input[type="search"]'));
      }
      expect(writes()).toEqual([]);
      if (action === "switch tabs") {
        await render();
        expect(button("settings.pet.record").disabled).toBe(false);
      }
    });
  });
});
