// @vitest-environment jsdom
// pattern: Imperative Shell

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { VisionConfig } from "@/lib/kokoro-bridge";
import { pullOllamaModel, getLlamaCppStatus, getVisionConfig, listOllamaModels, saveVisionConfig } from "@/lib/kokoro-bridge";
import VisionTab from "./VisionTab";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Mock window.scrollTo for jsdom
window.scrollTo = vi.fn();

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock("@/lib/kokoro-bridge", () => ({
  getVisionConfig: vi.fn(async () => defaultConfig),
  saveVisionConfig: vi.fn(async () => undefined),
  captureScreenNow: vi.fn(async () => "test capture"),
  listOllamaModels: vi.fn(async () => []),
  pullOllamaModel: vi.fn(),
  listAnthropicModels: vi.fn(async () => []),
  getLlamaCppStatus: vi.fn(async () => ({ available_models: [], current_model: null })),
  listVisionScreens: vi.fn(async () => []),
  getKokoroErrorMessage: (err: unknown) => String(err),
}));

const defaultConfig: VisionConfig = {
  vlm_enabled: true,
  auto_vision_enabled: false,
  vision_context_history_mode: "latest",
  capture_interval_secs: 5,
  change_threshold: 0.1,
  display_id: null,
  vlm_region: null,
  proactive_vision_enabled: false,
  camera_enabled: true,
  camera_device_id: "mock-camera-1",
  vlm_provider: "llm",
  vlm_base_url: "http://localhost:11434",
  vlm_model: "llava",
  vlm_api_key: "",
};

