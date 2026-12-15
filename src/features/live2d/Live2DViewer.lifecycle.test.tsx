// @vitest-environment jsdom
// pattern: Imperative Shell
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Live2DViewer from "./Live2DViewer";
import { audioPlayer } from "../../core/services";
import { Live2DController } from "./Live2DController";
import { APP_SETTING_KEYS } from "../../lib/app-settings";
import { parseCharacterCueProfile } from "../characters/character-cue-profile";
import { getLive2dModelProfile, onChatCue, type ChatViewSnapshot } from "../../lib/kokoro-bridge";
import { chatApplication } from "../../lib/chat/application";
import { listen } from "@tauri-apps/api/event";

vi.mock("../../lib/chat/application", () => ({ chatApplication: { getSnapshot: vi.fn() } }));
vi.mock("pixi.js", () => ({
  utils: { skipHello: vi.fn(), clearTextureCache: vi.fn() }, Ticker: class {},
  Application: class {
    view = document.createElement("canvas");
    stage = { on: vi.fn(), off: vi.fn(), interactive: false, hitArea: null };
    ticker = { maxFPS: 0, add: vi.fn(), remove: vi.fn() };
    screen = {};
    renderer = { resize: vi.fn() };
    destroy = vi.fn();
  },
}));
vi.mock("pixi-live2d-display/cubism4", () => ({ Live2DModel: { registerTicker: vi.fn(), from: vi.fn(() => new Promise(() => {})) } }));
vi.mock("../../core/services", () => ({ audioPlayer: { addAmplitudeListener: vi.fn(), removeAmplitudeListener: vi.fn() } }));
vi.mock("../../core/services/interaction-service", () => ({ interactionService: {} }));
vi.mock("../../lib/kokoro-bridge", () => ({ onChatCue: vi.fn(async () => () => {}), getLive2dModelProfile: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Live2DViewer subscription lifecycle", () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it("releases subscriptions whose registration finishes after unmount", async () => {
    const resolveRegistrations: Array<(cleanup: () => void) => void> = [];
    vi.mocked(listen).mockImplementation(() => new Promise(resolve => resolveRegistrations.push(resolve)));
    vi.mocked(onChatCue).mockImplementation(() => new Promise(resolve => resolveRegistrations.push(resolve)));
    await act(async () => root.render(createElement(Live2DViewer, { modelUrl: "test.model3.json" })));
    expect(resolveRegistrations).toHaveLength(3);
    await act(async () => root.render(null));
    const cleanups = resolveRegistrations.map(() => vi.fn());
    await act(async () => resolveRegistrations.forEach((resolve, index) => resolve(cleanups[index])));
    cleanups.forEach(cleanup => expect(cleanup).toHaveBeenCalledOnce());
  });

  it("filters delayed chat cues after a character or conversation switch and accepts the original view again", async () => {
    vi.mocked(listen).mockResolvedValue(() => {});
    let deliver: Parameters<typeof onChatCue>[0] = () => {};
    vi.mocked(onChatCue).mockImplementation(async callback => { deliver = callback; return () => {}; });
    const playCue = vi.fn();
    const controller = { playCue, setCharacterCues: vi.fn() } as unknown as NonNullable<Parameters<typeof Live2DViewer>[0]["controller"]>;
    const view = { character_id:"a",conversation_id:"session-a",generation:1,turns:[] } as unknown as ChatViewSnapshot;
    vi.mocked(chatApplication.getSnapshot).mockReturnValue(view);
    await act(async () => root.render(createElement(Live2DViewer, {modelUrl:"test.model3.json",modelSource:"package",controller})));
    const cue = {cue:"smile",character_id:"a",conversation_id:"session-a",client_request_id:"request-a",turn_id:"turn-a",conversation_generation:1};
    deliver({cue:"manual",character_id:"a",conversation_id:null});
    deliver({cue:"other-role-manual",character_id:"b",conversation_id:null});
    expect(playCue).toHaveBeenCalledOnce();
    playCue.mockClear();
    deliver(cue);
    expect(playCue).toHaveBeenCalledTimes(1);
    vi.mocked(chatApplication.getSnapshot).mockReturnValue({...view,character_id:"b",conversation_id:"session-b",generation:2});
    deliver(cue);
    expect(playCue).toHaveBeenCalledTimes(1);
    vi.mocked(chatApplication.getSnapshot).mockReturnValue({...view,generation:3});
    deliver(cue);
    expect(playCue).toHaveBeenCalledTimes(2);
    vi.mocked(chatApplication.getSnapshot).mockReturnValue({...view,conversation_id:null,generation:4});
    deliver({...cue,conversation_id:"reserved",conversation_generation:4});
    expect(playCue).toHaveBeenCalledTimes(3);
    deliver({...cue,conversation_id:"reserved",conversation_generation:3});
    expect(playCue).toHaveBeenCalledTimes(3);
  });

  const binding = (motion_group: string) => ({ expression: null, motion_group, exclude_from_prompt: false });
  const profile = {
    version: 3, model_path: "shared.model3.json", available_expressions: [],
    available_motion_groups: { Tap: 2, FlickUp: 1, Idle: 3 }, available_hit_areas: ["Body"],
    cue_map: { tap: binding("Tap") }, semantic_cue_map: { "interaction:*_*": "tap" },
  };
  const first = parseCharacterCueProfile({
    schema_version: 1, default: "greet", cues: { tap: binding("FlickUp"), greet: binding("Idle") },
  });
  const second = parseCharacterCueProfile({ schema_version: 1, cues: { hello: binding("FlickUp") } });

  async function renderSharedModel() {
    vi.mocked(listen).mockResolvedValue(() => {});
    vi.mocked(onChatCue).mockResolvedValue(() => {});
    vi.mocked(getLive2dModelProfile).mockResolvedValueOnce(profile);
    localStorage.setItem(APP_SETTING_KEYS.characterCueProfileCache, JSON.stringify(first));
    const controller = new Live2DController();
    await act(async () => root.render(createElement(Live2DViewer, {
      modelUrl: profile.model_path, modelPath: profile.model_path, controller,
    })));
    return controller;
  }

  it("restores shared model defaults and drops only the previous character's cues", async () => {
    const controller = await renderSharedModel();
    try {
      const play = vi.spyOn(controller, "playMotionGroupByName").mockResolvedValue(true);
      await controller.playCue("tap");
      expect(play).toHaveBeenLastCalledWith("FlickUp");
      expect(controller.resolveSemanticCue("default")).toBe("greet");
      window.dispatchEvent(new CustomEvent("kokoro-character-cue-profile-changed", { detail: second }));
      await controller.playCue("tap");
      expect(play).toHaveBeenLastCalledWith("Tap");
      expect(controller.getModelProfile()?.cue_map).toEqual({ ...profile.cue_map, ...second.cueMap });
      expect(controller.resolveSemanticCue("default")).toBeNull();
      expect(controller.resolveSemanticCue("interaction:*_*")).toBe("tap");
      controller.setProfile({ ...profile, cue_map: { tap: binding("Idle") } });
      expect(controller.getModelProfile()?.cue_map.hello).toEqual(binding("FlickUp"));
      window.dispatchEvent(new CustomEvent("kokoro-character-cue-profile-changed", {
        detail: { cueMap: {}, semanticCueMap: {} },
      }));
      expect(controller.getModelProfile()?.cue_map).toEqual({ tap: binding("Idle") });
    } finally { controller.destroy(); }
  });

  it("refreshes a mounted shared model on another window's cue cache change and removal", async () => {
    const controller = await renderSharedModel();
    try {
      const key = APP_SETTING_KEYS.characterCueProfileCache;
      localStorage.setItem(key, JSON.stringify(second));
      window.dispatchEvent(new StorageEvent("storage", { key }));
      expect(controller.getModelProfile()?.cue_map).toEqual({ ...profile.cue_map, ...second.cueMap });
      localStorage.removeItem(key);
      window.dispatchEvent(new StorageEvent("storage", { key }));
      expect(controller.getModelProfile()).toEqual(profile);
    } finally { controller.destroy(); }
  });

  it("keeps an amplitude listener active after StrictMode effect remount", async () => {
    vi.mocked(listen).mockResolvedValue(() => {});
    vi.mocked(onChatCue).mockResolvedValue(() => {});
    await act(async () => root.render(createElement(StrictMode, null,
      createElement(Live2DViewer, { modelUrl: "test.model3.json" }))));
    expect(vi.mocked(audioPlayer.addAmplitudeListener).mock.calls.length - vi.mocked(audioPlayer.removeAmplitudeListener).mock.calls.length).toBe(1);
  });
});
