import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CalendarHeart, Check, Plus, RotateCw, X } from "lucide-react";
import { createEventSubscriptions } from "@/lib/event-subscriptions";
import { events } from "@/lib/generated/ipc";
import { getMemoryEnabled, listMemories, setTodayAnniversaries } from "@/lib/kokoro-bridge";
import { localDay } from "@/ui/mods/companion-tools";
import { AnniversaryDate, formatOccasionDay } from "./AnniversaryDate";
import { calendarRows, detectOccasions, readCalendar, type Calendar, type Occasion } from "./anniversary-calendar";
import { inputClasses } from "../../styles/settings-primitives";

async function scan(id: string, current: () => boolean) {
  const detected: Occasion[] = [];
  let offset = 0;
  while (current()) {
    const page = await listMemories(id, 200, offset);
    detected.push(...detectOccasions(page.memories));
    offset += page.memories.length;
    if (!page.memories.length || offset >= page.total) break;
  }
  return detected;
}

function useCalendar(id: string, sync: boolean) {
  const [rows, setRows] = useState<ReturnType<typeof calendarRows>>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const revision = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++revision.current;
    const current = () => revision.current === request;
    if (!id) return;
    setBusy(true);
    try {
      const enabled = await getMemoryEnabled();
      if (!current()) return;
      const today = localDay(Date.now());
      const detected = enabled ? await scan(id, current) : [];
      if (!current()) return;
      const next = calendarRows(readCalendar(id), detected, today);
      if (sync) {
        await setTodayAnniversaries(id, today, enabled
          ? next.filter(item => !item.review && item.until === 0).map(item => item.title) : []);
      } else setRows(next);
      if (current()) setFailed(false);
    } catch {
      if (current()) setFailed(true);
    } finally {
      if (current()) setBusy(false);
    }
  }, [id, sync]);
  useEffect(() => {
    let day = localDay(Date.now());
    let pending: number | undefined;
    const queue = () => {
      window.clearTimeout(pending);
      pending = window.setTimeout(refresh, 150);
    };
    const checkDay = () => {
      const next = localDay(Date.now());
      if (next !== day) { day = next; void refresh(); }
    };
    const subscriptions = createEventSubscriptions();
    subscriptions.listen(events.memoryUpdated.listen, event => {
      if (!event.payload || event.payload === id) queue();
    });
    window.addEventListener("kokoro:calendar-changed", queue);
    window.addEventListener("focus", checkDay);
    const clock = window.setInterval(checkDay, 60000);
    void refresh();
    return () => {
      revision.current++;
      subscriptions.dispose();
      window.clearInterval(clock);
      window.clearTimeout(pending);
      window.removeEventListener("focus", checkDay);
      window.removeEventListener("kokoro:calendar-changed", queue);
    };
  }, [id, refresh]);
  return { rows, refresh, busy, failed };
}

export function AnniversarySync({ characterId }: { characterId: string }) {
  useCalendar(characterId, true);
  return null;
}

export function AnniversaryList({ characterId }: { characterId: string }) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage || i18n.language;
  const label = (key: string) => t("calendar." + key);
  const { rows, refresh, busy, failed } = useCalendar(characterId, false);
  const [checkedAt, setCheckedAt] = useState("");
  const [title, setTitle] = useState("");
  const [day, setDay] = useState("");
  const [error, setError] = useState(false);
  function change(edit: (data: Calendar) => Calendar) {
    try {
      const next = edit(readCalendar(characterId));
      localStorage.setItem("kokoro.anniversaries." + characterId, JSON.stringify(next));
      setError(false);
      window.dispatchEvent(new Event("kokoro:calendar-changed"));
      return true;
    } catch { setError(true); return false; }
  }
  function save(item: Occasion) {
    return change(data => ({
      ...data, manual: [item, ...data.manual.filter(old => old.id !== item.id)],
      hidden: data.hidden.filter(id => id !== item.id),
    }));
  }
  return <section className="content-workspace space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="settings-description">{label("hint")}</span>
      <button type="button" disabled={busy} onClick={async () => { await refresh(); setCheckedAt(new Date().toLocaleTimeString(language)); }}
        className="inline-flex items-center gap-2 text-xs text-[var(--settings-accent)]">
        <RotateCw className={busy ? "animate-spin" : ""} size={14} />{label("scan")}{checkedAt && !failed && !busy && <span role="status">✓ {checkedAt}</span>}
      </button>
    </div>
    <form className="flex flex-wrap gap-2" onSubmit={e => {
      e.preventDefault();
      if (characterId && day && title.trim() && save({ id: crypto.randomUUID(), title: title.trim(), day })) {
        setTitle(""); setDay("");
      }
    }}>
      <input className={inputClasses + " flex-1 min-w-36"} aria-label={label("name")} placeholder={label("name")}
        required maxLength={120} value={title} onChange={e => setTitle(e.target.value)} />
      <AnniversaryDate value={day} onChange={setDay} />
      <button type="submit" className="content-action" disabled={!characterId || !day || !title.trim()}>
        <Plus size={15}/>{t("companions.add")}
      </button>
    </form>
    {(failed || error) && <p role="alert">{label("failure")}</p>}
    {!busy && !rows.length && <p className="settings-description py-6 text-center">{label("empty")}</p>}
    {rows.map(item => <article key={item.id} className="flex items-center gap-3 rounded-xl border border-[var(--color-border)] bg-black/15 p-4">
      <CalendarHeart size={18} className="shrink-0 text-[var(--settings-accent)]" />
      <div className="min-w-0 flex-1"><p className="break-words text-sm">{item.title}</p>
        <p className="settings-description">{formatOccasionDay(item.day, language)} · {label(item.review ? "review" : item.id.startsWith("memory:") ? "source" : "manual")}
          {item.elapsed !== null && item.elapsed >= 0 && " · " + t("calendar.elapsed", { count: item.elapsed })}</p>
      </div>
      <strong className="text-sm text-[var(--settings-accent)]">{item.until ? t("calendar.until", {count:item.until}) : label("today")}</strong>
      {item.review && <button type="button" className="content-action" onClick={() => save({ id:item.id, day:item.day, title:item.title })}>
        <Check size={14}/>{label("confirm")}</button>}
      <button type="button" aria-label={label("remove")} title={label("remove")} onClick={() => change(data => ({
        manual: data.manual.filter(row => row.id !== item.id),
        hidden: item.id.startsWith("memory:") ? [...new Set([...data.hidden, item.id])] : data.hidden,
      }))}><X size={16}/></button>
    </article>)}
  </section>;
}
