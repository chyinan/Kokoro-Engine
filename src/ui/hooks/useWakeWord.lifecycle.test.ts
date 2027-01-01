// @vitest-environment jsdom
// pattern: Imperative Shell
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { deferred } from "@/lib/chat/__tests__/harness";
import { useWakeWord } from "./useWakeWord";

vi.mock("../../utils/env", () => ({ isTauriEnvironment: () => true }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function pendingNativeCapture(fallbackAllowed = true) {
  const detected = vi.fn();
  const unlistenDetected = vi.fn();
  const unlistenError = vi.fn();
  const start = deferred<null>();
  const stopTrack = vi.fn();
  const close = vi.fn(async () => {});
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] }));
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("AudioContext", class {
    destination = {};
    createMediaStreamSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
    createScriptProcessor() { return { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null }; }
    close = close;
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(listen).mockResolvedValueOnce(unlistenDetected).mockResolvedValueOnce(unlistenError);
  let permissionChecks = 0;
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === "can_start_background_stt") return ++permissionChecks === 1 || fallbackAllowed;
    if (command === "start_native_wake_word") return start.promise;
    if (command === "reserve_web_voice_capture") return "101";
    if (command === "finish_web_voice_capture") return true;
    return null;
  });
  function Harness({ enabled }: { enabled: boolean }) {
    useWakeWord({ enabled, mode: "speech", onWakeWordDetected: detected });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const render = (enabled: boolean) => act(async () => root.render(createElement(Harness, { enabled })));
  const unmount = () => act(async () => root.unmount());
  await render(true);
  expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).toEqual(["can_start_background_stt", "start_native_wake_word"]);
  return {
    detected, unlistenDetected, unlistenError, close, stopTrack, getUserMedia, render, unmount,
    rejectStart: () => act(async () => start.reject(new Error("native unavailable"))),
    finishStart: () => act(async () => start.resolve(null)),
  };
}

it.each(["disable", "unmount"])("does not reopen the microphone if native start fails after %s", async action => {
  const h = await pendingNativeCapture();
  try {
    if (action === "disable") await h.render(false);
    else await h.unmount();
    await h.rejectStart();
    expect(h.getUserMedia).not.toHaveBeenCalled();
    expect(h.unlistenDetected).toHaveBeenCalledOnce();
    expect(h.unlistenError).toHaveBeenCalledOnce();
  } finally {
    if (action === "disable") await h.unmount();
  }
});

it("falls back while enabled, ignoring late native detection and releasing the web microphone on unmount", async () => {
  const h = await pendingNativeCapture();
  try {
    await h.rejectStart();
    expect(h.getUserMedia).toHaveBeenCalledOnce();
    expect(h.unlistenDetected).toHaveBeenCalledOnce();
    expect(h.unlistenError).toHaveBeenCalledOnce();
    const event = "stt:wake-word-detected";
    const handle = vi.mocked(listen).mock.calls.find(([name]) => name === event)![1];
    await act(async () => handle({ event, id: 1, payload: "obsolete" }));
    expect(h.detected).not.toHaveBeenCalled();
    expect(h.stopTrack).not.toHaveBeenCalled();
  } finally { await h.unmount(); }
  expect(h.stopTrack).toHaveBeenCalledOnce();
  expect(h.close).toHaveBeenCalledOnce();
  const reserve = vi.mocked(invoke).mock.calls.findIndex(([name]) => name === "reserve_web_voice_capture");
  const release = vi.mocked(invoke).mock.calls.findIndex(([name]) => name === "finish_web_voice_capture");
  expect(reserve).toBeGreaterThanOrEqual(0);
  expect(release).toBeGreaterThan(reserve);
  expect(vi.mocked(invoke).mock.calls[release][1]).toEqual({ token: "101", stopped: true });
  expect(h.stopTrack.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(invoke).mock.invocationCallOrder[release]);
});

it("sends a compensating stop if a native start succeeds after disable", async () => {
  const h = await pendingNativeCapture();
  try {
    await h.render(false);
    await h.finishStart();
    const stops = vi.mocked(invoke).mock.calls.filter(([name]) => name === "stop_native_wake_word");
    expect(stops.map(([, args]) => args)).toEqual([{ owner: 1 }, { owner: 1 }]);
    expect(h.unlistenDetected).toHaveBeenCalledOnce();
    expect(h.unlistenError).toHaveBeenCalledOnce();
    expect(h.getUserMedia).not.toHaveBeenCalled();
  } finally { await h.unmount(); }
});

it("continues stopping native capture when one listener fails to detach", async () => {
  const h = await pendingNativeCapture();
  try {
    await h.finishStart();
    h.unlistenDetected.mockImplementation(() => { throw new Error("listener unavailable"); });
    await h.render(false);
    expect(h.unlistenError).toHaveBeenCalledOnce();
    expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).toContain("stop_native_wake_word");
  } finally { await h.unmount(); }
});

it.each([1, 2])("releases late native registration %i without starting capture after unmount", async pending => {
  const registration = deferred<() => void>();
  const unlistenReady = vi.fn();
  const unlisten = vi.fn();
  if (pending === 2) vi.mocked(listen).mockResolvedValueOnce(unlistenReady);
  vi.mocked(listen).mockReturnValueOnce(registration.promise);
  vi.mocked(invoke).mockImplementation(async name => name === "can_start_background_stt" ? true : null);
  function Harness() {
    useWakeWord({ enabled: true, mode: "speech", onWakeWordDetected: vi.fn() });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Harness)));
  await act(async () => root.unmount());
  expect(unlistenReady).toHaveBeenCalledTimes(pending - 1);
  await act(async () => registration.resolve(unlisten));
  expect(unlisten).toHaveBeenCalledOnce();
  expect(unlistenReady).toHaveBeenCalledTimes(pending - 1);
  expect(listen).toHaveBeenCalledTimes(pending);
  expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).not.toContain("start_native_wake_word");
});

