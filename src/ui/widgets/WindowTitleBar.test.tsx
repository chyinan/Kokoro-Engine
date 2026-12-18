// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit, TauriEvent } from "@tauri-apps/api/event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import WindowTitleBar from "./WindowTitleBar";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let maximized: boolean;
let toggles: number;
let checks: number;
let delayedChecks: Promise<boolean>[];

function deferMaximized() {
  let resolve!: (value: boolean) => void;
  delayedChecks.push(new Promise<boolean>(release => { resolve = release; }));
  return resolve;
}

function control(label: "maximize_window" | "restore_window") {
  return host.querySelector<HTMLButtonElement>(`button[aria-label="common.window_controls.${label}"]`);
}

async function resizeWindow(target: boolean) {
  maximized = target;
  await act(async () => {
    await emit(TauriEvent.WINDOW_RESIZED, { width: 1200, height: 800 });
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  mockWindows("main");
  maximized = false;
  toggles = 0;
  checks = 0;
  delayedChecks = [];
  mockIPC((command) => {
    if (command === "plugin:window|is_maximized") {
      checks++;
      return delayedChecks.shift() ?? maximized;
    }
    if (command === "plugin:window|toggle_maximize") {
      toggles++;
      maximized = !maximized;
    }
  }, { shouldMockEvents: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

async function mountTitleBar() {
  await act(async () => root.render(<WindowTitleBar />));
}

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  clearMocks();
  vi.useRealTimers();
});

it("lets Tauri own drag-region double-clicks and reflects native resize events", async () => {
  await mountTitleBar();
  const bar = host.querySelector('[data-tauri-drag-region]:not([data-tauri-drag-region="false"])')!;
  for (const target of [true, false]) {
    await act(async () => {
      // Tauri already toggles on the second mousedown (mouseup on macOS).
      maximized = target;
      window.dispatchEvent(new Event("resize"));
      bar.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    });
    expect(toggles).toBe(0);
    const label = target ? "restore_window" : "maximize_window";
    expect(host.querySelector(`button[aria-label="common.window_controls.${label}"]`)).not.toBeNull();
  }
});

it("still toggles once per explicit maximize and restore button click", async () => {
  await mountTitleBar();
  for (const label of ["maximize_window", "restore_window"]) {
    const button = host.querySelector<HTMLButtonElement>(`button[aria-label="common.window_controls.${label}"]`)!;
    await act(async () => button.click());
  }
  expect(toggles).toBe(2);
  expect(maximized).toBe(false);
});

it("does not let an initial read overwrite a newer native maximize observation", async () => {
  const returnOldState = deferMaximized();
  await mountTitleBar();

  expect(control("maximize_window")).not.toBeNull();
  await resizeWindow(true);
  expect(control("restore_window")).not.toBeNull();

  await act(async () => returnOldState(false));
  expect(control("restore_window")).not.toBeNull();
});

it("keeps a newer native restore when the maximize button's query returns late", async () => {
  await mountTitleBar();
  const returnButtonState = deferMaximized();
  await act(async () => control("maximize_window")!.click());
  expect(toggles).toBe(1);

  await resizeWindow(false);
  expect(control("maximize_window")).not.toBeNull();

  await act(async () => returnButtonState(true));
  expect(control("maximize_window")).not.toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(control("maximize_window")).not.toBeNull();
  expect(toggles).toBe(1);
});

it("does not run a previous mount's delayed check after remount", async () => {
  await mountTitleBar();
  await act(async () => control("maximize_window")!.click());
  expect(toggles).toBe(1);
  await act(async () => root.render(null));
  await mountTitleBar();
  expect(control("restore_window")).not.toBeNull();

  const checksAfterRemount = checks;
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(checks).toBe(checksAfterRemount);
});
