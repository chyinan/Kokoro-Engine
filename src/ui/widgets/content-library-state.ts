// pattern: Functional Core

import type { RegistryEntry } from "@/lib/kokoro-bridge";

export const CONTENT_LIBRARY_OFFICIAL_REGISTRY =
  "https://raw.githubusercontent.com/chyinan/Kokoro-Registry/main/registry/v1/index.json";
export const CONTENT_LIBRARY_OFFICIAL_IDENTITY = "github.com/chyinan/Kokoro-Registry/registry-v1";

export type ContentLibraryTab = "character" | "mod";
export type ContentLibraryEntry = RegistryEntry & { content_type: ContentLibraryTab };
export type ContentOperation = "install" | "update" | "remove";
export type ContentVersionState = "available" | "installed" | "update-available";

export type ContentPendingOperation = {
  readonly operation: ContentOperation;
  readonly contentType: ContentLibraryTab;
  readonly entryId: string;
  readonly key: string;
};

export type ContentActionableError = {
  readonly message: string;
  readonly messageKey: string;
  readonly action: "retry" | "review";
};

export type ContentUrlWarning = {
  readonly url: string;
  readonly contentType: ContentLibraryTab;
};

export type InstalledContentPackage = {
  readonly contentType: ContentLibraryTab;
  readonly id: string;
  readonly version: string;
  readonly name?: string;
};

export type ContentLibraryState = {
  readonly activeTab: ContentLibraryTab;
  readonly pending: ContentPendingOperation | null;
  readonly installedVersions: Readonly<Record<string, string>>;
  /** Keep every installed character version, not just the newest marketplace badge. */
  readonly characterPackages: ReadonlyArray<InstalledContentPackage>;
  readonly error: ContentActionableError | null;
  readonly urlWarning: ContentUrlWarning | null;
};

export type ContentLibraryEvent =
  | { readonly type: "tab-selected"; readonly tab: ContentLibraryTab }
  | { readonly type: "operation-started"; readonly operation: ContentOperation; readonly contentType: ContentLibraryTab; readonly entryId: string }
  | { readonly type: "operation-succeeded"; readonly operation: ContentOperation; readonly contentType: ContentLibraryTab; readonly entryId: string; readonly version?: string; readonly name?: string }
  | { readonly type: "operation-failed"; readonly operation: ContentOperation; readonly contentType: ContentLibraryTab; readonly entryId: string; readonly error: unknown }
  | { readonly type: "url-warning-opened"; readonly url: string; readonly contentType: ContentLibraryTab }
  | { readonly type: "installed-refreshed"; readonly scope?: ContentLibraryTab; readonly packages: ReadonlyArray<InstalledContentPackage> }
  | { readonly type: "url-warning-dismissed" }
  | { readonly type: "error-dismissed" };

export function createContentLibraryState(
  installedVersions: Readonly<Record<string, string>> = {},
): ContentLibraryState {
  const normalizedInstalledVersions: Record<string, string> = {};
  for (const [key, version] of Object.entries(installedVersions)) {
    const separator = key.indexOf(":");
    const contentType = separator === -1 ? "character" : key.slice(0, separator);
    const id = separator === -1 ? key : key.slice(separator + 1);
    if (isValidContentType(contentType) && isValidContentId(id) && isValidContentVersion(version)) {
      normalizedInstalledVersions[contentKey(contentType, id)] = version;
    }
  }
  return {
    activeTab: "character",
    pending: null,
    installedVersions: normalizedInstalledVersions,
    characterPackages: Object.entries(normalizedInstalledVersions)
      .filter(([key]) => key.startsWith("character:"))
      .map(([key, version]) => ({ contentType: "character", id: key.slice("character:".length), version })),
    error: null,
    urlWarning: null,
  };
}

