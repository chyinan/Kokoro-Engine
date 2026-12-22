import type { ModManifest } from "@/lib/kokoro-bridge";

export const companionIds = [
  "joint-diary", "music-companion", "daily-greetings", "companion-letters",
  "smart-reminders", "weather-assistant", "water-reminders", "todo-list", "system-monitor",
  "daily-fortune", "memory-capsule",
] as const;
export type CompanionId = typeof companionIds[number];

export function isCompanion(id: string): id is CompanionId {
  return companionIds.some(item => item === id);
}

export function exclusiveSlot(mod: ModManifest) {
  if (mod.layout === "companion.json" && isCompanion(mod.id)) return null;
  if (mod.layout && !mod.theme && !mod.entry && !mod.ui_entry && !mod.scripts.length &&
      !Object.keys(mod.components).length) return "timer";
  return "interface";
}

export function conflictingMod(mod: ModManifest, installed: readonly ModManifest[], enabled: readonly string[]) {
  const slot = exclusiveSlot(mod);
  return slot && installed.find(other => other.id !== mod.id && enabled.includes(other.id) && exclusiveSlot(other) === slot);
}

export function openCompanion(id: string) {
  window.dispatchEvent(new CustomEvent("kokoro:open-companion", { detail: id }));
}

export function localDay(now: number) {
  const date = new Date(now);
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}

export function reminder(text: string, now: number) {
  const relative = text.trim().replace(/^(?:提醒我|请提醒我)\s*/, "").match(/^(?:in\s*)?(\d+)\s*(分钟|分|小时|天|minutes?|mins?|hours?|days?|m|h|d)\s*(?:以?后)?\s*(.*)$/i);
  if (relative) {
    const factor = /^(天|d)/i.test(relative[2]) ? 1440 : /^(小时|h)/i.test(relative[2]) ? 60 : 1;
    const minutes = Number(relative[1]) * factor;
    const task = relative[3].replace(/^提醒我\s*/, "").trim();
    if (task && minutes > 0 && minutes <= 525600) return { due: now + minutes * 60000, text: task };
  }
  const clock = text.trim().match(/^(明天|今天|tomorrow|today)?\s*(上午|下午|晚上)?\s*(\d{1,2})(?:[:：](\d{2})|点(半|\d{1,2}分?)?)\s*(.+)$/i);
  if (!clock) return;
  const date = new Date(now);
  const hour = Number(clock[3]) + (["下午", "晚上"].includes(clock[2]) && Number(clock[3]) < 12 ? 12 : 0);
  const minute = clock[4] ? Number(clock[4]) : clock[5] === "半" ? 30 : parseInt(clock[5] || "0", 10);
  if (hour > 23 || minute > 59) return;
  date.setHours(hour, minute, 0, 0);
  if (/明天|tomorrow/i.test(clock[1]) || (!clock[1] && date.getTime() <= now)) date.setDate(date.getDate() + 1);
  if (date.getTime() > now) return { due: date.getTime(), text: clock[6].replace(/^提醒我\s*/, "") };
}

export function fortuneIndex(character: string, day: string, size: number) {
  let hash = 0;
  for (const ch of character + day) hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) >>> 0;
  return hash % size;
}

export interface Note {
  id: string;
  text: string;
  day: string;
  due?: number;
  done?: boolean;
}

export interface CompanionData {
  entries: Partial<Record<CompanionId, Note[]>>;
  morning: string;
  night: string;
  minutes: number;
  nextDrink: number;
  seen: Record<string, string>;
  automatic?: Partial<Record<CompanionId, boolean>>;
}

export function readCompanionData(key: string): CompanionData {
  const defaults: CompanionData = { entries: {}, morning: "08:00", night: "22:00", minutes: 60, nextDrink: 0, seen: {} };
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    return saved?.entries && saved?.seen ? { ...defaults, ...saved } : defaults;
  } catch { return defaults; }
}

export function scheduledNotices(data: CompanionData, enabled: string[], now: number) {
  const today = localDay(now);
  const date = new Date(now);
  const clock = [date.getHours(), date.getMinutes()].map(n => String(n).padStart(2, "0")).join(":");
  const notices: { id: CompanionId; key: string; message: string }[] = [];
  const seen = { ...data.seen };
  let nextDrink = data.nextDrink;
  const notify = (id: CompanionId, key: string, message = "") => {
    if (seen[key] === today) return;
    seen[key] = today;
    notices.push({ id, key, message });
  };
  if (enabled.includes("daily-greetings")) {
    for (const period of ["morning", "night"] as const) {
      const start = data[period];
      if (clock >= start && clock.slice(0, 2) === start.slice(0, 2)) notify("daily-greetings", period);
    }
  }
  if (enabled.includes("water-reminders")) {
    if (nextDrink && now >= nextDrink) notices.push({ id: "water-reminders", key: "drink", message: "" });
    if (!nextDrink || now >= nextDrink) nextDrink = now + data.minutes * 60000;
  }
  const entries = { ...data.entries };
  for (const id of ["smart-reminders", "memory-capsule"] as const) {
    if (!enabled.includes(id) || !entries[id]) continue;
    entries[id] = entries[id].map(note => {
      if (note.done || !note.due || note.due > now) return note;
      notices.push({ id, key: note.id, message: id === "memory-capsule" ? "" : note.text });
      return { ...note, done: true };
    });
  }
  return { notices, data: notices.length || nextDrink !== data.nextDrink ? { ...data, seen, nextDrink, entries } : data };
}
