// pattern: Functional Core

export const DEFAULT_BACKGROUND_URL = "/backgrounds/default-cozy-room.png";

export type FileAssetUrlConverter = (path: string) => string;

/** Converts filesystem-backed character backgrounds at the presentation boundary. */
export function mapBackgroundAssetUrl(
  path: string | null,
  convertFileSrc: FileAssetUrlConverter,
  source?: "package",
): string | null {
  if (!path) return null;
  if (/^(?:https?|asset|blob|data):/i.test(path)) return path;
  // A package reference is a native filesystem path on every platform,
  // including POSIX paths that also look like web-root-relative assets.
  if (source === "package") return convertFileSrc(path);
  // Public Vite assets and relative web paths are already browser-addressable.
  if (path.startsWith("/") || path.startsWith("./") || path.startsWith("../")) return path;
  return convertFileSrc(path);
}
