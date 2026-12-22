// pattern: Functional Core

import { describe, expect, it } from "vitest";

import {
  SETTINGS_GROUPS,
  getSettingsGroupForTab,
  getSettingsTabIds,
  normalizeSettingsTabId,
  relatedSettingsTabs,
} from "./settings-groups";

describe("settings groups", () => {
  it("normalizes persisted tab IDs before loading the settings UI", () => {
    for (const id of getSettingsTabIds()) expect(normalizeSettingsTabId(id)).toBe(id);
    expect(normalizeSettingsTabId("telegram")).toBe("bot");
    for (const id of [undefined, null, "", "unknown"]) expect(normalizeSettingsTabId(id)).toBe("bg");
  });

  it("places every available page in exactly one section", () => {
    expect(getSettingsGroupForTab("model")).toBe("character");
    expect(getSettingsGroupForTab("memory")).toBe("character");
    expect(getSettingsGroupForTab("stt")).toBe("services");
    expect(getSettingsGroupForTab("backup")).toBe("application");
    expect(relatedSettingsTabs("pet")).toEqual(["bg", "pet"]);
    expect(relatedSettingsTabs("vision")).toEqual(["vision", "imagegen"]);
    expect(relatedSettingsTabs("mods")).toEqual(["mods", "mcp"]);
    expect(relatedSettingsTabs("mcp")).toEqual(["mods", "mcp"]);
    const allTabs = getSettingsTabIds();
    const groupedTabs = Object.values(SETTINGS_GROUPS).flatMap(group => group.tabs);
    expect(groupedTabs).toHaveLength(allTabs.length);
    for (const id of allTabs) {
      expect(relatedSettingsTabs(id)).toContain(id);
      for (const tab of relatedSettingsTabs(id)) expect(allTabs).toContain(tab);
    }
    expect(new Set(groupedTabs)).toEqual(new Set(allTabs));
  });
});
