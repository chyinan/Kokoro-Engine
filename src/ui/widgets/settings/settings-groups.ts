// pattern: Functional Core

import { distribution } from "@/lib/distribution";

const privacyTabs = distribution.channel === "steam" ? ["privacy"] as const : [];
const jailbreakTabs = distribution.allowJailbreak ? ["jailbreak"] as const : [];

export const SETTINGS_TAB_IDS = [
    "api",
    "persona",
    "tts",
    "stt",
    "mods",
    "bg",
    "model",
    "imagegen",
    "memory",
    "vision",
    "mcp",
    "bot",
    ...privacyTabs,
    ...jailbreakTabs,
    "backup",
    "pet",
    "about",
] as const;

export type SettingsTabId = typeof SETTINGS_TAB_IDS[number];
export type SettingsGroupId = "character" | "services" | "application";

const SETTINGS_TAB_ID_SET = new Set<string>(SETTINGS_TAB_IDS);

export function normalizeSettingsTabId(tab: string | null | undefined): SettingsTabId {
    if (tab === "telegram") return "bot";
    return tab && SETTINGS_TAB_ID_SET.has(tab) ? (tab as SettingsTabId) : "bg";
}

export interface SettingsGroup {
    id: SettingsGroupId;
    tabs: readonly SettingsTabId[];
}

export const SETTINGS_GROUPS: Readonly<Record<SettingsGroupId, SettingsGroup>> = {
    character: { id: "character", tabs: ["persona", "model", "tts", "memory"] },
    services: { id: "services", tabs: ["api", ...jailbreakTabs, "stt", "vision", "imagegen", "bot", "mcp", "mods"] },
    application: { id: "application", tabs: ["bg", "pet", ...privacyTabs, "backup", "about"] },
};

// Preserve the existing deep links and drafts. Closely related pages share one sidebar entry.
const pairedPages: readonly SettingsTabId[][] = [
    ["vision", "imagegen"], ["mcp", "mods"], ["bg", "pet"], ["api", ...jailbreakTabs],
];

export function relatedSettingsTabs(tab: SettingsTabId): readonly SettingsTabId[] {
    return pairedPages.find(section => section.includes(tab)) ?? [tab];
}

export function getSettingsGroupForTab(tab: SettingsTabId): SettingsGroupId {
    return Object.values(SETTINGS_GROUPS).find(group => group.tabs.includes(tab))!.id;
}

export function getSettingsTabIds(): readonly SettingsTabId[] {
    return SETTINGS_TAB_IDS;
}
