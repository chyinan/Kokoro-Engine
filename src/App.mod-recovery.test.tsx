// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { deferred } from "./lib/chat/__tests__/harness";
import { emptyChatView } from "./lib/chat/application";
import App from "./App";

vi.mock("@tauri-apps/api/core", async original => ({ ...await original<typeof import("@tauri-apps/api/core")>(), invoke: vi.fn(), convertFileSrc: (s: string) => s }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));
vi.mock("react-i18next", () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t, i18n: { language: "en", t, exists: () => false } }) };
});
vi.mock("./ui/layout/LayoutRenderer", async () => { const { useTheme } = await import("./ui/theme/ThemeContext"); return { LayoutRenderer: ({ overlayLayer }: { overlayLayer: React.ReactNode }) => <div data-theme-id={useTheme().activeTheme?.id}>{overlayLayer}</div> }; });
vi.mock("./ui/widgets/SettingsPanel", () => ({ default: () => null, normalizeSettingsTabId: () => "general" }));
vi.mock("./ui/widgets/WindowTitleBar", () => ({ default: () => null }));
vi.mock("./features/camera/CameraWatcher", () => ({ CameraWatcher: () => null }));
vi.mock("./core/init", () => ({ registerCoreComponents: () => {} }));
vi.mock("./core/services", () => ({ audioPlayer: { isPlaying: false, onPlayStateChange: () => () => {} }, ttsService: { init: () => {}, cleanup: () => {} } }));
vi.mock("./lib/db", () => ({ db: { getAllImages: async () => [] }, characterDb: { getAll: async () => [] } }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.mocked(listen).mockReset();
  vi.clearAllMocks();
});


it("restores the active theme and timer deadline after a renderer reload without reloading MOD code", async () => {
  const theme = { id: "pine-study", name: "Pine Study", variables: { "--color-bg-primary": "#345678" }, assets: null, animations: null };
  const layout = { focusTimer: { workMinutes: 25, breakMinutes: 5 }, timerModId: "focus-timer" };
  let nativeActive = false;
  const listeners = new Map<string, (event: any) => void>();
  vi.mocked(listen).mockImplementation(async (event, handler) => {
    listeners.set(event, handler as (event: any) => void);
    return () => { listeners.delete(event); };
  });
  vi.mocked(invoke).mockImplementation(async command => {
    switch (command) {
      case "list_characters":
      case "list_character_templates": return [];
      case "get_user_profile_settings":
      case "get_committed_character_runtime": return null;
      case "get_mod_theme": return nativeActive ? theme : null;
      case "get_mod_layout": return nativeActive ? layout : null;
      case "active_mod_ids": return nativeActive ? ["pine-study", "focus-timer"] : [];
      case "get_chat_view": return emptyChatView;
      default: return new Promise(() => {});
    }
  });
  const host = document.createElement("div");
  const activeTheme = () => host.querySelector("[data-theme-id]")?.getAttribute("data-theme-id");
  const time = () => host.querySelector("time")?.textContent;
  const first = createRoot(host);
  await act(async () => first.render(<App />));
  nativeActive = true;
  const fire = (event: string, payload: unknown) => listeners.get(event)!({ event, id: 1, payload });
  await act(async () => { fire("mod:theme-override", theme); fire("mod:layout-override", layout); });
  expect(activeTheme()).toBe("pine-study");
  expect(time()).toBe("25:00");
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="contentLibrary.start"]')!.click());
  act(() => vi.advanceTimersByTime(7000));
  expect(time()).toBe("24:53");
  await act(async () => first.unmount());
  // Reload takes five seconds. The same native manager remains active.
  act(() => vi.advanceTimersByTime(5000));
  const second = createRoot(host);
  try {
    await act(async () => second.render(<App />));
    expect(activeTheme()).toBe("pine-study");
    expect(time()).toBe("24:48");
    expect(host.querySelector('[aria-label="contentLibrary.pause"]')).not.toBeNull();
    expect(vi.mocked(invoke).mock.calls.map(([name]) => name)).not.toContain("load_mod");
    // A subsequent disable clears the timer's presentation and reload cache.
    nativeActive = false;
    await act(async () => fire("mod:layout-override", null));
    expect(time()).toBeUndefined();
  } finally { await act(async () => second.unmount()); }
});

it("keeps a newer theme event when an older hydration result arrives late", async () => {
  const pending = deferred<unknown>();
  let themeEvent: ((event: any) => void) | undefined;
  vi.mocked(listen).mockImplementation(async (event, handler) => {
    if (event === "mod:theme-override") themeEvent = handler as (event: any) => void;
    return () => {};
  });
  vi.mocked(invoke).mockImplementation(async command => {
    switch (command) {
      case "list_characters": case "list_character_templates": return [];
      case "get_user_profile_settings": case "get_committed_character_runtime": case "get_mod_layout": return null;
      case "get_mod_theme": return pending.promise;
      case "get_chat_view": return emptyChatView;
      default: return new Promise(() => {});
    }
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    expect(vi.mocked(invoke).mock.calls.map(([name]) => name)).toContain("get_mod_theme");
    const newer = { id: "new", name: "New", variables: {} };
    await act(async () => themeEvent!({ event: "mod:theme-override", id: 1, payload: newer }));
    await act(async () => pending.resolve({ id: "old", name: "Old", variables: {} }));
    expect(host.querySelector("[data-theme-id]")?.getAttribute("data-theme-id")).toBe("new");
  } finally { await act(async () => root.unmount()); }
});
