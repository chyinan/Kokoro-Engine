// pattern: Mixed — covers pure mapping and browser-platform URL translation

import { describe, expect, it, vi } from "vitest";

import { characterAvatarPath, mapCharacterAvatarUrl } from "./character-avatar-url";

describe("character avatar URL mapping", () => {
  it("keeps managed character protocol references browser-addressable", () => {
    const convertFileSrc = vi.fn((path: string) => `asset://${path}`);

    expect(mapCharacterAvatarUrl("character-instance-resource://custom/avatar.png", convertFileSrc))
      .toBe("character-instance-resource://custom/avatar.png");
    expect(convertFileSrc).not.toHaveBeenCalled();
  });

  it("maps managed character protocol references to the Windows WebView2 origin", () => {
    const convertFileSrc = vi.fn((path: string) => `asset://${path}`);

    expect(mapCharacterAvatarUrl("character-instance-resource://custom/avatar.png", convertFileSrc, "windows"))
      .toBe("http://character-instance-resource.localhost/custom/avatar.png");
    expect(convertFileSrc).not.toHaveBeenCalled();
  });

  it("converts filesystem avatar paths at the Tauri boundary", () => {
    const convertFileSrc = vi.fn((path: string) => `asset://${path}`);

    expect(mapCharacterAvatarUrl("C:/avatars/custom.png", convertFileSrc))
      .toBe("asset://C:/avatars/custom.png");
    expect(convertFileSrc).toHaveBeenCalledWith("C:/avatars/custom.png");
  });
});

describe("bundled character portraits", () => {
  it("selects the matching face by template and respects uploaded avatars", () => {
    const kokoro = { source_format: "template", template_id: "kokoro", avatar_path: null };
    expect(characterAvatarPath(kokoro)).toBe("/avatar-previews/hiyori-portrait.png");
    expect(characterAvatarPath({ ...kokoro, template_id: "tsumugi" })).toBe("/avatar-previews/vrm-portrait.png");
    expect(characterAvatarPath({ ...kokoro, avatar_path: "custom.png" })).toBe("custom.png");
    expect(characterAvatarPath({ ...kokoro, source_format: "manual", template_id: null })).toBeNull();
  });
});

describe("package character portraits", () => {
  const record = {
    source_format: "template", template_id: "spring", template_version: "1.0.0",
    avatar_path: "portrait.png",
    template_snapshot_json: JSON.stringify({ id: "spring", version: "1.0.0", avatar: "portrait.png" }),
  };
  it("uses the persisted instance version rather than the newest package", () => {
    expect(characterAvatarPath(record, "new.png"))
      .toBe("character-instance-resource://template-avatar/spring/1.0.0");
  });
  it("respects custom avatar paths and legacy non-package portraits", () => {
    expect(characterAvatarPath({ ...record, avatar_path: "character-instance-resource://custom/avatar.png" }))
      .toBe("character-instance-resource://custom/avatar.png");
    expect(characterAvatarPath({ ...record, source_format: "manual" })).toBe("portrait.png");
    expect(characterAvatarPath({ ...record, template_snapshot_json: null })).toBe("portrait.png");
  });
});
