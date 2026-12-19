import type { SettingsTabId } from "./settings-groups";

type ApplyMode = "draft" | "instant" | "mixed" | "actions";

// Classify the controls shown on a page, not the footer's cross-page action.
// Explicit actions (for example installing a mod) keep their own confirmation.
export const settingsApplyMode = {
    persona: "mixed",
    model: "mixed",
    tts: "draft",
    memory: "instant",
    api: "mixed",
    stt: "draft",
    vision: "draft",
    imagegen: "draft",
    bot: "mixed",
    mcp: "instant",
    mods: "actions",
    bg: "mixed",
    pet: "instant",
    backup: "mixed",
    privacy: "draft",
    jailbreak: "draft",
    about: "actions",
} satisfies Record<SettingsTabId, ApplyMode>;