describe("VisionTab lifecycle", () => {
  let previewTrackStop: ReturnType<typeof vi.fn>;
  let permissionTrackStop: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    previewTrackStop = vi.fn();
    permissionTrackStop = vi.fn();

    let callIndex = 0;
    Object.defineProperty(globalThis.navigator, "mediaDevices", {
      value: {
        getUserMedia: vi.fn(async () => {
          callIndex++;
          if (callIndex === 1) {
            // Permission check stream in enumerateDevices
            const track = {
              stop: permissionTrackStop,
              kind: "video",
              enabled: true,
              readyState: "live",
            } as unknown as MediaStreamTrack;
            return {
              getTracks: () => [track],
              getVideoTracks: () => [track],
            } as unknown as MediaStream;
          }

          // Active preview stream
          const previewTrack = {
            stop: previewTrackStop,
            kind: "video",
            enabled: true,
            readyState: "live",
          } as unknown as MediaStreamTrack;
          return {
            getTracks: () => [previewTrack],
            getVideoTracks: () => [previewTrack],
          } as unknown as MediaStream;
        }),
        enumerateDevices: vi.fn(async () => [
          { deviceId: "mock-camera-1", kind: "videoinput", label: "Camera 1" },
        ]),
      },
      configurable: true,
      writable: true,
    });

    Object.defineProperty(HTMLMediaElement.prototype, "play", {
      value: vi.fn(async () => undefined),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.clearAllMocks();
  });

  it("keeps a draft supplied while the first config read is pending and only tests saved settings", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const saved = { ...defaultConfig, camera_enabled: false };
    const draft = { ...saved, vlm_enabled: false };
    let finish!: (config: VisionConfig) => void;
    vi.mocked(getVisionConfig).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    try {
      await act(async () => root.render(<VisionTab />));
      await act(async () => root.render(<VisionTab initialConfig={draft} committedConfig={saved} />));
      await act(async () => finish(saved));
      expect(container.querySelector('#vlm-enable-toggle')?.getAttribute("aria-checked")).toBe("false");
      expect(container.textContent).toContain("settings.vision.test.save_first");
      await act(async () => root.render(<VisionTab initialConfig={draft} committedConfig={draft} />));
      expect(container.textContent).not.toContain("settings.vision.test.save_first");
    } finally {
      act(() => root.unmount());
    }
  });

  it("installs a missing Ollama model from an empty list and restores progress after reopening", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const container = document.createElement("div");
    const root = createRoot(container);
    const config = { ...defaultConfig, camera_enabled: false, vlm_provider: "ollama", vlm_model: "minicpm-v", vlm_base_url: "http://localhost:11434/v1" };
    let finish!: () => void;
    vi.mocked(pullOllamaModel).mockImplementationOnce((base, model, update) => {
      update({ base_url: base, model, completed: 45, total: 100 });
      return new Promise<void>(resolve => { finish = resolve; });
    });
    const render = () => act(async () => root.render(<VisionTab initialConfig={config} />));
    try {
      await render();
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      const install = () => [...container.querySelectorAll("button")].find(b => b.textContent === "settings.vision.model.install");
      await act(async () => install()!.click());
      expect(pullOllamaModel).toHaveBeenCalledWith(config.vlm_base_url, "minicpm-v", expect.any(Function));
      expect(container.textContent).toContain("45%");
      await act(async () => root.render(null));
      await render();
      expect(container.textContent).toContain("45%");
      vi.mocked(listOllamaModels).mockResolvedValueOnce([{ name: "minicpm-v:latest", modified_at: null, size: null }]);
      await act(async () => finish());
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(install()).toBeUndefined();
      expect(container.textContent).toContain("minicpm-v:latest");
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
    }
  });

  it("keeps the current llama.cpp model when a previous Ollama lookup finishes late", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const container = document.createElement("div");
    const root = createRoot(container);
    const ollama = { ...defaultConfig, camera_enabled: false, vlm_provider: "ollama" };
    const llamaCpp = { ...ollama, vlm_provider: "llama_cpp", vlm_model: "local-model", vlm_base_url: "http://localhost:8080" };
    let finish!: () => void;
    vi.mocked(listOllamaModels).mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve([{ name: "stale", size: null, modified_at: null }]);
    }));
    vi.mocked(getLlamaCppStatus).mockResolvedValueOnce({
      available_models: [], current_model: llamaCpp.vlm_model, context_length: null,
    });
    try {
      await act(async () => root.render(<VisionTab initialConfig={ollama} />));
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(listOllamaModels).toHaveBeenCalledWith(ollama.vlm_base_url);
      await act(async () => root.render(<VisionTab initialConfig={llamaCpp} />));
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(getLlamaCppStatus).toHaveBeenCalledWith(llamaCpp.vlm_base_url);
      await act(async () => finish());
      expect(container.textContent).toContain("local-model");
      expect(container.textContent).not.toContain("stale");
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
    }
  });

  it("keeps an unsaved local edit when only the committed baseline changes", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const initial = { ...defaultConfig, camera_enabled: false };
    try {
      await act(async () => root.render(<VisionTab initialConfig={initial} committedConfig={initial} />));
      const toggle = container.querySelector<HTMLButtonElement>('#auto-vision-enable-toggle')!;
      await act(async () => toggle.click());
      await act(async () => root.render(
        <VisionTab initialConfig={initial} committedConfig={{ ...initial, capture_interval_secs: 30 }} />,
      ));
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(container.textContent).toContain("settings.vision.test.save_first");
    } finally {
      act(() => root.unmount());
    }
  });

  it("keeps an offline device selected until the user explicitly picks the available camera", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const onConfigChange = vi.fn();
    const media = vi.mocked(navigator.mediaDevices.getUserMedia);
    media.mockImplementationOnce(media.getMockImplementation()!).mockRejectedValueOnce(
      new DOMException("Camera disconnected", "OverconstrainedError"),
    );
    try {
      await act(async () => root.render(
        <VisionTab initialConfig={{ ...defaultConfig, camera_device_id: "offline" }} onConfigChange={onConfigChange} />,
      ));
      expect(media).toHaveBeenCalledTimes(2);
      expect(media).toHaveBeenLastCalledWith({ video: { deviceId: { exact: "offline" } } });
      expect(onConfigChange).not.toHaveBeenCalled();
      const picker = [...container.querySelectorAll("button")].find(button =>
        button.textContent === "settings.vision.camera.device.label");
      await act(async () => picker!.click());
      const camera = [...document.querySelectorAll("span")].find(item => item.textContent === "Camera 1");
      await act(async () => camera!.click());
      expect(onConfigChange).toHaveBeenCalledExactlyOnceWith(defaultConfig);
      expect(media).toHaveBeenLastCalledWith({ video: { deviceId: { exact: "mock-camera-1" } } });
      expect(container.querySelector("video")?.classList.contains("invisible")).toBe(false);
    } finally {
      act(() => root.unmount());
    }
  });

  it("does not request a camera for a hidden tab on settings reopen", async () => {
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(
        <VisionTab initialConfig={defaultConfig} isActive={false} />,
      ));
      expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
    }
  });

  it.each(["getUserMedia", "play"])("ignores a late %s after leaving the vision tab", async (pending) => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = async (isActive: boolean) => {
      await act(async () => root.render(<VisionTab initialConfig={defaultConfig} isActive={isActive} />));
    };
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    if (pending === "getUserMedia") {
      const media = vi.mocked(navigator.mediaDevices.getUserMedia);
      const acquire = media.getMockImplementation()!;
      media.mockImplementationOnce(acquire).mockImplementationOnce(async constraints => {
        await gate;
        return acquire(constraints);
      });
    } else {
      vi.mocked(HTMLMediaElement.prototype.play).mockReturnValueOnce(gate);
    }
    try {
      await render(true);
      const video = container.querySelector("video")!;
      expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
      expect(video.classList.contains("invisible")).toBe(true);
      await render(false);
      await act(async () => finish());
      expect(previewTrackStop).toHaveBeenCalledTimes(1);
      expect(video.srcObject).toBeNull();
      expect(video.classList.contains("invisible")).toBe(true);
    } finally {
      act(() => root.unmount());
    }
  });

  it("releases a failed preview and retries when the vision tab opens again", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = async (isActive: boolean) => {
      await act(async () => root.render(<VisionTab initialConfig={defaultConfig} isActive={isActive} />));
    };
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(
      new DOMException("Playback failed", "NotSupportedError"),
    );
    try {
      await render(true);
      const video = container.querySelector("video")!;
      expect(container.textContent).toContain("settings.vision.camera.feedback.unavailable");
      expect(video.classList.contains("invisible")).toBe(true);
      expect(video.srcObject).toBeNull();
      expect(previewTrackStop).toHaveBeenCalledTimes(1);

      await render(false);
      await render(true);
      expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2);
      expect(video.srcObject).not.toBeNull();
      expect(video.classList.contains("invisible")).toBe(false);
      expect(container.textContent).not.toContain("settings.vision.camera.feedback.unavailable");
    } finally {
      act(() => root.unmount());
    }
  });

  it("ignores a late play rejection after reopening the vision tab", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = async (isActive: boolean) => {
      await act(async () => root.render(<VisionTab initialConfig={defaultConfig} isActive={isActive} />));
    };
    let rejectPlay!: (reason: Error) => void;
    vi.mocked(HTMLMediaElement.prototype.play).mockReturnValueOnce(
      new Promise<void>((_, reject) => { rejectPlay = reject; }),
    );
    try {
      await render(true);
      await render(false);
      await render(true);
      const video = container.querySelector("video")!;
      const current = video.srcObject;
      expect(current).not.toBeNull();
      const stops = previewTrackStop.mock.calls.length;
      await act(async () => rejectPlay(new DOMException("Interrupted", "AbortError")));
      expect(video.srcObject).toBe(current);
      expect(video.classList.contains("invisible")).toBe(false);
      expect(previewTrackStop).toHaveBeenCalledTimes(stops);
    } finally {
      act(() => root.unmount());
    }
  });

  it("modifying non-camera fields preserves active preview stream without stopping tracks", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    let currentConfig: VisionConfig = { ...defaultConfig };
    const onConfigChange = vi.fn((next: VisionConfig) => {
      currentConfig = next;
    });

    // 1. Initial mount with camera enabled
    await act(async () => {
      root.render(
        createElement(VisionTab as any, {
          initialConfig: currentConfig,
          committedConfig: defaultConfig,
          onConfigChange,
        }),
      );
    });

    // Wait for enumerateDevices and startPreview to finish
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // Permission track was stopped as part of enumerateDevices
    expect(permissionTrackStop).toHaveBeenCalled();
    // Live preview track MUST be running and NOT stopped
    expect(previewTrackStop).not.toHaveBeenCalled();

    // 2. User updates non-camera fields (e.g. VLM base url, capture interval)
    const updatedDraft: VisionConfig = {
      ...currentConfig,
      vlm_base_url: "http://192.168.1.100:11434",
      capture_interval_secs: 15,
      change_threshold: 0.2,
    };

    // SettingsPanel passes down the updated draft as initialConfig
    await act(async () => {
      root.render(
        createElement(VisionTab as any, {
          initialConfig: updatedDraft,
          committedConfig: defaultConfig,
          onConfigChange,
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // CRITICAL: Live preview track MUST NOT be stopped when non-camera fields change!
    expect(previewTrackStop).not.toHaveBeenCalled();

    // 3. Unmount component -> now previewTrack MUST be stopped
    act(() => {
      root.unmount();
    });

    expect(previewTrackStop).toHaveBeenCalledTimes(1);
  });

  it("toggling switches and selects updates draft via onConfigChange without calling saveVisionConfig or localStorage", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    const onConfigChange = vi.fn();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    await act(async () => {
      root.render(
        createElement(VisionTab as any, {
          initialConfig: { ...defaultConfig, vlm_enabled: true, auto_vision_enabled: false },
          committedConfig: defaultConfig,
          onConfigChange,
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    const vlmToggle = container.querySelector<HTMLButtonElement>('#vlm-enable-toggle');
    expect(vlmToggle).not.toBeNull();

    await act(async () => {
      vlmToggle?.click();
    });

    expect(saveVisionConfig).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalledWith("kokoro_vision_config", expect.anything());
    expect(onConfigChange).toHaveBeenCalledWith(
      expect.objectContaining({ vlm_enabled: false }),
    );

    const autoToggle = container.querySelector<HTMLButtonElement>('#auto-vision-enable-toggle');
    expect(autoToggle).not.toBeNull();

    await act(async () => {
      autoToggle?.click();
    });

    expect(saveVisionConfig).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalledWith("kokoro_vision_config", expect.anything());
    expect(onConfigChange).toHaveBeenCalledWith(
      expect.objectContaining({ auto_vision_enabled: true }),
    );

    act(() => {
      root.unmount();
    });
    setItemSpy.mockRestore();
  });

  it("stops tracks when getUserMedia resolves after component has unmounted", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    let resolveGetUserMedia: ((stream: MediaStream) => void) | null = null;
    const pendingTrackStop = vi.fn();

    (navigator.mediaDevices.getUserMedia as any).mockImplementation(() => {
      return new Promise<MediaStream>((resolve) => {
        resolveGetUserMedia = resolve;
      });
    });

    await act(async () => {
      root.render(
        createElement(VisionTab as any, {
          initialConfig: { ...defaultConfig, camera_enabled: true },
          committedConfig: defaultConfig,
        }),
      );
    });

    // Unmount while getUserMedia is pending
    act(() => {
      root.unmount();
    });

    // Resolve getUserMedia late
    const lateTrack = {
      stop: pendingTrackStop,
      kind: "video",
      enabled: true,
      readyState: "live",
    } as unknown as MediaStreamTrack;

    const lateStream = {
      getTracks: () => [lateTrack],
      getVideoTracks: () => [lateTrack],
    } as unknown as MediaStream;

    await act(async () => {
      resolveGetUserMedia?.(lateStream);
      await Promise.resolve();
    });

    expect(pendingTrackStop).toHaveBeenCalledTimes(1);
  });

  it("stops stale stream when switching camera device while previous request is pending", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    let resolveFirstStream: ((stream: MediaStream) => void) | null = null;
    const firstTrackStop = vi.fn();
    const secondTrackStop = vi.fn();

    let callCount = 0;
    (navigator.mediaDevices.getUserMedia as any).mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        // Enumerate permission check
        const track = { stop: vi.fn(), kind: "video" } as any;
        return { getTracks: () => [track], getVideoTracks: () => [track] } as any;
      }
      if (callCount === 2) {
        // First preview request - pending
        return new Promise<MediaStream>((resolve) => {
          resolveFirstStream = resolve;
        });
      }
      // Second preview request - resolves immediately
      const secondTrack = {
        stop: secondTrackStop,
        kind: "video",
        enabled: true,
        readyState: "live",
      } as unknown as MediaStreamTrack;
      return {
        getTracks: () => [secondTrack],
        getVideoTracks: () => [secondTrack],
      } as unknown as MediaStream;
    });

    (navigator.mediaDevices.enumerateDevices as any).mockImplementation(async () => [
      { deviceId: "cam-1", kind: "videoinput", label: "Cam 1" },
      { deviceId: "cam-2", kind: "videoinput", label: "Cam 2" },
    ]);

    await act(async () => {
      root.render(
        createElement(VisionTab as any, {
          initialConfig: { ...defaultConfig, camera_enabled: true, camera_device_id: "cam-1" },
          committedConfig: defaultConfig,
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // Switch device to cam-2
    await act(async () => {
      root.render(
        createElement(VisionTab as any, {
          initialConfig: { ...defaultConfig, camera_enabled: true, camera_device_id: "cam-2" },
          committedConfig: defaultConfig,
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // Now resolve the first (stale) request
    const firstTrack = {
      stop: firstTrackStop,
      kind: "video",
      enabled: true,
      readyState: "live",
    } as unknown as MediaStreamTrack;
    const firstStream = {
      getTracks: () => [firstTrack],
      getVideoTracks: () => [firstTrack],
    } as unknown as MediaStream;

    await act(async () => {
      resolveFirstStream?.(firstStream);
      await Promise.resolve();
    });

    // Stale stream MUST be stopped
    expect(firstTrackStop).toHaveBeenCalled();
    // Active stream MUST NOT be stopped
    expect(secondTrackStop).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
    expect(secondTrackStop).toHaveBeenCalledTimes(1);
  });

  it("stale getUserMedia failure does not stop active preview stream or clear ready state", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    let rejectFirstStream: ((err: unknown) => void) | null = null;
    const secondTrackStop = vi.fn();

    let callCount = 0;
    (navigator.mediaDevices.getUserMedia as any).mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        const track = { stop: vi.fn(), kind: "video" } as any;
        return { getTracks: () => [track], getVideoTracks: () => [track] } as any;
      }
      if (callCount === 2) {
        // Request 1: will fail after request 2 succeeds
        return new Promise<MediaStream>((_resolve, reject) => {
          rejectFirstStream = reject;
        });
      }
      // Request 2: succeeds immediately
      const secondTrack = {
        stop: secondTrackStop,
        kind: "video",
        enabled: true,
        readyState: "live",
      } as unknown as MediaStreamTrack;
      return {
        getTracks: () => [secondTrack],
        getVideoTracks: () => [secondTrack],
      } as unknown as MediaStream;
    });

    (navigator.mediaDevices.enumerateDevices as any).mockImplementation(async () => [
      { deviceId: "cam-1", kind: "videoinput", label: "Cam 1" },
      { deviceId: "cam-2", kind: "videoinput", label: "Cam 2" },
    ]);

    await act(async () => {
      root.render(
        createElement(VisionTab as any, {
          initialConfig: { ...defaultConfig, camera_enabled: true, camera_device_id: "cam-1" },
          committedConfig: defaultConfig,
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // Switch device to cam-2 (callCount = 3 succeeds)
    await act(async () => {
      root.render(
        createElement(VisionTab as any, {
          initialConfig: { ...defaultConfig, camera_enabled: true, camera_device_id: "cam-2" },
          committedConfig: defaultConfig,
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // Now reject the first (stale) request with an error
    await act(async () => {
      rejectFirstStream?.(new Error("Camera 1 disconnected"));
      await Promise.resolve();
    });

    // CRITICAL: Request 1's failure MUST NOT stop the active stream!
    expect(secondTrackStop).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
    expect(secondTrackStop).toHaveBeenCalledTimes(1);
  });

  it("disabling camera while getUserMedia is pending stops tracks upon resolution", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    let resolveGetUserMedia: ((stream: MediaStream) => void) | null = null;
    const pendingTrackStop = vi.fn();

    let callCount = 0;
    (navigator.mediaDevices.getUserMedia as any).mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        const track = { stop: vi.fn(), kind: "video" } as any;
        return { getTracks: () => [track], getVideoTracks: () => [track] } as any;
      }
      return new Promise<MediaStream>((resolve) => {
        resolveGetUserMedia = resolve;
      });
    });

    (navigator.mediaDevices.enumerateDevices as any).mockImplementation(async () => [
      { deviceId: "cam-1", kind: "videoinput", label: "Cam 1" },
    ]);

    await act(async () => {
      root.render(
        createElement(VisionTab as any, {
          initialConfig: { ...defaultConfig, camera_enabled: true, camera_device_id: "cam-1" },
          committedConfig: defaultConfig,
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // Disable camera while startPreview is pending
    await act(async () => {
      root.render(
        createElement(VisionTab as any, {
          initialConfig: { ...defaultConfig, camera_enabled: false },
          committedConfig: defaultConfig,
        }),
      );
    });

    // Now resolve the pending getUserMedia
    const lateTrack = {
      stop: pendingTrackStop,
      kind: "video",
      enabled: true,
      readyState: "live",
    } as unknown as MediaStreamTrack;

    const lateStream = {
      getTracks: () => [lateTrack],
      getVideoTracks: () => [lateTrack],
    } as unknown as MediaStream;

    await act(async () => {
      resolveGetUserMedia?.(lateStream);
      await Promise.resolve();
    });

    // CRITICAL: Tracks must be stopped when camera was disabled before resolution!
    expect(pendingTrackStop).toHaveBeenCalledTimes(1);

    act(() => {
      root.unmount();
    });
  });
});