async function startListening() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const detected = vi.fn();
  const stop = deferred<null>();
  vi.mocked(invoke).mockImplementation(async command => command === "can_start_background_stt" ? true : command === "stop_native_wake_word" ? stop.promise : null);
  function Harness({ enabled }: { enabled: boolean }) {
    useWakeWord({ enabled, mode: "speech", onWakeWordDetected: detected });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const render = (enabled: boolean) => act(async () => root.render(createElement(Harness, { enabled })));
  const unmount = () => act(async () => root.unmount());
  const starts = () => vi.mocked(invoke).mock.calls.filter(([name]) => name === "start_native_wake_word");
  await render(true);
  expect(starts()).toHaveLength(1);
  const event = "stt:wake-word-detected";
  const handle = vi.mocked(listen).mock.calls.find(([name]) => name === event)![1];
  await act(async () => handle({ event, id: 1, payload: "Hello" }));
  expect(vi.mocked(invoke).mock.calls.some(([name]) => name === "stop_native_wake_word")).toBe(true);
  return {
    detected, render, starts, unmount,
    finishStop: () => act(async () => stop.resolve(null)),
    runRestart: () => act(async () => { await vi.advanceTimersByTimeAsync(0); }),
  };
}

it.each(["disable", "unmount"])("ignores detection if %s occurs while native stop is pending", async action => {
  const h = await startListening();
  try {
    if (action === "disable") await h.render(false);
    else await h.unmount();
    await h.finishStop();
    await h.runRestart();
    expect(h.detected).not.toHaveBeenCalled();
    expect(h.starts()).toHaveLength(1);
  } finally {
    if (action === "disable") await h.unmount();
  }
});

it.each(["disable", "unmount"])("does not restart after %s during the deferred resume", async action => {
  const h = await startListening();
  try {
    await h.finishStop();
    expect(h.detected).toHaveBeenCalledWith("Hello");
    if (action === "disable") await h.render(false);
    else await h.unmount();
    await h.runRestart();
    expect(h.starts()).toHaveLength(1);
  } finally {
    if (action === "disable") await h.unmount();
  }
});

it("delivers once and resumes once when continuous listening stays active", async () => {
  const h = await startListening();
  try {
    await h.finishStop();
    await h.runRestart();
    expect(h.detected).toHaveBeenCalledOnce();
    expect(h.starts()).toHaveLength(2);
    expect(h.starts()[1][1]).toMatchObject({ owner: 2, triggerOnSpeech: true });
  } finally { await h.unmount(); }
});

it("releases failed native capture and recovers once after the default microphone changes", async () => {
  const stop = deferred<null>();
  const devices = new EventTarget();
  vi.stubGlobal("navigator", { mediaDevices: devices });
  vi.mocked(invoke).mockImplementation(async name => name === "can_start_background_stt" ? true : name === "stop_native_wake_word" ? stop.promise : null);
  let state!: ReturnType<typeof useWakeWord>;
  function Harness({ enabled }: { enabled: boolean }) {
    state = useWakeWord({ enabled, mode: "speech", onWakeWordDetected: vi.fn() });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Harness, { enabled: true })));
  const handler = vi.mocked(listen).mock.calls.find(([name]) => name === "stt:wake-word-error")![1];
  await act(async () => handler({ event: "stt:wake-word-error", id: 1, payload: "Device not available" }));
  expect(state.error).toBe("Device not available");
  expect(invoke).toHaveBeenCalledWith("stop_native_wake_word", { owner: 1 }, undefined);
  await act(async () => {
    devices.dispatchEvent(new Event("devicechange"));
    devices.dispatchEvent(new Event("devicechange"));
  });
  expect(vi.mocked(invoke).mock.calls.filter(([name]) => name === "start_native_wake_word")).toHaveLength(1);
  await act(async () => stop.resolve(null));
  expect(vi.mocked(invoke).mock.calls.filter(([name]) => name === "start_native_wake_word")).toHaveLength(2);
  expect(state.error).toBeNull();
  await act(async () => root.unmount());
});

it("surfaces startup failure and a manual retry opens a new owner", async () => {
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockRejectedValue(new Error("Microphone permission denied")) } });
  let starts = 0;
  vi.mocked(invoke).mockImplementation(async name => {
    if (name === "can_start_background_stt") return true;
    if (name === "start_native_wake_word" && ++starts === 1) throw new Error("Native mic unavailable");
    if (name === "reserve_web_voice_capture") return "102";
    if (name === "finish_web_voice_capture") return true;
    return null;
  });
  let state!: ReturnType<typeof useWakeWord>;
  function Harness() {
    state = useWakeWord({ enabled: true, mode: "speech", onWakeWordDetected: vi.fn() });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Harness)));
  expect(state.error).toBe("Microphone permission denied");
  await act(async () => state.retry());
  expect(starts).toBe(2);
  expect(state.error).toBeNull();
  await act(async () => root.unmount());
});

it("checks again before falling back to a WebView microphone", async () => {
  const h = await pendingNativeCapture(false);
  try {
    await h.rejectStart();
    expect(vi.mocked(invoke).mock.calls.filter(([n]) => n === "can_start_background_stt")).toHaveLength(2);
    expect(h.getUserMedia).not.toHaveBeenCalled();
    expect(vi.mocked(invoke).mock.calls.map(([n]) => n)).not.toContain("reserve_web_voice_capture");
  } finally { await h.unmount(); }
});
