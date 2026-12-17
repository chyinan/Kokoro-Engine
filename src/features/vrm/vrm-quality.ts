import { useSyncExternalStore } from "react";
import { APP_SETTING_KEYS, readStringSetting, writeStringSetting } from "@/lib/app-settings";

export type VrmQuality = "eco" | "standard" | "high";
const setting = APP_SETTING_KEYS.vrmQuality;
const changeEvent = "kokoro-vrm-quality-changed";

export function readVrmQuality(): VrmQuality {
  const value = readStringSetting(setting, "standard");
  return value === "eco" || value === "high" ? value : "standard";
}

export function saveVrmQuality(quality: VrmQuality) {
  writeStringSetting(setting, quality);
  // Native storage events are only delivered to the *other* WebViews.
  window.dispatchEvent(new Event(changeEvent));
}

function subscribe(onChange: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === setting || event.key === null) onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(changeEvent, onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(changeEvent, onChange);
  };
}

export function useVrmQuality() {
  return useSyncExternalStore(subscribe, readVrmQuality, () => "standard" as const);
}

export function vrmFrameLimit(quality: VrmQuality, maxFps = 60, idle = false) {
  if (quality === "eco") return maxFps > 0 ? Math.min(maxFps, 24) : 24;
  return idle && quality === "standard" && maxFps > 0 ? Math.min(maxFps, 24) : maxFps;
}

// Cap the physical drawing buffer as well as the scale so that resizing a
// large window on a high-DPI monitor cannot allocate an unbounded MSAA target.
export function vrmPixelRatio(quality: VrmQuality, width: number, height: number, deviceScale: number, idle = false) {
  const scale = deviceScale > 0 ? deviceScale : 1;
  const requested = quality === "high" ? Math.min(2.5, scale * 1.5)
    : quality === "eco" ? Math.min(1, scale * 0.85)
    : Math.min(scale, idle ? 1 : 2);
  const pixels = quality === "high" ? 8_294_400 : quality === "eco" ? 1_036_800 : 4_147_200;
  return Math.min(requested, Math.sqrt(pixels / (width * height)), 4096 / Math.max(width, height));
}
