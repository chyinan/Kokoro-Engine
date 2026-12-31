// @vitest-environment jsdom
// pattern: Imperative Shell

import { act } from "react";
import { createInstance } from "i18next";
import en from "../locales/en.json";
import zh from "../locales/zh.json";
import echo from "../../../characters/echo/character.json";
import timer from "../../../mods/focus-timer/mod.json";
import { createRoot, type Root } from "react-dom/client";
import { deferred } from "@/lib/chat/__tests__/harness";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RegistryEntry } from "@/lib/kokoro-bridge";

import ContentLibrary, { type ContentLibraryDependencies } from "./ContentLibrary";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let language: ReturnType<typeof createInstance> | undefined;
vi.mock("react-i18next", () => ({
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
  useTranslation: () => language ? { i18n: language, t: language.t.bind(language) } : ({
    t: (key: string, options?: { readonly defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));

const character: RegistryEntry = {
  content_type: "character",
  id: "echo",
  name: "Echo",
  version: "1.0.0",
  author: "Kokoro Engine",
  description: "A warm daily companion",
  preview: ["https://example.test/echo.png"],
  engine_version: ">=0.3.1, <0.4.0",
  download_url: "https://example.test/echo.zip",
  archive_size: 123,
  sha256: "a".repeat(64),
  trust: "official",
  trust_source: "https://raw.githubusercontent.com/chyinan/Kokoro-Registry/main/registry/v1/index.json",
  registry_identity: "github.com/chyinan/Kokoro-Registry/registry-v1",
  permissions: [],
  recommendations: { vision: false, memory: true, mcp_servers: [], bot_platforms: [] },
};

const mod: RegistryEntry = {
  ...character,
  content_type: "mod",
  id: "night-theme",
  name: "Night Theme",
  description: "A calm dark theme",
  trust: "community",
  trust_source: "https://community.example/registry.json",
  registry_identity: null,
  permissions: ["theme", "components"],
};

function deps(overrides: Partial<ContentLibraryDependencies> = {}): ContentLibraryDependencies {
  return {
    listRegistry: vi.fn(async () => ({ schema_version: 1, registry_version: 1, generated_at: null, entries: [character, mod] })),
    listInstalled: vi.fn(async () => []),
    listMods: vi.fn(async () => []),
    pickZip: vi.fn(async () => null),
    importZip: vi.fn(async () => ({ id: "night-theme", name: "Night Theme", version: "1.0.0", description: "", engine_version: null, layout: null, theme: null, components: {}, scripts: [], permissions: [], capabilities: [], entry: null, ui_entry: null })),
    loadMod: vi.fn(async () => undefined),
    activeModIds: vi.fn(async () => []),
    disableMod: vi.fn(async () => undefined),
    unloadMod: vi.fn(async () => undefined),
    installCharacter: vi.fn(async () => ({ id: "echo", version: "1.0.0", name: "Echo", trust: "official", package_dir: "" })),
    installMod: vi.fn(async () => undefined),
    installModFromUrl: vi.fn(async () => undefined),
    update: vi.fn(async () => undefined),
    removeMod: vi.fn(async () => undefined),
    ...overrides,
  };
}

function renderLibrary(overrides: Partial<React.ComponentProps<typeof ContentLibrary>> = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  const dependencies = deps();
  const props: React.ComponentProps<typeof ContentLibrary> = {
    dependencies,
    installedVersions: {},
    ...overrides,
  };
  act(() => root.render(<ContentLibrary {...props} />));
  return { container, root, dependencies };
}

function click(container: HTMLElement, selector: string): void {
  const element = container.querySelector<HTMLElement>(selector);
  expect(element, `expected ${selector} to exist`).not.toBeNull();
  act(() => element?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
}

afterEach(() => {
  language = undefined;
  document.body.replaceChildren();
  vi.clearAllMocks();
});

describe("ContentLibrary", () => {
  it("repairs a missing Quill instance from the installed package and retries without downloading", async () => {
    const quill = { ...character, id: "quill", name: "墨羽" };
    const dependencies = deps({
      listRegistry: async () => ({ schema_version: 1, registry_version: 1, generated_at: null, entries: [quill] }),
      listInstalled: async () => [{ content_type: "character", id: "quill", version: "1.0.0" }],
    });
    const repair = vi.fn().mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce(undefined);
    const { container, root } = renderLibrary({ dependencies, characters: [], onCharacterCatalogChanged: repair });
    await act(async () => {});
    click(container, '[data-content-action="add-instance:quill"]');
    await act(async () => {});
    expect(repair).toHaveBeenCalledWith("quill");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("contentLibrary.addFailed");
    click(container, '[role="alert"] button');
    await act(async () => {});
    expect(repair).toHaveBeenCalledTimes(2);
    expect(dependencies.installCharacter).not.toHaveBeenCalled();
    act(() => root.unmount());
  });

  it("reviews all updates, continues on failure and reloads only active mods", async () => {
    const entries = ["music-companion", "focus-timer", "daily-greetings", "system-monitor"].map(id => ({
      ...character, id, name: id, content_type: "mod", version: "1.0.1", permissions: [],
    }));
    const installed = entries.map((entry, index) => ({
      ...entry, version: index === 3 ? "1.0.2" : "1.0.0", layout: "companion.json", theme: null,
      scripts: [], capabilities: [], components: {}, entry: null, ui_entry: null,
    }));
    const update = vi.fn(async (entry: RegistryEntry) => {
      if (entry.id === "focus-timer") throw new Error("network timeout");
      const item = installed.find(mod => mod.id === entry.id)!;
      item.version = entry.version;
      return item;
    });
    const dependencies = deps({
      listRegistry: async () => ({ schema_version: 1, registry_version: 1, entries, generated_at: null }),
      listMods: async () => [...installed], activeModIds: async () => ["music-companion"], update,
    });
    const { container, root } = renderLibrary({ dependencies });
    const action = async (id: string) => {
      click(container, '[data-content-action="' + id + '"]');
      await act(async () => {});
    };
    await act(async () => {});
    click(container, '[data-content-tab="mod"]');
    const updateAll = container.querySelector('[data-content-action="update-all"]');
    expect(updateAll?.textContent).toContain("(3)");
    await action("update-all");
    await action("cancel-update");
    expect(update).not.toHaveBeenCalled();
    click(container, '[data-content-view="installed"]');
    expect(container.querySelector('[data-content-action="update-all"]')).toBe(updateAll);
    expect(container.querySelectorAll('[data-content-action^="update:"]')).toHaveLength(3);
    await action("update:daily-greetings");
    expect(container.querySelector("dialog")?.textContent).toContain("v1.0.0 → v1.0.1");
    await action("cancel-update");
    expect(update).not.toHaveBeenCalled();
    await action("update-all");
    await action("confirm-update");
    expect(update).toHaveBeenCalledTimes(3);
    expect(dependencies.loadMod).toHaveBeenCalledExactlyOnceWith("music-companion");
    expect(dependencies.removeMod).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("focus-timer");
    expect(container.querySelectorAll('[data-content-action^="update:"]')).toHaveLength(1);
    update.mockImplementationOnce(async entry => ({ ...installed[1], version: entry.version }));
    await action("retry-updates");
    expect(container.querySelector("dialog")?.textContent).not.toContain("music-companion");
    await action("confirm-update");
    expect(update).toHaveBeenCalledTimes(4);
    expect(container.querySelector('[data-content-action="update-all"]')).toBeNull();
    expect(dependencies.loadMod).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });

  it("hides factory IDs in stale indexes while keeping unrelated characters with matching names", async () => {
    const entries = [
      { ...character, id: "kokoro" }, { ...character, id: "tsumugi" },
      { ...character, id: "original", name: "Kokoro" }, { ...mod, id: "kokoro" },
    ];
    const { container, root } = renderLibrary({ dependencies: deps({
      listRegistry: async () => ({ schema_version: 1, registry_version: 1, generated_at: null, entries }),
    }) });
    await act(async () => {});
    expect(container.querySelectorAll("[data-content-entry]")).toHaveLength(1);
    expect(container.querySelector('[data-content-entry="original"]')).toBeTruthy();
    click(container, '[data-content-tab="mod"]');
    expect(container.querySelector('[data-content-entry="kokoro"]')).toBeTruthy();
    act(() => root.unmount());
  });

  it("keeps restore in the same toolbar position in both views", async () => {
    const { container, root } = renderLibrary();
    await act(async () => {});
    const restore = container.querySelector('.content-workspace-toolbar [data-content-action="stop-active"]');
    expect(restore?.nextElementSibling?.getAttribute("data-content-action")).toBe("import-zip");
    click(container, '[data-content-view="installed"]');
    expect([...container.querySelectorAll('[data-content-action="stop-active"]')]).toEqual([restore]);
    expect(container.textContent).not.toContain("contentLibrary.localInventory");
    act(() => root.unmount());
  });

  it("uses the English catalog for browsing, confirmation and installed mods without loading Chinese", async () => {
    language = createInstance();
    await language.init({ lng: "en", resources: { en: { translation: en } } });
    const entry: RegistryEntry = { ...character, ...timer, content_type: "mod", preview: [] };
    const { container, root } = renderLibrary({ dependencies: deps({
      listRegistry: async () => ({schema_version: 1, registry_version: 1, generated_at: null, entries: [entry]}),
      installMod: async () => ({...timer, theme:null, entry:null, ui_entry:null, components:{}, capabilities:[]}),
    }) });
    await act(async () => {});
    click(container, '[data-content-tab="mod"]');
    expect(container.textContent).toContain("Focus timer");
    expect(container.textContent).toContain(timer.locales.en.description);
    click(container, '[data-content-action="install:focus-timer"]');
    expect(container.querySelector("dialog")?.textContent).toContain(timer.locales.en.description);
    click(container, '[data-content-action="confirm-permission"]');
    await act(async () => {});
    click(container, '[data-content-view="installed"]');
    expect(container.textContent).toContain(timer.locales.en.description);
    expect(container.textContent).not.toContain(timer.description);
    act(() => root.unmount());
  });

  it("groups tools by purpose and filters both views without mixing in themes", async () => {
    const ids = ["pine-study", "weather-assistant", "todo-list", "focus-timer", "joint-diary"];
    const entries = ids.map(id => ({...mod, id, name: id, description: id}));
    const { container, root } = renderLibrary({ dependencies: deps({
      listRegistry: async () => ({schema_version: 1, registry_version: 1, generated_at: null, entries}),
      listMods: async () => entries.map(entry => ({ ...entry, theme: entry.id === "pine-study" ? "theme.json" : null,
        layout: null, scripts: [], components: {}, entry: null, ui_entry: null, capabilities: [] })),
    }) });
    await act(async () => {});
    const cards = () => Array.from(container.querySelectorAll<HTMLElement>("[data-content-entry]"), el => el.dataset.contentEntry);
    click(container, '[data-content-tab="mod"]');
    expect(cards()).toEqual(["joint-diary", "focus-timer", "todo-list", "weather-assistant", "pine-study"]);
    expect(container.querySelectorAll(".mod-section-heading")).toHaveLength(4);
    click(container, '[data-mod-filter="extensions"]');
    expect(cards()).not.toContain("pine-study");
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "weather");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(cards()).toEqual(["weather-assistant"]);
    click(container, '[data-content-action="manage:weather-assistant"]');
    expect(container.querySelector("[data-installed-mod=weather-assistant]")).toBeTruthy();
    click(container, '[data-mod-filter="themes"]');
    expect(container.querySelectorAll("[data-installed-mod]")).toHaveLength(1);
    expect(container.querySelector("[data-installed-mod=pine-study]")).toBeTruthy();
    act(() => root.unmount());
  });

  it("toggles the timer separately, resets both, and supports uninstall and reinstall", async () => {
    const timer = { ...character, content_type: "mod", id: "focus-timer" };
    const theme = { ...timer, id: "pine-study" };
    const manifest = (entry: typeof timer) => ({ ...entry, layout: entry === timer ? "layout.json" : null,
      theme: entry === theme ? "theme.json" : null, components: {}, scripts: [], capabilities: [], entry: null, ui_entry: null });
    const running = new Set([timer.id, theme.id]);
    let installed = true;
    const dependencies = deps({
      listRegistry: async () => ({ schema_version: 1, registry_version: 1, generated_at: null, entries: [timer, theme] }),
      listMods: async () => (installed ? [timer, theme] : [theme]).map(manifest),
      activeModIds: async () => [...running],
      disableMod: async id => { running.delete(id); },
      loadMod: async id => { running.add(id); },
      unloadMod: async () => { running.clear(); },
      removeMod: async id => { installed = false; running.delete(id); },
      installMod: async () => { installed = true; return manifest(timer); },
    });
    const { container, root } = renderLibrary({ dependencies });
    const action = async (id: string) => {
      click(container, '[data-content-action="' + id + '"]');
      await act(async () => {});
    };
    await act(async () => {});
    click(container, '[data-content-tab="mod"]');
    await action("disable:focus-timer");
    expect([...running]).toEqual([theme.id]);
    await action("enable:focus-timer");
    await action("disable:pine-study");
    expect([...running]).toEqual([timer.id]);
    await action("enable:pine-study");
    await action("stop-active");
    expect(running.size).toBe(0);
    await action("uninstall:focus-timer");
    await action("confirm-remove");
    await action("install:focus-timer");
    await action("confirm-permission");
    expect([...running]).toEqual([timer.id]);
    act(() => root.unmount());
  });

  it("does not replace a theme until confirmed and leaves companion tools running", async () => {
    const entries = ["pine-study", "rose-mist", "water-reminders"].map(id => ({ ...character, id, name:id, content_type:"mod" }));
    const enabled = new Set(["pine-study","water-reminders"]);
    const {container, root} = renderLibrary({dependencies: deps({
      listRegistry: async () => ({schema_version:1, registry_version:1, generated_at:null, entries}),
      listMods: async () => entries.map(entry=>({...entry,theme:entry.id==="water-reminders"?null:"theme.json",
        layout:entry.id==="water-reminders"?"companion.json":null, permissions:[],scripts:[],components:{},entry:null,ui_entry:null,capabilities:[]})),
      activeModIds: async () => [...enabled],
      disableMod: async id => {enabled.delete(id);},
      loadMod: async id => {enabled.add(id);},
    })});
    await act(async () => {});
    click(container, '[data-content-tab="mod"]');
    for (const decision of ["cancel","confirm"]) {
      click(container, '[data-content-action="enable:rose-mist"]');
      await act(async () => {});
      expect([...enabled]).toEqual(["pine-study","water-reminders"]);
      click(container, '[data-content-action="'+decision+'-conflict"]');
      await act(async () => {});
    }
    expect([...enabled]).toEqual(["water-reminders","rose-mist"]);
    act(() => root.unmount());
  });

  it("previews curated packs and applies a theme only after confirmation", async () => {
    language = createInstance();
    await language.init({ lng: "en", resources: { en: { translation: en } } });
    const theme: RegistryEntry = { ...character, content_type: "mod", id: "pine-study", preview: [] };
    const dependencies = deps({
      listRegistry: async () => ({ schema_version: 1, registry_version: 1, generated_at: null, entries: [{...character, name: echo.name, description: echo.description, locales: echo.locales}, theme] }),
      installMod: async () => ({ ...theme, theme: "theme.json", layout: "layout.json", components: {},
        scripts: [], capabilities: [], entry: null, ui_entry: null }),
    });
    const { container, root } = renderLibrary({ dependencies });
    await act(async () => {});
    expect(container.querySelector(".explore-sample")?.textContent).toBe(echo.locales.en.greeting);
    expect(container.querySelector("h4")?.textContent).toBe("Echo");
    expect(container.textContent).toContain(echo.locales.en.description);
    expect(container.textContent).not.toContain(echo.greeting);
    click(container, '[data-content-tab="mod"]');
    expect(container.querySelector(".explore-palette")).toBeTruthy();
    click(container, '[data-content-action="install:pine-study"]');
    expect(dependencies.loadMod).not.toHaveBeenCalled();
    click(container, '[data-content-action="confirm-permission"]');
    await act(async () => {});
    expect(dependencies.loadMod).toHaveBeenCalledWith("pine-study");
    click(container, '[data-content-action="stop-active"]');
    await act(async () => {});
    expect(dependencies.unloadMod).toHaveBeenCalledOnce();
    expect(dependencies.removeMod).not.toHaveBeenCalled();
    click(container, '[data-content-action="uninstall:pine-study"]');
    click(container, '[data-content-action="cancel-remove"]');
    expect(dependencies.removeMod).not.toHaveBeenCalled();
    click(container, '[data-content-action="uninstall:pine-study"]');
    click(container, '[data-content-action="confirm-remove"]');
    await act(async () => {});
    expect(dependencies.removeMod).toHaveBeenCalledWith("pine-study");
    expect(container.querySelector('[data-content-action="install:pine-study"]')).toBeTruthy();
    act(() => root.unmount());
  });

  it("separates Character and MOD tabs and renders preview, compatibility, trust, and permissions", async () => {
    const { container, root } = renderLibrary();
    await act(async () => { await Promise.resolve(); });
    expect(container.querySelector('[data-content-tab="character"]')).not.toBeNull();
    expect(container.textContent).toContain("Echo");
    expect(container.textContent).toContain("official");
    expect(container.textContent).toContain(">=0.3.1, <0.4.0");
    click(container, '[data-content-tab="mod"]');
    expect(container.textContent).toContain("Night Theme");
    expect(container.textContent).toContain("community");
    expect(container.textContent).toContain("theme");
    act(() => root.unmount());
  });

  it("installs a character and exposes update/remove actions from current state", async () => {
    const { container, dependencies, root } = renderLibrary();
    await act(async () => { await Promise.resolve(); });
    click(container, '[data-content-action="install:echo"]');
    await act(async () => { await Promise.resolve(); });
    expect(dependencies.installCharacter).toHaveBeenCalledWith(character.id, character.version, undefined);
    expect(container.textContent).toContain("installed");
    act(() => root.unmount());
  });

  it("notifies the app to reconcile the character catalog after installation", async () => {
    const onCharacterCatalogChanged = vi.fn(async () => undefined);
    const { container, root } = renderLibrary({ onCharacterCatalogChanged });
    await act(async () => { await Promise.resolve(); });

    click(container, '[data-content-action="install:echo"]');
    await act(async () => { await Promise.resolve(); });

    expect(onCharacterCatalogChanged).toHaveBeenCalledExactlyOnceWith("echo");
    act(() => root.unmount());
  });


  it("removes the exact installed version and keeps older installed versions visible", async () => {
    let installed = [
      { content_type: "character" as const, id: "echo", version: "2.0.0" },
      { content_type: "character" as const, id: "echo", version: "1.0.0" },
    ];
    const removeCharacter = vi.fn(async (entry: Pick<RegistryEntry, "id" | "version">) => {
      installed = installed.filter(pkg => pkg.id !== entry.id || pkg.version !== entry.version);
    });
    const { container, root } = renderLibrary({ dependencies: deps({
      listInstalled: async () => installed, removeCharacter,
    }) });
    try {
      await act(async () => {});
      click(container, '[data-content-action="remove:echo"]');
      click(container, '[data-content-action="confirm-remove"]');
      await act(async () => {});
      expect(removeCharacter).toHaveBeenCalledExactlyOnceWith({ id: "echo", version: "2.0.0" });
      expect(installed.map(pkg => pkg.version)).toEqual(["1.0.0"]);
      expect(container.querySelector('[data-content-action="remove:echo"]')).not.toBeNull();
      click(container, '[data-content-view="installed"]');
      expect(container.querySelector('[data-content-action="remove-character:echo:1.0.0"]')).not.toBeNull();
      expect(container.querySelector('[data-content-action="remove-character:echo:2.0.0"]')).toBeNull();
    } finally { act(() => root.unmount()); }
  });

  it("manages a community URL character package without a registry entry", async () => {
    const installCharacterFromUrl = vi.fn(async () => ({
      id: "local-art", version: "1.0.0", name: "Local Art", trust: "community", package_dir: "/fixture/local-art",
    }));
    const removeCharacter = vi.fn(async () => undefined);
    const callback = vi.fn(async () => undefined);
    const { container, root } = renderLibrary({ dependencies: deps({ installCharacterFromUrl, removeCharacter }),
      onCharacterCatalogChanged: callback });
    try {
      await act(async () => {});
      const input = container.querySelector<HTMLInputElement>("[data-content-url-input]")!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "https://community.example/local-art.zip");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      });
      click(container, '[data-content-action="install-url"]');
      click(container, '[data-content-action="confirm-url"]');
      await act(async () => {});
      click(container, '[data-content-view="installed"]');
      const action = '[data-content-action="remove-character:local-art:1.0.0"]';
      expect(container.textContent).toContain("Local Art");
      click(container, action);
      click(container, '[data-content-action="cancel-remove"]');
      expect(removeCharacter).not.toHaveBeenCalled();
      click(container, action);
      click(container, '[data-content-action="confirm-remove"]');
      await act(async () => {});
      expect(removeCharacter).toHaveBeenCalledExactlyOnceWith({ id: "local-art", version: "1.0.0" });
      expect(container.querySelector(action)).toBeNull();
      expect(callback.mock.calls).toEqual([["local-art"], [undefined]]);
    } finally { act(() => root.unmount()); }
  });

  it("lists installed character versions even when the remote registry is unavailable", async () => {
    const { container, root } = renderLibrary({ dependencies: deps({
      listRegistry: async () => { throw new Error("network timeout"); },
      listInstalled: async () => [
        { content_type: "character", id: "local-art", version: "1.0.0", name: "Installed Art" },
        { content_type: "character", id: "local-art", version: "0.9.0", name: "Installed Art" },
        { content_type: "character", id: "kokoro", version: "1.0.0", name: "Built-in" },
      ],
    }) });
    try {
      await act(async () => {});
      click(container, '[data-content-view="installed"]');
      expect(container.textContent).toContain("Installed Art");
      expect(container.querySelector('[data-content-action="remove-character:local-art:1.0.0"]')).not.toBeNull();
      expect(container.querySelector('[data-content-action="remove-character:local-art:0.9.0"]')).not.toBeNull();
      expect(container.querySelector('[data-content-action="remove-character:kokoro:1.0.0"]')).toBeNull();
    } finally { act(() => root.unmount()); }
  });
  it("updates and removes characters through character package operations", async () => {
    const installCharacter = vi.fn(async () => ({ id: "echo", version: "1.1.0", name: "Echo", trust: "official", package_dir: "" }));
    const removeCharacter = vi.fn(async () => undefined);
    const update = vi.fn(async () => undefined);
    const { container, dependencies, root } = renderLibrary({
      installedVersions: { echo: "0.9.0" },
      dependencies: deps({
        installCharacter,
        removeCharacter,
        update,
        listInstalled: vi.fn(async () => [{ content_type: "character" as const, id: "echo", version: "0.9.0" }]),
      }),
    });
    await act(async () => { await Promise.resolve(); });
    click(container, '[data-content-action="update:echo"]');
    await act(async () => { await Promise.resolve(); });
    expect(installCharacter).toHaveBeenCalledWith(character.id, character.version, undefined);
    expect(update).not.toHaveBeenCalled();

    click(container, '[data-content-action="remove:echo"]');
    click(container, '[data-content-action="confirm-remove"]');
    await act(async () => { await Promise.resolve(); });
    expect(removeCharacter).toHaveBeenCalledWith({ id: character.id, version: "1.1.0" });
    expect(dependencies.removeMod).not.toHaveBeenCalled();
    act(() => root.unmount());
  });

  it("requires URL warning confirmation before invoking URL install", async () => {
    const installCharacterFromUrl = vi.fn(async () => ({ id: "custom", version: "1.0.0", name: "Custom", trust: "community", package_dir: "" }));
    const { container, root } = renderLibrary({ dependencies: deps({ installCharacterFromUrl }) });
    await act(async () => { await Promise.resolve(); });
    const input = container.querySelector<HTMLInputElement>("[data-content-url-input]");
    expect(input).not.toBeNull();
    act(() => {
      if (input) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, "https://community.example/custom.zip");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    click(container, '[data-content-action="install-url"]');
    expect(container.textContent).toContain("untrusted");
    expect(installCharacterFromUrl).not.toHaveBeenCalled();
    click(container, '[data-content-action="confirm-url"]');
    await act(async () => { await Promise.resolve(); });
    expect(installCharacterFromUrl).toHaveBeenCalledWith("https://community.example/custom.zip");
    act(() => root.unmount());
  });

  it("makes the running MOD status read retryable", async () => {
    const activeModIds = vi.fn().mockRejectedValue(new Error("unavailable"));
    const { container, root } = renderLibrary({ dependencies: deps({ activeModIds }) });
    await act(async () => {});
    click(container, '[data-content-tab="mod"]');
    expect(container.textContent).toContain("contentLibrary.errors.status");
    activeModIds.mockResolvedValue([]);
    click(container, '[data-content-feedback] [role="alert"] button');
    await act(async () => {});
    expect(container.textContent).not.toContain("contentLibrary.errors.status");
    act(() => root.unmount());
  });

  it("keeps a localized timeout visible above the scrolled MOD list and retries that package", async () => {
    language = createInstance();
    await language.init({ lng: "zh", resources: { zh: { translation: zh } } });
    const installMod = vi.fn().mockRejectedValueOnce({ message: "registry download: timeout: secret-url" })
      .mockResolvedValueOnce(undefined);
    const { container, root } = renderLibrary({ dependencies: deps({ installMod }) });
    await act(async () => {});
    click(container, '[data-content-tab="mod"]');
    click(container, '[data-content-action="install:night-theme"]');
    click(container, '[data-content-action="confirm-permission"]');
    await act(async () => {});
    const notice = container.querySelector('[data-content-feedback] [role="alert"]');
    expect(notice?.textContent).toContain("Night Theme");
    expect(notice?.textContent).toContain("连接超时");
    expect(notice?.textContent).not.toContain("secret-url");
    click(container, '[data-content-action="retry"]');
    await act(async () => {});
    expect(installMod).toHaveBeenCalledTimes(2);
    expect(installMod).toHaveBeenLastCalledWith(mod, true, undefined);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    act(() => root.unmount());
  });

  it("retries activation without downloading a successfully installed MOD again", async () => {
    const entry = { ...character, content_type: "mod", id: "focus-timer", name: "Focus" };
    const installed = { ...entry, layout: "layout.json", theme: null, components: {}, scripts: [], capabilities: [], entry: null, ui_entry: null };
    const installMod = vi.fn().mockResolvedValue(installed);
    const loadMod = vi.fn().mockRejectedValueOnce(new Error("activation")).mockResolvedValueOnce(undefined);
    const { container, root } = renderLibrary({ dependencies: deps({
      listRegistry: async () => ({ schema_version: 1, registry_version: 1, entries: [entry], generated_at: null }),
      installMod, loadMod,
    }) });
    await act(async () => {});
    click(container, '[data-content-tab="mod"]');
    click(container, '[data-content-action="install:focus-timer"]');
    click(container, '[data-content-action="confirm-permission"]');
    await act(async () => {});
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("activation failed");
    click(container, '[data-content-action="retry"]');
    await act(async () => {});
    expect(installMod).toHaveBeenCalledOnce();
    expect(loadMod).toHaveBeenCalledTimes(2);
    act(() => root.unmount());
  });

  it("shows an actionable error and retry after a failed operation", async () => {
    const installCharacter = vi.fn()
      .mockRejectedValueOnce(new Error("network timeout"))
      .mockResolvedValueOnce({ id: "echo", version: "1.0.0", name: "Echo", trust: "official", package_dir: "" });
    const { container, root } = renderLibrary({ dependencies: deps({ installCharacter }) });
    await act(async () => { await Promise.resolve(); });
    click(container, '[data-content-action="install:echo"]');
    await act(async () => { await Promise.resolve(); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("download");
    click(container, '[data-content-action="retry"]');
    await act(async () => { await Promise.resolve(); });
    expect(installCharacter).toHaveBeenCalledTimes(2);
    act(() => root.unmount());
  });

  it("retries the failed URL install instead of replaying an unrelated prior action", async () => {
    const installCharacter = vi.fn(async () => ({ id: "echo", version: "1.0.0", name: "Echo", trust: "official", package_dir: "" }));
    const installModFromUrl = vi.fn()
      .mockRejectedValueOnce(new Error("network timeout"))
      .mockResolvedValueOnce({ id: "night-theme", name: "Night Theme", version: "2.0.0", description: "A calm dark theme" });
    const { container, root } = renderLibrary({ dependencies: deps({ installCharacter, installModFromUrl }) });
    await act(async () => { await Promise.resolve(); });

    click(container, '[data-content-action="install:echo"]');
    await act(async () => { await Promise.resolve(); });
    click(container, '[data-content-tab="mod"]');
    const input = container.querySelector<HTMLInputElement>("[data-content-url-input]");
    act(() => {
      if (input) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, "https://community.example/retry-theme.zip");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    click(container, '[data-content-action="install-url"]');
    click(container, '[data-content-action="confirm-url"]');
    await act(async () => { await Promise.resolve(); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("download");

    click(container, '[data-content-action="retry"]');
    await act(async () => { await Promise.resolve(); });

    expect(installModFromUrl).toHaveBeenCalledTimes(2);
    expect(installCharacter).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });

  it("offers registry reload after an initial download failure", async () => {
    const listRegistry = vi.fn()
      .mockRejectedValueOnce(new Error("network timeout"))
      .mockResolvedValueOnce({ schema_version: 1, registry_version: 1, entries: [character, mod] });
    const { container, root } = renderLibrary({ dependencies: deps({ listRegistry }) });
    await act(async () => { await Promise.resolve(); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("download");
    click(container, '[data-content-action="retry"]');
    await act(async () => { await Promise.resolve(); });
    expect(listRegistry).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Echo");
    act(() => root.unmount());
  });

  it("keeps a late registry success from hiding an installed-list retry", async () => {
    const registry = deferred<Awaited<ReturnType<ContentLibraryDependencies["listRegistry"]>>>();
    const listRegistry = vi.fn(() => registry.promise);
    const listInstalled = vi.fn()
      .mockRejectedValueOnce(new Error("inventory read timeout"))
      .mockResolvedValueOnce([{ content_type: "character", id: "echo", version: "1.0.0" }]);
    const { container, root } = renderLibrary({ dependencies: deps({ listRegistry, listInstalled }) });
    try {
      await act(async () => { await Promise.resolve(); });
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      await act(async () => registry.resolve({ schema_version: 1, registry_version: 1, generated_at: null, entries: [character] }));
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      click(container, '[data-content-action="retry"]');
      await act(async () => { await Promise.resolve(); });
      expect(listInstalled).toHaveBeenCalledTimes(2);
      expect(listRegistry).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-content-action="remove:echo"]')).not.toBeNull();
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it("keeps a pending install owned by the package when refresh fails", async () => {
    const install = deferred<Awaited<ReturnType<ContentLibraryDependencies["installCharacter"]>>>();
    const index = { schema_version: 1, registry_version: 1, generated_at: null, entries: [character] };
    const listRegistry = vi.fn().mockResolvedValueOnce(index)
      .mockRejectedValueOnce(new Error("network timeout")).mockResolvedValueOnce(index);
    const installCharacter = vi.fn(() => install.promise);
    const { container, root } = renderLibrary({ dependencies: deps({ listRegistry, installCharacter }) });
    try {
      await act(async () => { await Promise.resolve(); });
      click(container, '[data-content-action="install:echo"]');
      click(container, '[data-content-action="refresh"]');
      await act(async () => { await Promise.resolve(); });
      expect(container.querySelector<HTMLButtonElement>('[data-content-action="install:echo"]')?.disabled).toBe(true);
      await act(async () => install.resolve({ id: "echo", version: "1.0.0", name: "Echo", trust: "official", package_dir: "" }));
      expect(container.querySelector('[data-content-action="remove:echo"]')).not.toBeNull();
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      click(container, '[data-content-action="retry"]');
      await act(async () => { await Promise.resolve(); });
      expect(listRegistry).toHaveBeenCalledTimes(3);
      expect(installCharacter).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
    }
  });

  it("requires explicit permission confirmation before installing a registry MOD", async () => {
    const installMod = vi.fn(async (_entry: Readonly<RegistryEntry>, _permissionConfirmed: boolean) => undefined);
    const { container, root } = renderLibrary({
      dependencies: deps({ installMod }),
    });
    await act(async () => { await Promise.resolve(); });
    click(container, '[data-content-tab="mod"]');
    click(container, '[data-content-action="install:night-theme"]');
    expect(container.textContent).toContain("permission");
    expect(installMod).not.toHaveBeenCalled();
    click(container, '[data-content-action="confirm-permission"]');
    await act(async () => { await Promise.resolve(); });
    expect(installMod).toHaveBeenCalledWith(mod, true, undefined);
    act(() => root.unmount());
  });

  it("uses the active MOD tab for URL installs and keeps the warning separate", async () => {
    const installModFromUrl = vi.fn(async (_url: string, _permissionConfirmed: boolean) => undefined);
    const { container, root } = renderLibrary({ dependencies: deps({ installModFromUrl }) });
    await act(async () => { await Promise.resolve(); });
    click(container, '[data-content-tab="mod"]');
    const input = container.querySelector<HTMLInputElement>("[data-content-url-input]");
    expect(input).not.toBeNull();
    act(() => {
      if (input) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, "https://community.example/theme.zip");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    click(container, '[data-content-action="install-url"]');
    expect(container.textContent).toContain("untrusted");
    expect(installModFromUrl).not.toHaveBeenCalled();
    click(container, '[data-content-action="confirm-url"]');
    await act(async () => { await Promise.resolve(); });
    expect(installModFromUrl).toHaveBeenCalledWith("https://community.example/theme.zip", true);
    act(() => root.unmount());
  });

  it("records the returned MOD manifest identity after a URL install", async () => {
    const installModFromUrl = vi.fn(async () => ({
      id: "night-theme",
      name: "Night Theme",
      version: "2.0.0",
      description: "A calm dark theme",
      engine_version: null,
      layout: null,
      theme: null,
      components: {},
      scripts: [],
      permissions: [],
      capabilities: [],
      entry: null,
      ui_entry: null,
    }));
    const { container, root } = renderLibrary({ dependencies: deps({ installModFromUrl }) });
    await act(async () => { await Promise.resolve(); });
    click(container, '[data-content-tab="mod"]');
    const input = container.querySelector<HTMLInputElement>("[data-content-url-input]");
    act(() => {
      if (input) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, "https://community.example/theme-v2.zip");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    click(container, '[data-content-action="install-url"]');
    click(container, '[data-content-action="confirm-url"]');
    await act(async () => { await Promise.resolve(); });

    expect(installModFromUrl).toHaveBeenCalledWith("https://community.example/theme-v2.zip", true);
    expect(container.querySelector('[data-content-status="night-theme"]')?.textContent).toContain("installed");
    act(() => root.unmount());
  });

  it("hydrates installed packages from authoritative state after restart", async () => {
    const listMods = vi.fn(async () => [{ id: "night-theme", name: "Night Theme", version: "1.0.0", description: "", engine_version: null, layout: null, theme: null, components: {}, scripts: [], permissions: [], capabilities: [], entry: null, ui_entry: null }]);
    const { container, root } = renderLibrary({ dependencies: deps({ listMods }) });
    await act(async () => { await Promise.resolve(); });
    click(container, '[data-content-tab="mod"]');
    expect(container.textContent).toContain("installed");
    expect(listMods).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });
});
