import type { Distribution } from "./generated/ipc";

declare global {
  interface Window {
    readonly __KOKORO_DISTRIBUTION__?: Readonly<Distribution>;
  }
}

// Rust initializes every desktop window before the first React render.
// Standalone Vite previews use their build mode without needing a Tauri host.
const steamPreview = import.meta.env.MODE === "steam";
export const distribution: Readonly<Distribution> =
  (typeof window !== "undefined" && window.__KOKORO_DISTRIBUTION__) || Object.freeze({
    channel: steamPreview ? "steam" : "community",
    allowCustomLive2d: !steamPreview,
    allowJailbreak: !steamPreview,
    restrictExplicitContent: steamPreview,
  });
