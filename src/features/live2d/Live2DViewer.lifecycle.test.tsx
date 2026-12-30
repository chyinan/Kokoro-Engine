// @vitest-environment jsdom
// pattern: Imperative Shell
import { act, createElement, createRef, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Live2DViewer, { type Live2DViewerHandle } from "./Live2DViewer";
import { Live2DModel } from "pixi-live2d-display/cubism4";
import { audioPlayer } from "../../core/services";
import { Live2DController } from "./Live2DController";
import { APP_SETTING_KEYS } from "../../lib/app-settings";
import { parseCharacterCueProfile } from "../characters/character-cue-profile";
import { getLive2dModelProfile, onChatCue, type ChatViewSnapshot, type Live2dModelProfile } from "../../lib/kokoro-bridge";
import { chatApplication } from "../../lib/chat/application";
import { listen } from "@tauri-apps/api/event";
import { HOME_AVATAR_POSITION } from "../avatar/avatar-position";

vi.mock("../../lib/chat/application", () => ({ chatApplication: { getSnapshot: vi.fn() } }));
const pixiApps = vi.hoisted(() => [] as Array<{
  screen: { width: number; height: number };
  stop: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  renderer: { resize: ReturnType<typeof vi.fn> };
}>);
const createContext = vi.hoisted(() => vi.fn());
vi.mock("./pixi-runtime", () => ({
  clearTextureCache: vi.fn(), Ticker: class {},
  Application: class {
    view = document.createElement("canvas");
    stage = { addChild: vi.fn(), on: vi.fn(), off: vi.fn(), interactive: false, hitArea: null };
    ticker = { maxFPS: 0, add: vi.fn(), remove: vi.fn() };
    screen = { width: 800, height: 600 };
    start = vi.fn();
    stop = vi.fn();
    renderer = { on: vi.fn(), resize: vi.fn() };
    constructor() { createContext(); pixiApps.push(this); }
    destroy = vi.fn(() => this.view.remove());
  },
}));
vi.mock("pixi-live2d-display/cubism4", () => ({ Live2DModel: { registerTicker: vi.fn(), from: vi.fn(() => new Promise(() => {})) } }));
vi.mock("../../core/services", () => ({ audioPlayer: { addAmplitudeListener: vi.fn(), removeAmplitudeListener: vi.fn() } }));
vi.mock("../../core/services/interaction-service", () => ({ interactionService: { handleGesture: vi.fn() } }));
vi.mock("../../lib/kokoro-bridge", () => ({ onChatCue: vi.fn(async () => () => {}), getLive2dModelProfile: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function queueModel() {
  const handlers = new Map<string, (event: unknown) => void>();
  const model = {
    x: 0, y: 0, width: 200, height: 400, scale: { set: vi.fn() },
    getBounds: () => ({ x: model.x, y: model.y, width: model.width, height: model.height }),
    destroy: vi.fn(), hitTest: vi.fn(() => ["Head"]),
    on: (name: string, handler: (event: unknown) => void) => handlers.set(name, handler),
  };
  vi.mocked(Live2DModel.from).mockResolvedValueOnce(model as unknown as Live2DModel);
  return { model, handlers };
}

describe("Live2DViewer subscription lifecycle", () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    pixiApps.length = 0;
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

  it("exposes the internal controller through the first mounted handle", async () => {
    const ref = createRef<Live2DViewerHandle>();
    const { model } = queueModel();
    await act(async () => root.render(<Live2DViewer ref={ref} modelUrl="a" />));
    const controller = ref.current?.getController();
    expect(controller?.getModel()).toBe(model);
    const play = vi.spyOn(controller!, "playCue").mockResolvedValue(true);
    ref.current?.playCue("tap");
    expect(play).toHaveBeenCalledWith("tap");
  });

  it("ignores late profile events from the previous model while its listener is being registered", async () => {
    const controller = new Live2DController();
    try {
      vi.mocked(listen).mockImplementationOnce(() => new Promise(() => {}));
      await act(async () => root.render(<Live2DViewer controller={controller} modelUrl="a" modelPath="a" />));
      const oldListener = vi.mocked(listen).mock.calls.find(([name]) => name === "live2d-profile-updated")![1];
      vi.mocked(getLive2dModelProfile).mockResolvedValueOnce(profile);
      await act(async () => root.render(<Live2DViewer controller={controller} modelUrl="b" modelPath={profile.model_path} />));
      oldListener({ event: "live2d-profile-updated", id: 1, payload: { ...profile, model_path: "a" } });
      expect(controller.getModelProfile()).toEqual(profile);
    } finally {
      controller.destroy();
    }
  });

  it("discards a delayed library profile after a package replaces the model", async () => {
    const ref = createRef<Live2DViewerHandle>();
    let resolve!: (value: Live2dModelProfile) => void;
    vi.mocked(getLive2dModelProfile).mockReturnValueOnce(new Promise(done => { resolve = done; }));
    queueModel();
    const { model } = queueModel();
    await act(async () => root.render(<Live2DViewer ref={ref} modelUrl="a" modelSource="user" modelPath="library-a" />));
    await act(async () => root.render(<Live2DViewer ref={ref} modelUrl="b" modelSource="package" modelPath="/pack/b" />));
    expect(getLive2dModelProfile).toHaveBeenCalledExactlyOnceWith("library-a");
    expect(ref.current?.getController()?.getModelProfile()?.model_path).toBe("/pack/b");
    await act(async () => resolve({
      version: 1, model_path: "library-a", available_expressions: ["old"], available_motion_groups: {},
      available_hit_areas: [], cue_map: {}, semantic_cue_map: { smile: "old" },
    }));
    expect(ref.current?.getModel()).toBe(model);
    expect(ref.current?.getController()?.getModelProfile()).toMatchObject({
      model_path: "/pack/b", available_expressions: [], semantic_cue_map: {},
    });
  });

  it("detaches the destroyed model while its replacement is loading", async () => {
    const ref = createRef<Live2DViewerHandle>();
    const { model } = queueModel();
    await act(async () => root.render(<Live2DViewer ref={ref} modelUrl="a" />));
    const controller = ref.current!.getController()!;
    expect(controller.getModel()).toBe(model);
    await act(async () => root.render(<Live2DViewer ref={ref} modelUrl="pending" />));
    expect(model.destroy).toHaveBeenCalledOnce();
    expect(controller.getModel()).toBeNull();
  });

  it("cancels pending presses on model replacement and pointer cancellation without losing valid taps", async () => {
    vi.useFakeTimers();
    try {
      const a = queueModel();
      const b = queueModel();
      const onHitAreaTap = vi.fn();
      const pointer = { data: { button: 0, global: { x: 10, y: 10 } } };
      await act(async () => root.render(<Live2DViewer modelUrl="a" onHitAreaTap={onHitAreaTap} />));
      a.handlers.get("pointerdown")!(pointer);
      await act(async () => root.render(<Live2DViewer modelUrl="b" onHitAreaTap={onHitAreaTap} />));
      expect(a.model.destroy).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(600);
      expect(a.model.hitTest).not.toHaveBeenCalled();
      b.handlers.get("pointerdown")!(pointer);
      b.handlers.get("pointercancel")!(pointer);
      vi.advanceTimersByTime(600);
      expect(onHitAreaTap).not.toHaveBeenCalled();
      b.handlers.get("pointerdown")!(pointer);
      b.handlers.get("pointerup")!(pointer);
      expect(onHitAreaTap).toHaveBeenCalledExactlyOnceWith("Head");
      b.handlers.get("pointerdown")!(pointer);
      vi.advanceTimersByTime(600);
      b.handlers.get("pointerup")!(pointer);
      expect(onHitAreaTap).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a graphics context when the GPU is still restarting", async () => {
    vi.useFakeTimers();
    try {
      createContext.mockImplementationOnce(() => { throw new Error("context unavailable"); });
      queueModel();
      await act(async () => root.render(<Live2DViewer modelUrl="a" />));
      expect(container.querySelector("canvas")).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
      expect(container.querySelector("canvas")).toBeTruthy();
      expect(Live2DModel.from).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("repairs a collapsed canvas on focus without reloading a healthy model", async () => {
    const { model } = queueModel();
    await act(async () => root.render(<Live2DViewer modelUrl="a" />));
    const app = pixiApps[0];
    const canvas = container.querySelector("canvas")!;
    const host = canvas.parentElement!;
    Object.defineProperties(host, { clientWidth: { value: 960 }, clientHeight: { value: 720 } });
    app.screen.width = app.screen.height = 0;
    app.renderer.resize.mockImplementation((width, height) => Object.assign(app.screen, { width, height }));
    window.dispatchEvent(new Event("focus"));
    expect(app.renderer.resize).toHaveBeenCalledWith(960, 720);
    expect(model.scale.set).toHaveBeenLastCalledWith(1.8);
    expect(Live2DModel.from).toHaveBeenCalledOnce();
  });

  it("rebuilds a lost context only once when the hidden window returns", async () => {
    const first = queueModel();
    const next = queueModel();
    await act(async () => root.render(<Live2DViewer modelUrl="a" />));
    const canvas = container.querySelector("canvas")!;
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const loss = new Event("webglcontextlost", { cancelable: true });
    await act(async () => {
      canvas.dispatchEvent(loss);
      canvas.dispatchEvent(new Event("webglcontextrestored"));
    });
    expect(loss.defaultPrevented).toBe(true);
    expect(pixiApps[0].stop).toHaveBeenCalled();
    expect(first.model.destroy).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(first.model.destroy).toHaveBeenCalledOnce();
    expect(next.model.scale.set).toHaveBeenCalled();
    expect(container.querySelector("canvas")).not.toBe(canvas);
    expect(Live2DModel.from).toHaveBeenCalledTimes(2);
  });

  it("recovers without a restore event and discards a late event from the replaced canvas", async () => {
    vi.useFakeTimers();
    try {
      const first = queueModel();
      const next = queueModel();
      await act(async () => root.render(<Live2DViewer modelUrl="a" />));
      const old = container.querySelector("canvas")!;
      await act(async () => {
        old.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
        await vi.advanceTimersByTimeAsync(1600);
      });
      expect(first.model.destroy).toHaveBeenCalledOnce();
      expect(next.model.scale.set).toHaveBeenCalled();
      await act(async () => { old.dispatchEvent(new Event("webglcontextrestored")); });
      expect(Live2DModel.from).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels recovery when another character replaces the lost model", async () => {
    vi.useFakeTimers();
    try {
      queueModel();
      const next = queueModel();
      await act(async () => root.render(<Live2DViewer modelUrl="a" />));
      const old = container.querySelector("canvas")!;
      old.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
      await act(async () => root.render(<Live2DViewer modelUrl="b" />));
      await act(async () => {
        old.dispatchEvent(new Event("webglcontextrestored"));
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(next.model.destroy).not.toHaveBeenCalled();
      expect(Live2DModel.from).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refits the existing model and canvas when only the display mode changes", async () => {
    const { model } = queueModel();
    await act(async () => root.render(<Live2DViewer modelUrl="a" displayMode="full" />));
    const canvas = container.querySelector("canvas");
    expect(model.scale.set).toHaveBeenLastCalledWith(1.5);
    await act(async () => root.render(<Live2DViewer modelUrl="a" displayMode="upper" />));
    expect(container.querySelector("canvas")).toBe(canvas);
    expect(Live2DModel.from).toHaveBeenCalledOnce();
    expect(model.destroy).not.toHaveBeenCalled();
    expect(model.scale.set).toHaveBeenLastCalledWith(2.25);
  });

  it("shares the main two-axis position with VRM and never applies it to an opt-out viewer", async () => {
    const first = queueModel();
    const reopened = queueModel();
    const pet = queueModel();
    const props = { ...HOME_AVATAR_POSITION, modelUrl: "a" };
    const x = props.horizontalOffsetStorageKey!;
    const y = props.verticalOffsetStorageKey!;
    localStorage.setItem(x, "25");
    await act(async () => root.render(<Live2DViewer {...props} />));
    const canvas = container.querySelector("canvas")!;
    const stage = canvas.parentElement!;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600));
    const pointer = (type: string, button: number, clientX: number, clientY: number, target: EventTarget = canvas) =>
      target.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, button, clientX, clientY }), { pointerId: 1 }));
    expect(first.model).toMatchObject({ x: 325, y: 100 });
    pointer("pointerdown", 0, 400, 250);
    pointer("pointermove", 0, 455, 275);
    pointer("pointerup", 0, 455, 275);
    pointer("pointerdown", 2, 10, 10);
    pointer("pointermove", 2, 455, 275);
    pointer("pointerup", 2, 455, 275);
    expect(first.model).toMatchObject({ x: 325, y: 100 });
    pointer("pointerdown", 2, 400, 250);
    pointer("pointermove", 2, 402, 250);
    expect(stage.style.cursor).toBe("");
    pointer("pointermove", 2, 400, 200);
    expect(first.model).toMatchObject({ x: 325, y: 50 });
    pointer("pointercancel", 2, 400, 200, window);
    expect(first.model).toMatchObject({ x: 325, y: 100 });
    expect(localStorage.getItem(y)).toBeNull();
    pointer("pointerdown", 2, 400, 250);
    pointer("pointermove", 2, 450, 275);
    pointer("pointerup", 2, 450, 275, window);
    expect(first.model).toMatchObject({ x: 375, y: 125 });
    expect(localStorage.getItem(x)).toBe("75");
    expect(localStorage.getItem(y)).toBe("25");
    expect(stage.style.cursor).toBe("");
    await act(async () => root.render(<Live2DViewer {...props} modelUrl="b" />));
    expect(reopened.model).toMatchObject({ x: 375, y: 125 });
    await act(async () => root.render(<Live2DViewer modelUrl="pet" />));
    expect(pet.model).toMatchObject({ x: 300, y: 100 });
    expect(localStorage.getItem(y)).toBe("25");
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

  it("routes speech and character-scoped idle events through the mounted performer", async () => {
    const ref = createRef<Live2DViewerHandle>();
    vi.mocked(chatApplication.getSnapshot).mockReturnValue({ character_id: "a" } as ChatViewSnapshot);
    await act(async () => root.render(<Live2DViewer ref={ref} modelUrl="a" />));
    const controller = ref.current!.getController()!;
    const mouth = vi.spyOn(controller.getLipSync(), "updateAudio");
    const idle = vi.spyOn(controller, "playIdleBehavior");
    const speech = vi.mocked(audioPlayer.addAmplitudeListener).mock.calls[0][0];
    speech({ amplitude: 0.7, lowFreqEnergy: 0.6, highFreqEnergy: 0.3 });
    expect(mouth).toHaveBeenCalledExactlyOnceWith(0.7, 0.6, 0.3);
    const sendIdle = vi.mocked(listen).mock.calls.find(([name]) => name === "idle-behavior")![1];
    for (const character_id of ["a", "b"]) {
      sendIdle({ event: "idle-behavior", id: 1, payload: { character_id, behavior: { type: "stretch" } } });
    }
    expect(idle).toHaveBeenCalledExactlyOnceWith({ type: "stretch" });
    await act(async () => root.render(null));
    expect(audioPlayer.removeAmplitudeListener).toHaveBeenCalledExactlyOnceWith(speech);
  });
});
