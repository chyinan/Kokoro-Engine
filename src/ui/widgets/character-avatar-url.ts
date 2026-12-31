// pattern: Mixed — pure URL mapping with a browser-platform read at the presentation boundary

import { previewArt } from "@/features/avatar/preview-art";
import type { CharacterRecord } from "@/lib/kokoro-bridge";

/** Presentation only: keep the user's avatar field empty until they upload one. */
export function characterAvatarPath(
  character: Pick<CharacterRecord, "avatar_path" | "source_format" | "template_id">
    & Partial<Pick<CharacterRecord, "template_version" | "template_snapshot_json">>,
  templateAvatar?: string | null,
): string | null {
  const path = character.avatar_path || templateAvatar || null;
  if (path) {
    if (character.source_format === "template" && character.template_id && character.template_version) {
      // Persisted template portraits are package-relative. Resolve only the
      // exact origin's declared default, never replace a custom avatar.
      let declared = templateAvatar;
      if (character.template_snapshot_json) {
        try {
          const snapshot = JSON.parse(character.template_snapshot_json);
          if (snapshot?.id === character.template_id && snapshot.version === character.template_version) {
            declared = snapshot.avatar;
          }
        } catch {
          // Existing malformed snapshots cannot authorize a package portrait.
        }
      }
      if (path === declared) {
        return `character-instance-resource://template-avatar/${encodeURIComponent(character.template_id)}/${encodeURIComponent(character.template_version)}`;
      }
    }
    return path;
  }
  if (character.source_format !== "template") return null;
  if (character.template_id === "kokoro") return previewArt.live?.portrait ?? null;
  if (character.template_id === "tsumugi") return previewArt.vrm?.portrait ?? null;
  return null;
}

export type CharacterAvatarUrlConverter = (path: string) => string;
export type CharacterAvatarPlatform = "windows" | "other";

function detectCharacterAvatarPlatform(): CharacterAvatarPlatform {
  return typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent)
    ? "windows"
    : "other";
}

/** Maps character avatar references at the presentation boundary. */
export function mapCharacterAvatarUrl(
  path: string,
  convertFileSrc: CharacterAvatarUrlConverter,
  platform: CharacterAvatarPlatform = detectCharacterAvatarPlatform(),
): string {
  if (/^character-instance-resource:\/\//i.test(path)) {
    return platform === "windows"
      ? path.replace(/^character-instance-resource:\/\//i, "http://character-instance-resource.localhost/")
      : path;
  }
  if (/^(?:https?|asset|blob|data|character-instance-resource):/i.test(path)) {
    return path;
  }
  if (path.startsWith("/") || path.startsWith("./") || path.startsWith("../")) {
    return path;
  }
  return convertFileSrc(path);
}
