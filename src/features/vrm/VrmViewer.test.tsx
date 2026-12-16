// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BoxGeometry, DirectionalLight, Group, HemisphereLight, Mesh, Object3D, type OrthographicCamera, type Scene } from "three";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import { interactionService } from "@/core/services/interaction-service";
import VrmViewer from "./VrmViewer";
import { APP_SETTING_KEYS } from "@/lib/app-settings";
import { readVrmQuality, saveVrmQuality, vrmFrameLimit, vrmPixelRatio } from "./vrm-quality";

const gpu = vi.hoisted(() => ({
  draw: vi.fn<(scene: Scene, camera: OrthographicCamera) => void>(),
  setSize: vi.fn(), setAlpha: vi.fn(), dispose: vi.fn(), release: vi.fn(),
}));
vi.mock("three", async original => ({
  ...await original<typeof import("three")>(),
  WebGLRenderer: class {
    domElement = document.createElement("canvas");
    debug = {};
    shadowMap = {};
    render = gpu.draw;
    setDrawingBufferSize = gpu.setSize;
    setClearAlpha = gpu.setAlpha;
    dispose = gpu.dispose;
    forceContextLoss = gpu.release;
  },
}));
vi.mock("@/lib/vrm", () => ({ vrmModelUrl: (id: string) => `/vrm/${id}` }));
vi.mock("../avatar/useAvatarPerformance", () => ({ useAvatarPerformance: vi.fn() }));
vi.mock("@/core/services/interaction-service", () => ({ interactionService: { handleGesture: vi.fn() } }));

function model(version: "0" | "1" = "1") {
  const scene = new Group();
  const geometry = new BoxGeometry(1, 2, 0.4);
  const disposed = vi.spyOn(geometry, "dispose");
  scene.add(new Mesh(geometry));
  const head = new Object3D();
  head.position.y = 0.75;
  const vrm = {
    scene,
    meta: { metaVersion: version },
    humanoid: {
      getNormalizedBoneNode: (name: string) => name === "head" ? head : null,
      resetNormalizedPose: vi.fn(),
    },
    update: vi.fn(),
  };
  return { gltf: { scene, userData: { vrm } } as unknown as GLTF, scene, disposed };
}

let root: Root;
let host: HTMLElement;
let frame: FrameRequestCallback;
const loaded = vi.fn();
const failed = vi.fn();
const pet = { fixedSize: { width: 300, height: 400 }, onModelLoaded: loaded, onLoadError: failed };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
  vi.stubGlobal("requestAnimationFrame", (next: FrameRequestCallback) => { frame = next; return 1; });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("switches quality in both directions without reloading the model or its canvas", async () => {
  const avatar = model();
  const parse = vi.spyOn(GLTFLoader.prototype, "parseAsync").mockResolvedValue(avatar.gltf);
  localStorage.setItem(APP_SETTING_KEYS.vrmQuality, "unknown");
  expect(readVrmQuality()).toBe("standard");
  await act(async () => root.render(<VrmViewer {...pet} modelId="user" />));
  frame(0);
  const scene = gpu.draw.mock.calls[0][0];
  const key = scene.children.find(child => child instanceof DirectionalLight)!;
  const canvas = host.querySelector("canvas")!;
  expect(canvas.dataset.vrmQuality).toBe("standard");
  expect(key.castShadow).toBe(false);
  act(() => saveVrmQuality("high"));
  expect(canvas.dataset.vrmQuality).toBe("high");
  expect(key.castShadow).toBe(true);
  expect(gpu.setSize).toHaveBeenLastCalledWith(300, 400, 1.5);
  const shadowDispose = vi.spyOn(key.shadow, "dispose");
  key.shadow.map = { dispose: vi.fn() } as unknown as typeof key.shadow.map;
  act(() => {
    localStorage.setItem(APP_SETTING_KEYS.vrmQuality, "eco");
    window.dispatchEvent(new StorageEvent("storage", { key: APP_SETTING_KEYS.vrmQuality }));
  });
  expect(key.castShadow).toBe(false);
  expect(shadowDispose).toHaveBeenCalledOnce();
  expect(key.shadow.map).toBeNull();
  expect(canvas.dataset.vrmQuality).toBe("eco");
  expect(gpu.setSize).toHaveBeenLastCalledWith(300, 400, 0.85);
  expect(host.querySelector("canvas")).toBe(canvas);
  expect(parse).toHaveBeenCalledOnce();
  expect(loaded).toHaveBeenCalledOnce();
  expect(gpu.release).not.toHaveBeenCalled();
});

it("respects lower user caps and draws 24 frames during one second at 60 Hz in eco mode", async () => {
  expect(vrmFrameLimit("eco", 12)).toBe(12);
  expect(vrmFrameLimit("standard", 0)).toBe(0);
  expect(vrmFrameLimit("high", 30)).toBe(30);
  saveVrmQuality("eco");
  vi.spyOn(GLTFLoader.prototype, "parseAsync").mockResolvedValue(model().gltf);
  await act(async () => root.render(<VrmViewer {...pet} modelId="owner" maxFps={0} />));
  for (let tick = 0; tick < 60; tick++) frame(tick * 1000 / 60);
  expect(gpu.draw).toHaveBeenCalledTimes(24);
  act(() => saveVrmQuality("standard"));
  for (let tick = 60; tick < 120; tick++) frame(tick * 1000 / 60);
  expect(gpu.draw).toHaveBeenCalledTimes(84);
});