export function reduceContentLibraryState(
  state: ContentLibraryState,
  event: ContentLibraryEvent,
): ContentLibraryState {
  switch (event.type) {
    case "tab-selected":
      return { ...state, activeTab: event.tab };
    case "operation-started":
      return {
        ...state,
        pending: {
          operation: event.operation,
          contentType: event.contentType,
          entryId: event.entryId,
          key: contentKey(event.contentType, event.entryId),
        },
        error: null,
      };
    case "operation-succeeded": {
      const installedVersions = { ...state.installedVersions };
      const key = contentKey(event.contentType, event.entryId);
      let characterPackages = state.characterPackages;
      if (event.contentType === "character") {
        if (event.operation === "remove") {
          characterPackages = characterPackages.filter(pkg => pkg.id !== event.entryId
            || (event.version !== undefined && pkg.version !== event.version));
        } else if (event.version && isValidContentId(event.entryId) && isValidContentVersion(event.version)) {
          characterPackages = [
            ...characterPackages.filter(pkg => pkg.id !== event.entryId || pkg.version !== event.version),
            { contentType: "character", id: event.entryId, version: event.version, name: event.name },
          ];
        }
        delete installedVersions[key];
        for (const pkg of characterPackages) {
          if (pkg.id === event.entryId && (!installedVersions[key]
            || compareContentVersions(pkg.version, installedVersions[key]) > 0)) {
            installedVersions[key] = pkg.version;
          }
        }
      } else if (event.operation === "remove") {
        delete installedVersions[key];
      } else if (event.version && isValidContentId(event.entryId) && isValidContentVersion(event.version)) {
        installedVersions[key] = event.version;
      }
      return { ...state, pending: null, installedVersions, characterPackages, error: null };
    }
    case "installed-refreshed": {
      const prefix = event.scope ? event.scope + ":" : "";
      const installedVersions: Record<string, string> = prefix
        ? Object.fromEntries(Object.entries(state.installedVersions).filter(([key]) => !key.startsWith(prefix)))
        : {};
      const characterPackages = event.scope === "mod" ? state.characterPackages
        : Array.from(new Map(
          event.packages
            .filter(pkg => pkg.contentType === "character" && isValidContentId(pkg.id) && isValidContentVersion(pkg.version))
            .map(pkg => [pkg.id + "@" + pkg.version, pkg]),
        ).values());
      for (const packageEntry of event.packages) {
        if (isValidContentType(packageEntry.contentType)
          && isValidContentId(packageEntry.id)
          && isValidContentVersion(packageEntry.version)) {
          const key = contentKey(packageEntry.contentType, packageEntry.id);
          const previous = installedVersions[key];
          if (!previous || compareContentVersions(packageEntry.version, previous) > 0) {
            installedVersions[key] = packageEntry.version;
          }
        }
      }
      return { ...state, installedVersions, characterPackages };
    }
    case "operation-failed":
      return {
        ...state,
        pending: null,
        error: getActionableContentError(event.error),
      };
    case "url-warning-opened":
      return { ...state, urlWarning: { url: event.url, contentType: event.contentType } };
    case "url-warning-dismissed":
      return { ...state, urlWarning: null };
    case "error-dismissed":
      return { ...state, error: null };
  }
}

export function selectRegistryEntries(
  entries: ReadonlyArray<RegistryEntry>,
  tab: ContentLibraryTab,
): Array<ContentLibraryEntry> {
  return entries.filter((entry): entry is ContentLibraryEntry =>
    entry.content_type === tab && isValidContentId(entry.id) && isValidContentVersion(entry.version));
}

export function contentKey(contentType: ContentLibraryTab, id: string): string {
  return `${contentType}:${id}`;
}

/** Never trust a self-asserted official label from a custom registry or URL. */
export function getContentTrustLabel(
  entry: Readonly<RegistryEntry>,
  registryUrl: string = CONTENT_LIBRARY_OFFICIAL_REGISTRY,
): "official" | "community" | "unverified" {
  if (
    entry.trust === "official" &&
    registryUrl === CONTENT_LIBRARY_OFFICIAL_REGISTRY &&
    entry.trust_source === CONTENT_LIBRARY_OFFICIAL_REGISTRY &&
    entry.registry_identity === CONTENT_LIBRARY_OFFICIAL_IDENTITY
  ) {
    return "official";
  }
  if (entry.trust === "unverified") return "unverified";
  return "community";
}

type ParsedContentVersion = {
  readonly core: readonly [bigint, bigint, bigint];
  readonly prerelease: ReadonlyArray<bigint | string>;
};

const CONTENT_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const MAX_SEMVER_NUMBER = 18446744073709551615n;

function isValidContentType(value: string): value is ContentLibraryTab {
  return value === "character" || value === "mod";
}

function isValidContentId(value: string): boolean {
  return CONTENT_ID_PATTERN.test(value);
}

function parseContentVersion(value: string): ParsedContentVersion | null {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(value);
  if (!match) return null;
  const core = [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])] as const;
  if (core.some((number) => number > MAX_SEMVER_NUMBER)) return null;
  const prerelease = (match[4] ?? "").split(".").filter(Boolean).map((identifier) => {
    if (/^\d+$/.test(identifier)) {
      if (identifier.length > 1 && identifier.startsWith("0")) return null;
      const number = BigInt(identifier);
      return number > MAX_SEMVER_NUMBER ? null : number;
    }
    return identifier;
  });
  if (prerelease.some((identifier): identifier is null => identifier === null)) {
    return null;
  }
  return {
    core,
    prerelease: prerelease as ReadonlyArray<bigint | string>,
  };
}

function isValidContentVersion(value: string): boolean {
  return parseContentVersion(value) !== null;
}

/** Compare validated registry versions using SemVer 2.0 precedence rules. */
export function compareContentVersions(left: string, right: string): number {
  const a = parseContentVersion(left);
  const b = parseContentVersion(right);
  if (!a || !b) return left === right ? 0 : left < right ? -1 : 1;
  for (let index = 0; index < a.core.length; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index] > b.core[index] ? 1 : -1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    if (a.prerelease.length === b.prerelease.length) return 0;
    return a.prerelease.length === 0 ? 1 : -1;
  }
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const leftIdentifier = a.prerelease[index];
    const rightIdentifier = b.prerelease[index];
    if (leftIdentifier === undefined || rightIdentifier === undefined) {
      return leftIdentifier === undefined ? -1 : 1;
    }
    if (typeof leftIdentifier === "bigint" && typeof rightIdentifier === "bigint") {
      if (leftIdentifier !== rightIdentifier) return leftIdentifier > rightIdentifier ? 1 : -1;
    } else if (typeof leftIdentifier === "bigint") {
      return -1;
    } else if (typeof rightIdentifier === "bigint") {
      return 1;
    } else if (leftIdentifier !== rightIdentifier) {
      return leftIdentifier < rightIdentifier ? -1 : 1;
    }
  }
  return 0;
}

