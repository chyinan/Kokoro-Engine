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
});

async function startListening() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const detected = vi.fn();
  const stop = deferred<null>();
  vi.mocked(invoke).mockImplementation(async command => command === "stop_native_wake_word" ? stop.promise : null);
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
