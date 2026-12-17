// Static renders keep the settings preview independent from the active WebGL stage.
type Preview = Partial<Record<"portrait" | "bust" | "hero" | "full", string>>;

export const previewArt: Partial<Record<"vrm" | "live", Preview>> = {
  vrm: import.meta.env.KOKORO_HAS_DEFAULT_VRM ? {
    portrait: "/avatar-previews/vrm-portrait.png",
    bust: "/avatar-previews/vrm-bust.png",
    hero: "/avatar-previews/vrm-hero.png",
    full: "/avatar-previews/vrm-full.png",
  } : undefined,
  live: import.meta.env.KOKORO_HAS_HIYORI ? {
    portrait: "/avatar-previews/hiyori-portrait.png",
    bust: "/avatar-previews/hiyori-bust.png",
    full: "/avatar-previews/hiyori-full.png",
  } : undefined,
};
