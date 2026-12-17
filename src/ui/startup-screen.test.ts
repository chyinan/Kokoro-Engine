// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareStartupScreen } from "./startup-screen";

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="root"></div><div id="startup"></div>';
  vi.spyOn(document, "readyState", "get").mockReturnValue("complete");
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => window.setTimeout(() => fn(performance.now()), 16));
});

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("keeps the logo visible after early React output and a fast model load", () => {
  const reveal = prepareStartupScreen();
  document.getElementById("root")!.append(document.createElement("div"));
  reveal();
  reveal();
  vi.advanceTimersByTime(900);
  expect(document.querySelector("[data-leaving]")).toBeNull();
  vi.advanceTimersByTime(20);
  expect(document.querySelector("[data-leaving]")).toBeTruthy();
  vi.advanceTimersByTime(240);
  expect(document.getElementById("startup")).toBeNull();
});

it("waits for the avatar and allows a frame to paint before leaving", () => {
  const reveal = prepareStartupScreen();
  vi.advanceTimersByTime(2000);
  reveal();
  vi.advanceTimersByTime(16);
  expect(document.querySelector("[data-leaving]")).toBeNull();
  vi.advanceTimersByTime(16);
  expect(document.querySelector("[data-leaving]")).toBeTruthy();
});
