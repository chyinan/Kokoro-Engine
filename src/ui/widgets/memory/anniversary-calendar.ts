import type { MemoryRecord } from "@/lib/kokoro-bridge";

export type Occasion = {
  id: string;
  title: string;
  day: string;
  review?: boolean;
};
export type Calendar = { manual: Occasion[]; hidden: string[] };

export function readCalendar(id: string): Calendar {
  try {
    const saved = localStorage.getItem("kokoro.anniversaries." + id);
    if (saved) return JSON.parse(saved);
    // Earlier builds kept these alongside the other optional companion tools.
    const old = JSON.parse(localStorage.getItem("kokoro.companions." + id) || "{}");
    const notes: {id: string; day: string; text: string}[] = old.entries?.anniversaries ?? [];
    return { manual: notes.map(n => ({ id: n.id, day: n.day, title: n.text })), hidden: [] };
  } catch { return { manual: [], hidden: [] }; }
}

const special = /生日|诞辰|誕生日|纪念日|紀念日|記念日|周年|初次见面|第一次见面|初めて会|初次相遇|相识|相識|交往开始|结婚|結婚|领证|領證|入籍|初めて出会|\bbirthday\b|\banniversary\b|first met|got married|생일|기념일|день рождения|годовщин/i;
const possible = /毕业|畢業|卒業|第一次|相遇|认识|認識|入学|入社|入职|出会|初めて|初次|领养|收养|搬家|graduat|adopted|first time|wedding/i;
const uncertain = /可能|好像|大概|也许|也許|不确定|不是|并非|並非|计划|預計|予定|らしい|かもしれ|ではない|maybe|perhaps|not sure|[?？]/i;
const months = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");

export function detectOccasions(rows: Pick<MemoryRecord, "id" | "content" | "status" | "tier">[]): Occasion[] {
  const found: Occasion[] = [];
  for (const row of rows) {
    if (row.status !== "active" || row.tier === "invalidated") continue;
    for (const raw of row.content.split(/(?<=[。！？!?\n；;])/u)) {
      const title = raw.trim().replace(/^\[[^\]]{1,36}\]\s*/, "");
      if (!special.test(title) && !possible.test(title)) continue;
      const dates = [...title.matchAll(/(?<![\d./-])(?:(\d{4})\s*[-/.年년]\s*)?(\d{1,2})\s*[-/.月월]\s*(\d{1,2})(?:日|号|號|일)?(?![\d/]|[.-]\d)/g)];
      const english = [...title.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/gi)];
      const candidates = [
        ...dates.map(m => ({ year: m[1], month: Number(m[2]), date: Number(m[3]), ambiguous: !m[1] && !/[月월]/.test(m[0]) })),
        ...english.map(m => ({ year: m[3], month: months.indexOf(m[1].toLowerCase()) + 1, date: Number(m[2]), ambiguous: false })),
      ];
      for (const {year, month, date, ambiguous} of candidates) {
        const suffix = String(month).padStart(2, "0") + "-" + String(date).padStart(2, "0");
        const iso = (year || "2000") + "-" + suffix;
        if (!Number.isFinite(Date.parse(iso)) || new Date(iso).toISOString().slice(0, 10) !== iso) continue;
        const day = year ? iso : suffix;
        found.push({ id: "memory:" + row.id + ":" + day, title: title.slice(0, 120), day,
          review: ambiguous || candidates.length > 1 || !special.test(title) || uncertain.test(raw) || title.length > 120 });
      }
    }
  }
  return found;
}

export function countdown(day: string, today: string) {
  const year = Number(today.slice(0, 4));
  const suffix = day.slice(-5);
  const annual = (y: number) => {
    const month = Number(suffix.slice(0, 2));
    const date = Math.min(Number(suffix.slice(3)), new Date(Date.UTC(y, month, 0)).getUTCDate());
    return Date.UTC(y, month - 1, date);
  };
  const start = day.length === 10 ? Date.parse(day) : undefined;
  const current = Date.parse(today);
  const next = Math.max(start ?? 0, annual(year) < current ? annual(year + 1) : annual(year));
  return { elapsed: start === undefined ? null : (current - start) / 86400000, until: (next - current) / 86400000 };
}

export function calendarRows(data: Calendar, detected: Occasion[], today: string) {
  const unique = new Set<string>();
  const hidden = new Set(data.hidden);
  const ignored = new Set(detected.filter(row => hidden.has(row.id)).map(row => row.day + ":" + row.title.toLowerCase().replace(/\s+/g, "")));
  return [...data.manual, ...detected].filter(row => {
    const key = row.day + ":" + row.title.toLowerCase().replace(/\s+/g, "");
    if (hidden.has(row.id) || (ignored.has(key) && row.id.startsWith("memory:")) || unique.has(key) || unique.has(row.id)) return false;
    unique.add(key);
    unique.add(row.id);
    return true;
  }).map(row => ({ ...row, ...countdown(row.day, today) }))
    .sort((a, b) => Number(!!a.review) - Number(!!b.review) || a.until - b.until);
}
