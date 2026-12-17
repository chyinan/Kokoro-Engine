// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { stopBrowserSpeech, trackBrowserSpeech } from "@/core/services/browser-speech-timing";
import { useIdleFrameLimit } from "./useIdleFrameLimit";

const audio = vi.hoisted(() => ({
  isPlaying: false,
  listeners: new Set<() => void>(),
  onPlayStateChange(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  },
}));
vi.mock("@/core/services", () => ({ audioPlayer: audio }));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

function Probe({ fps }: { fps: number }) {
  return String(useIdleFrameLimit(fps));
}

afterEach(() => {
  vi.useRealTimers();
  stopBrowserSpeech();
  audio.isPlaying = false;
});

it("rests after inactivity, keeps both speech paths smooth and preserves explicit frame limits", () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = (fps: number) => act(() => root.render(createElement(Probe, { fps })));
  const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  const playback = (active: boolean) => act(() => {
    audio.isPlaying = active;
    audio.listeners.forEach(listener => listener());
  });
  try {
    render(60);
    tick(15_000);
    act(() => { window.dispatchEvent(new Event("pointermove")); });
    tick(10_000);
    expect(host.textContent).toBe("60");
    tick(10_000);
    expect(host.textContent).toBe("30");
    playback(true);
    tick(40_000);
    expect(host.textContent).toBe("60");
    playback(false);
    tick(20_000);
    expect(host.textContent).toBe("30");
    const speech = {} as SpeechSynthesisUtterance;
    act(() => trackBrowserSpeech(speech));
    tick(30_000);
    expect(host.textContent).toBe("60");
    act(() => stopBrowserSpeech(speech));
    tick(20_000);
    expect(host.textContent).toBe("30");
    act(() => { window.dispatchEvent(new Event("keydown")); });
    expect(host.textContent).toBe("60");
    for (const fps of [24, 0]) {
      render(fps);
      tick(30_000);
      expect(host.textContent).toBe(String(fps));
    }
  } finally {
    act(() => root.unmount());
  }
  expect(audio.listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
