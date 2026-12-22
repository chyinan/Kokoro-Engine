import { describe, expect, it } from "vitest";
import { conflictingMod, fortuneIndex, localDay, reminder, scheduledNotices, type CompanionData } from "./companion-tools";
import type { ModManifest } from "@/lib/kokoro-bridge";

const now = new Date(2026, 11, 22, 8, 10).getTime();
const data: CompanionData = {
  morning: "08:00", night: "22:00", nextDrink: now, minutes: 60, seen: {},
  entries: {
    "smart-reminders": [{ id: "b", text: "B", day: "2026-12-21", due: now }],
    "memory-capsule": [{ id: "c", text: "secret", day: "2026-12-21", due: now }],
  },
};

describe("companion activities", () => {
  it("handles reminders independently without leaking sealed text or repeating", () => {
    const ids = ["daily-greetings", "water-reminders", "smart-reminders", "memory-capsule"];
    expect(scheduledNotices(data, [], now).notices).toHaveLength(0);
    const result = scheduledNotices(data, ids, now);
    expect(result.notices.map(n => n.id)).toEqual(ids);
    expect(JSON.stringify(result.notices)).not.toContain("secret");
    expect(scheduledNotices(result.data, ids, now + 10000).notices).toEqual([]);
    expect(scheduledNotices(result.data, ids, now + 3600000).notices.map(n => n.id)).toEqual(["water-reminders"]);
    expect(scheduledNotices(result.data, ids, now + 14 * 3600000).notices[0].key).toBe("night");
  });
  it("reads relative and local clock reminders", () => {
    expect(reminder("20分钟后提醒我取快递", now)).toEqual({due:now + 1200000, text:"取快递"});
    expect(reminder("明天下午3点半开会", now)?.due).toEqual(new Date(2026, 11, 23, 15, 30).getTime());
    expect(reminder("today 08:00 test", now)).toBeUndefined();
    expect(reminder("tomorrow 23:61 test", now)).toBeUndefined();
    expect(reminder("in 5 minutes tea", now)?.due).toBe(now + 300000);
    expect(reminder("5分钟后", now)).toBeUndefined();
  });
  it("uses local days, for the daily fortune", () => {
    expect(localDay(now)).toBe("2026-12-22");
    expect(fortuneIndex("a",localDay(now),8)).toBe(fortuneIndex("a",localDay(now+1),8));
  });
  it("only conflicts within the owning slot", () => {
    const make = (id:string,layout:string|null,theme:string|null) => ({id,layout,theme,scripts:[],components:{}} as unknown as ModManifest);
    const mods = [make("water-reminders","companion.json",null),make("timer","layout.json",null),make("blue",null,"theme.json")];
    const ids = mods.map(m=>m.id);
    expect(conflictingMod(make("joint-diary","companion.json",null),mods,ids)).toBeFalsy();
    expect(conflictingMod(make("pink",null,"theme.json"),mods,ids)?.id).toBe("blue");
    expect(conflictingMod(make("another","layout.json",null),mods,ids)?.id).toBe("timer");
  });
});