export function getContentVersionState(
  entry: Readonly<RegistryEntry>,
  installedVersion: string | null | undefined,
): ContentVersionState {
  if (!installedVersion) return "available";
  return compareContentVersions(entry.version, installedVersion) > 0 ? "update-available" : "installed";
}

export function getUrlInstallWarning(url: string): string {
  return `This URL is not part of the official registry. The package is untrusted until validation succeeds (${url}). Continue only if you trust the source.`;
}

export function getSafePreviewUrl(value: string, downloadUrl?: string): string | null {
  if (!value || value.trim() !== value || /\s/.test(value)) return null;
  try {
    const isAbsolute = value.startsWith("https://");
    // A registry archive is not an HTTP directory. Relative package paths
    // must stay metadata-only until the publisher supplies a public preview
    // URL; resolving them against `<archive>.zip` creates a broken link.
    if (!isAbsolute) return null;
    const base = downloadUrl ? new URL(downloadUrl) : undefined;
    if (base && (base.protocol !== "https:" || base.username !== "" || base.password !== "")) return null;
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function getActionableContentError(error: unknown): ContentActionableError {
  const raw = error instanceof Error
    ? error.message
    : typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
      ? error.message
      : String(error);
  const normalized = raw.toLowerCase();
  if (normalized === "steam_mod_restricted") {
    return { message: "steam_mod_restricted", messageKey: "settings.privacy.mods", action: "review" };
  }
  if (normalized.includes("incompatible") || normalized.includes("engine version")) {
    return {
      message: "This package is not compatible with the current engine. Review the compatibility range and choose another version.",
      messageKey: "contentLibrary.errors.incompatible",
      action: "review",
    };
  }
  const issue = (key: string, message: string, action: ContentActionableError["action"] = "retry") =>
    ({ messageKey: "contentLibrary.errors." + key, message, action });
  if (normalized === "installed_not_enabled")
    return issue("enable", "Installed, but activation failed. Retry to enable it.");
  if (/no space left|disk full|os error (?:28|112)\b|磁盘空间不足/.test(normalized))
    return issue("disk", "Free up disk space and retry.");
  if (/permission denied|access is denied|os error (?:5|13)\b|拒绝访问/.test(normalized))
    return issue("access", "Check write access to the installation folder and try again.");
  if (/exceeds download size limit|archive too large/.test(normalized))
    return issue("size", "The package is too large. Choose a smaller package.", "review");
  if (/checksum|validation|corrupt|size mismatch|invalid .*archive|unsafe archive|does not match package/.test(normalized))
    return issue("validation", "Package validation failed. Check the source before installing.", "review");
  if (/http(?: status)? (?:404|410)\b/.test(normalized))
    return issue("missing", "This file is no longer available. Refresh the market or check the link.", "review");
  if (/http(?: status)? (?:429|5\d\d)\b/.test(normalized))
    return issue("busy", "The server is temporarily unavailable. Try again later.");
  if (/timeout|timed out|超时/.test(normalized))
    return issue("timeout", "The download timed out. Check your connection and retry.");
  if (/network|download|failed to fetch|error sending request|failed to read (archive|registry index)|dns|connection|连接失败/.test(normalized))
    return issue("download", "The download failed. Check your connection and retry.");
  return issue("generic", "Content operation failed. Review the package and retry.");
}

const modSections = {
  companion: ["joint-diary", "companion-letters", "memory-capsule", "daily-greetings", "music-companion", "daily-fortune"],
  planning: ["focus-timer", "todo-list", "smart-reminders", "water-reminders"],
  utilities: ["weather-assistant", "system-monitor"],
  themes: ["pine-study", "amber-break", "lunar-desk", "rose-mist", "tidal-blue"],
};

export type ModFilter = "all" | "extensions" | "themes";
type ModSection = keyof typeof modSections;

export function groupMods<T extends { id: string; name: string; theme?: string | null }>(
  items: readonly T[], filter: ModFilter,
) {
  const sections = Object.keys(modSections) as ModSection[];
  const buckets = new Map(sections.map(section => [section, [] as T[]]));
  for (const item of items) {
    const section = item.theme ? "themes" : sections.find(key => modSections[key].includes(item.id))
      ?? (/(^|-)theme(-|$)/.test(item.id) ? "themes" : "utilities");
    if (filter !== "all" && (filter === "themes") !== (section === "themes")) continue;
    buckets.get(section)!.push(item);
  }
  return [...buckets].filter(([, entries]) => entries.length).map(([section, entries]) => {
    const order = modSections[section];
    const rank = (id: string) => order.includes(id) ? order.indexOf(id) : order.length;
    entries.sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name));
    return { section, entries };
  });
}