it("bounds supersampling on high-DPI and ultrawide displays", () => {
  expect(vrmPixelRatio("eco", 1000, 600, 2)).toBe(1);
  expect(vrmPixelRatio("standard", 1000, 600, 1.25)).toBe(1.25);
  expect(vrmPixelRatio("high", 1000, 600, 1.25)).toBe(1.875);
  expect(vrmPixelRatio("high", 3840, 2160, 2)).toBe(1);
  expect(vrmPixelRatio("high", 8000, 800, 3) * 8000).toBeLessThanOrEqual(4096);
});

it("fades toward a backdrop tint without resizing, replacing the model or altering its skin", async () => {
  vi.spyOn(GLTFLoader.prototype, "parseAsync").mockResolvedValue(model().gltf);
  const view = <VrmViewer {...pet} modelId="user" />;
  await act(async () => root.render(view));
  frame(0);
  const scene = gpu.draw.mock.calls[0][0];
  const fill = scene.children.find(child => child instanceof HemisphereLight)!;
  const original = fill.color.clone();
  const previousSizes = gpu.setSize.mock.calls.length;
  await act(async () => root.render(
    <VrmViewer {...pet} modelId="user" backgroundLight={{ red: 0.2, green: 0.5, blue: 1 }} />,
  ));
  expect(fill.color).toEqual(original);
  frame(50);
  expect(fill.color.r).toBeLessThan(fill.color.b);
  const blueTint = fill.color.r;
  frame(100);
  expect(fill.color.r).toBeLessThan(blueTint);
  await act(async () => root.render(view));
  for (let i = 1; i < 25; i++) frame(100 + 100 * i);
  expect(fill.color.r).toBeCloseTo(original.r, 4);
  expect(gpu.setSize).toHaveBeenCalledTimes(previousSizes);
  expect(loaded).toHaveBeenCalledOnce();
});

it("cancels VRM presses and drags on window blur and accepts the next long press", async () => {
  vi.spyOn(GLTFLoader.prototype, "parseAsync").mockResolvedValue(model().gltf);
  const onHitAreaTap = vi.fn();
  await act(async () => root.render(<VrmViewer {...pet} modelId="user" enableHorizontalDrag onHitAreaTap={onHitAreaTap} />));
  frame(0);
  const stage = host.firstElementChild as HTMLDivElement;
  vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 400));
  stage.setPointerCapture = vi.fn();
  const pointer = (type: string, button = 0) => stage.dispatchEvent(Object.assign(
    new MouseEvent(type, { button, clientX: 150, clientY: 50 }), { pointerId: 1 },
  ));

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    pointer("pointerdown");
    vi.advanceTimersByTime(100);
    window.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(600);
    expect(interactionService.handleGesture).not.toHaveBeenCalled();
    expect(onHitAreaTap).not.toHaveBeenCalled();

    window.dispatchEvent(new Event("focus"));
    pointer("pointerdown");
    window.dispatchEvent(new Event("blur"));
    pointer("pointerup");
    expect(interactionService.handleGesture).not.toHaveBeenCalled();

    window.dispatchEvent(new Event("focus"));
    pointer("pointerdown", 2);
    expect(stage.style.cursor).toBe("ew-resize");
    window.dispatchEvent(new Event("blur"));
    expect(stage.style.cursor).toBe("");

    window.dispatchEvent(new Event("focus"));
    pointer("pointerdown");
    vi.advanceTimersByTime(600);
    pointer("pointerup");
    expect(interactionService.handleGesture).toHaveBeenCalledOnce();
    expect(interactionService.handleGesture).toHaveBeenCalledWith(
      { gesture: "long_press", hitArea: "head", consecutiveTaps: 1 }, expect.anything(),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("frames the same avatar at three heights and keeps the main window drag offset", async () => {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(600);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
  const parse = vi.spyOn(GLTFLoader.prototype, "parseAsync").mockResolvedValue(model().gltf);
  const onHitAreaTap = vi.fn();
  const view = {
    modelId: "home", onHitAreaTap, onLoadError: failed,
    horizontalOffsetStorageKey: "home-offset", enableHorizontalDrag: true,
  };
  await act(async () => root.render(<VrmViewer {...view} />));
  frame(100);
  const camera = gpu.draw.mock.calls[0][1];
  const fullHeight = camera.top;
  const stage = host.firstElementChild as HTMLDivElement;
  vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 400));
  stage.setPointerCapture = vi.fn();
  const pointer = (type: string, button: number, clientX: number, clientY = 200) => {
    stage.dispatchEvent(Object.assign(new MouseEvent(type, { button, clientX, clientY }), { pointerId: 1 }));
  };
  pointer("pointerdown", 0, 20);
  pointer("pointerup", 0, 20);
  expect(onHitAreaTap).not.toHaveBeenCalled();
  pointer("pointerdown", 0, 300, 50);
  pointer("pointerup", 0, 300, 50);
  expect(onHitAreaTap).toHaveBeenCalledExactlyOnceWith("head");
  expect(interactionService.handleGesture).toHaveBeenCalledWith(
    { gesture: "tap", hitArea: "head", consecutiveTaps: 1 }, expect.anything(),
  );
  pointer("pointerdown", 2, 300);
  pointer("pointermove", 2, 370);
  pointer("pointerup", 2, 370);
  expect(localStorage.getItem("home-offset")).toBe("70");
  await act(async () => root.render(<VrmViewer {...view} displayMode="upper-thigh" />));
  const thighHeight = camera.top;
  await act(async () => root.render(<VrmViewer {...view} displayMode="upper" />));
  expect(camera.position.x).toBeLessThan(0);
  expect(camera.top).toBeLessThan(thighHeight);
  expect(thighHeight).toBeLessThan(fullHeight);
  expect(parse).toHaveBeenCalledOnce();
});

