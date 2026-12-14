// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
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

beforeEach(async () => {
  vi.useFakeTimers();
  mockWindows("main");
  maximized = false;
  toggles = 0;
  mockIPC((command) => {
    if (command === "plugin:window|is_maximized") return maximized;
    if (command === "plugin:window|toggle_maximize") {
      toggles++;
      maximized = !maximized;
    }
  }, { shouldMockEvents: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<WindowTitleBar />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  clearMocks();
  vi.useRealTimers();
});

it("lets Tauri own drag-region double-clicks and reflects native resize events", async () => {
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
  for (const label of ["maximize_window", "restore_window"]) {
    const button = host.querySelector<HTMLButtonElement>(`button[aria-label="common.window_controls.${label}"]`)!;
    await act(async () => button.click());
  }
  expect(toggles).toBe(2);
  expect(maximized).toBe(false);
});
