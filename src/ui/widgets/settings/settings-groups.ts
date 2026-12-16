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
export type SettingsGroupId = "basic" | "advanced";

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
    basic: {
        id: "basic",
        tabs: ["persona", "model", "tts", "stt", "bg", "imagegen"],
    },
    advanced: {
        id: "advanced",
        tabs: [...privacyTabs, "vision", "memory", "mcp", "mods", "bot", "api", ...jailbreakTabs, "pet", "backup", "about"],
    },
};

export function getSettingsGroupForTab(tab: string): SettingsGroupId {
    return SETTINGS_GROUPS.basic.tabs.includes(tab as SettingsTabId) ? "basic" : "advanced";
}

export function getSettingsTabIds(): readonly SettingsTabId[] {
    return SETTINGS_TAB_IDS;
}