it("keeps the same model while resizing the transparent pet, scaling and capping frames", async () => {
  const avatar = model("0");
  const parse = vi.spyOn(GLTFLoader.prototype, "parseAsync").mockResolvedValue(avatar.gltf);
  await act(async () => root.render(<VrmViewer {...pet} modelId="user" maxFps={30} />));
  expect(avatar.scene.rotation.y).toBe(Math.PI);
  expect(gpu.setAlpha).toHaveBeenCalledWith(0);
  expect(loaded).toHaveBeenCalledExactlyOnceWith({ width: 188, height: 376 });
  frame(100);
  frame(116);
  frame(134);
  expect(gpu.draw).toHaveBeenCalledTimes(2);
  const camera = gpu.draw.mock.calls[0][1];
  const top = camera.top;
  await act(async () => root.render(
    <VrmViewer {...pet} modelId="user" fixedSize={{ width: 450, height: 600 }} scaleMultiplier={2} />,
  ));
  expect(gpu.setSize).toHaveBeenLastCalledWith(450, 600, 1);
  expect(camera.top).toBeCloseTo(top / 2);
  expect(parse).toHaveBeenCalledOnce();
  expect(loaded).toHaveBeenCalledOnce();
  await act(async () => root.render(null));
  expect(host.querySelector("canvas")).toBeNull();
  expect(avatar.disposed).toHaveBeenCalledOnce();
  expect(gpu.dispose).toHaveBeenCalledOnce();
  expect(gpu.release).toHaveBeenCalledOnce();
  frame(200);
  expect(gpu.draw).toHaveBeenCalledTimes(2);
});

it("disposes a late decode after switching without replacing the current avatar", async () => {
  const late = model();
  const current = model();
  let finish!: (value: GLTF) => void;
  vi.spyOn(GLTFLoader.prototype, "parseAsync")
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(current.gltf);
  await act(async () => root.render(<VrmViewer {...pet} modelId="first" />));
  await act(async () => root.render(<VrmViewer {...pet} modelId="second" />));
  await act(async () => finish(late.gltf));
  expect(host.querySelectorAll("canvas")).toHaveLength(1);
  expect(late.disposed).toHaveBeenCalledOnce();
  expect(current.disposed).not.toHaveBeenCalled();
  expect(loaded).toHaveBeenCalledOnce();
  expect(failed).not.toHaveBeenCalled();
});

it("blocks external loader dependencies and reports invalid avatars to the stage", async () => {
  const invalid = model();
  delete invalid.gltf.userData.vrm;
  vi.spyOn(GLTFLoader.prototype, "parseAsync").mockImplementation(async function (this: GLTFLoader) {
    expect(this.manager.resolveURL("blob:local")).toBe("blob:local");
    expect(() => this.manager.resolveURL("https://example.com/image.png")).toThrow(/embedded/);
    return invalid.gltf;
  });
  await act(async () => root.render(<VrmViewer {...pet} modelId="invalid" />));
  expect(loaded).not.toHaveBeenCalled();
  expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "Missing VRM humanoid" }));
  expect(invalid.disposed).toHaveBeenCalledOnce();
  expect(host.querySelector("canvas")).toBeNull();
});

it("releases the renderer after a WebGL error and ignores later frames", async () => {
  const avatar = model();
  vi.spyOn(GLTFLoader.prototype, "parseAsync").mockResolvedValue(avatar.gltf);
  await act(async () => root.render(<VrmViewer {...pet} modelId="gpu" />));
  const error = new Error("WebGL unavailable");
  gpu.draw.mockImplementationOnce(() => { throw error; });
  frame(100);
  frame(200);
  expect(failed).toHaveBeenCalledExactlyOnceWith(error);
  expect(gpu.release).toHaveBeenCalledOnce();
  expect(avatar.disposed).toHaveBeenCalledOnce();
  expect(host.querySelector("canvas")).toBeNull();
});
