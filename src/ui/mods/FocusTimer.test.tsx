// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Countdown, FocusTimer, readFocusTimer } from "./FocusTimer";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("accepts only bounded whole minutes", () => {
  expect(readFocusTimer({ focusTimer: { workMinutes: 25, breakMinutes: 5 } })).toEqual({ focus: 1500, rest: 300 });
  for (const workMinutes of [0, -1, 0.5, 181, "10", null]) {
    expect(readFocusTimer({ focusTimer: { workMinutes, breakMinutes: 5 } })).toBeNull();
  }
});

it("pauses, completes, and switches to the break without auto-starting", () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  const click = (name: string) => act(() => host.querySelector<HTMLButtonElement>(`[aria-label="contentLibrary.${name}"]`)!.click());
  try {
    act(() => root.render(<Countdown durations={{ focus: 3, rest: 2 }} close={vi.fn()} />));
    click("start");
    act(() => { vi.advanceTimersByTime(1000); });
    click("pause");
    act(() => { vi.advanceTimersByTime(5000); });
    expect(host.textContent).toContain("0:02");
    click("start");
    act(() => { vi.advanceTimersByTime(2000); });
    expect(host.textContent).toContain("contentLibrary.done");
    click("next");
    act(() => { vi.advanceTimersByTime(5000); });
    expect(host.textContent).toContain("contentLibrary.rest0:02");
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
  }
});

const events = vi.hoisted(() => ({ layout: (_value: unknown) => {}, readLayout: vi.fn(async (): Promise<unknown> => null) }));
vi.mock("@/lib/kokoro-bridge", () => ({
  getModLayout: events.readLayout,
  disableMod: vi.fn(async () => undefined),
  onModLayoutOverride: async (listener: typeof events.layout) => {
    events.layout = listener;
    return () => {};
  },
}));

it("keeps the running timer across unrelated layouts and closes it on timer removal", () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() => root.render(<FocusTimer />));
    act(() => events.layout({ focusTimer: { workMinutes: 25, breakMinutes: 5 } }));
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="contentLibrary.start"]')!.click());
    act(() => { vi.advanceTimersByTime(2000); });
    act(() => events.layout({ theme: "tidal-blue" }));
    expect(host.querySelector("time")?.textContent).toBe("24:58");
    act(() => events.layout(null));
    expect(host.querySelector("time")).toBeNull();
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
  }
});
