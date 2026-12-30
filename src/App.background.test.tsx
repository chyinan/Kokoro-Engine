// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { emptyChatView } from "./lib/chat/application";
import App from "./App";

vi.mock("@tauri-apps/api/core", async original => ({ ...await original<typeof import("@tauri-apps/api/core")>(), invoke: vi.fn(), convertFileSrc: (s: string) => "asset://localhost/" + encodeURIComponent(s) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));
vi.mock("react-i18next", () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t, i18n: { language: "en", t, exists: () => false } }) };
});
vi.mock("./ui/layout/LayoutRenderer", () => ({ LayoutRenderer: ({ overlayLayer, backgroundLayer }: { overlayLayer: React.ReactNode, backgroundLayer: React.ReactElement<{ imageUrl: string | null }> }) => <div data-rendered-background={backgroundLayer.props.imageUrl ?? "none"}>{overlayLayer}</div> }));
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


const posix = "/Users/player/Library/Application Support/com.chyin.kokoro/characters/fixture/1.0.0/room.png";
it.each([
  { enabled: false, path: "C:/app-data/characters/fixture/1.0.0/room.png", rendered: "none" },
  { enabled: true, path: posix, rendered: "asset://localhost/" + encodeURIComponent(posix) },
])("restores the package background respecting the enabled option ($enabled)", async ({ enabled, path, rendered }) => {
  const profile = { id: "fixture-one", name: "Fixture", persona: "", user_nickname: "", source_format: "template",
    created_at: 1, updated_at: 1, template_id: "fixture", template_version: "1.0.0" };
  const runtime = {
    character_id: profile.id, character_name: profile.name, user_name: "", system_prompt: "", response_language: "en",
    proactive_enabled: false, current_conversation_id: "fixture-chat", live2d_model: null, vrm_model: null,
    background: { source: "package", template_id: "fixture", template_version: "1.0.0", path }, cue_profile: null,
    tts: { mode: "text_only", provider_id: null, provider_type: null, local_preset: null, endpoint: null,
      voice: null, speed: 1, pitch: 1, requires_save_confirmation: false },
  };
  localStorage.setItem("kokoro_bg_config", JSON.stringify({ enabled, mode: "static" }));
  vi.mocked(invoke).mockImplementation(async command => {
    switch (command) {
      case "list_characters": return [profile];
      case "list_character_templates": return [];
      case "get_user_profile_settings": return null;
      case "get_committed_character_runtime": return { revision: 1, runtime, target_conversation_id: "fixture-chat" };
      case "get_chat_view": return emptyChatView;
      default: return new Promise(() => {});
    }
  });
  vi.mocked(listen).mockImplementation(async () => () => {});
  const host = document.createElement("div");
  const root = createRoot(host);
  const selected = () => host.querySelector("[data-rendered-background]")?.getAttribute("data-rendered-background");
  try {
    await act(async () => root.render(<App />));
    await act(async () => vi.dynamicImportSettled());
    expect(selected()).toBe(rendered);
    expect(localStorage.getItem("kokoro_character_background_source")).toBe("package");
    const dispatch = (action: string, data: object) => act(async () => {
      document.dispatchEvent(new CustomEvent("kokoro:mod-action", { detail: { action, data } }));
    });
    await dispatch("set_bg_config", { enabled: false });
    await dispatch("set_background", { url: "https://example.test/generated.png" });
    expect(selected()).toBe("none");
    await dispatch("set_bg_config", { enabled: true });
    expect(selected()).toBe("https://example.test/generated.png");
  } finally { await act(async () => root.unmount()); }
});
