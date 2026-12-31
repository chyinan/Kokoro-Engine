import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Select } from "@/components/ui/select";
import { Pause, Play, RotateCcw, SkipForward, X } from "lucide-react";
import { createEventSubscriptions } from "@/lib/event-subscriptions";
import { disableMod, getModLayout, onModLayoutOverride } from "@/lib/kokoro-bridge";

export function readFocusTimer(layout: unknown) {
  if (!layout || typeof layout !== "object" || !("focusTimer" in layout)) return null;
  const timer = layout.focusTimer;
  if (!timer || typeof timer !== "object" || !("workMinutes" in timer) || !("breakMinutes" in timer)) return null;
  const minutes = (value: unknown): value is number =>
    typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 180;
  return minutes(timer.workMinutes) && minutes(timer.breakMinutes)
    ? { focus: timer.workMinutes * 60, rest: timer.breakMinutes * 60 } : null;
}

export function FocusTimer() {
  const [layout, setLayout] = useState<unknown>(null);
  useEffect(() => {
    const subscriptions = createEventSubscriptions();
    let disposed = false;
    let revision = 0;
    const subscription = subscriptions.listen(onModLayoutOverride, value => {
      if (value === null) {
        ++revision;
        clearTimerSnapshot();
        setLayout(null);
      } else if (readFocusTimer(value)) {
        ++revision;
        setLayout(value);
      }
    });
    // Request the retained layout only after subscribing. A subsequent timer
    // event wins over any earlier in-flight snapshot.
    void subscription.then(async () => {
      if (disposed) return;
      const requested = revision;
      const value = await getModLayout();
      if (disposed || requested !== revision) return;
      if (readFocusTimer(value)) setLayout(value);
      else {
        clearTimerSnapshot();
        setLayout(null);
      }
    }).catch(error => {
      if (!disposed) console.warn("[Mod] Failed to recover focus timer:", error);
    });
    return () => {
      disposed = true;
      subscriptions.dispose();
    };
  }, []);
  const durations = readFocusTimer(layout);
  if (!durations) return null;
  const { focusTimer: timer, timerModId } = layout as { focusTimer: { presets?: unknown }; timerModId?: string };
  const presets = Array.isArray(timer.presets)
    ? timer.presets.slice(0, 12).map(focusTimer => readFocusTimer({ focusTimer })).filter(item => item !== null)
    : [];
  const configuration = JSON.stringify([durations, presets]);
  const owner = timerModId ? JSON.stringify([timerModId, configuration]) : undefined;
  return <TimerPresets key={owner ?? configuration} initial={durations} presets={presets} owner={owner}
    close={() => timerModId ? void disableMod(timerModId).catch(console.error) : setLayout(null)} />;
}

type Durations = { focus: number; rest: number };
type TimerPhase = "focus" | "rest";
type TimerSnapshot = {
  owner: string;
  durations: Durations;
  phase: TimerPhase;
  remaining: number;
  deadline: number | null;
};

// Session storage survives a page reload, but the native manager decides
// whether this timer is still active. Never restore a timer merely because a
// saved countdown exists.
const TIMER_SESSION_KEY = "kokoro.focusTimer";
const sameDurations = (a: Durations, b: Durations) => a.focus === b.focus && a.rest === b.rest;

function readTimerSnapshot(owner?: string): TimerSnapshot | null {
  if (!owner) return null;
  try {
    const saved = JSON.parse(sessionStorage.getItem(TIMER_SESSION_KEY) ?? "null") as TimerSnapshot | null;
    if (!saved || saved.owner !== owner || !saved.durations
      || (saved.phase !== "focus" && saved.phase !== "rest")
      || !Number.isInteger(saved.durations.focus) || saved.durations.focus <= 0
      || !Number.isInteger(saved.durations.rest) || saved.durations.rest <= 0
      || !Number.isInteger(saved.remaining) || saved.remaining < 0
      || saved.remaining > saved.durations[saved.phase]
      || (saved.deadline !== null && !Number.isFinite(saved.deadline))) return null;
    return saved;
  } catch {
    return null;
  }
}

function clearTimerSnapshot() {
  try { sessionStorage.removeItem(TIMER_SESSION_KEY); } catch { /* unavailable storage */ }
}

function TimerPresets({ initial, presets, close, owner }: {
  initial: Durations; presets: Durations[]; close: () => void; owner?: string;
}) {
  const [selected, setSelected] = useState(() => {
    const saved = readTimerSnapshot(owner);
    return saved && [initial, ...presets].some(item => sameDurations(item, saved.durations)) ? saved.durations : initial;
  });
  return <Countdown key={JSON.stringify(selected)} durations={selected} close={close} presets={presets} owner={owner}
    onSelect={next => {
      if (sameDurations(next, selected)) return;
      if (owner) clearTimerSnapshot();
      setSelected(next);
    }} />;
}

export function Countdown({ durations, close, presets = [], onSelect, owner }: {
  durations: Durations; close: () => void; presets?: Durations[]; onSelect?: (value: Durations) => void; owner?: string;
}) {
  const { t } = useTranslation();
  const [initialState] = useState(() => {
    const saved = readTimerSnapshot(owner);
    if (!saved || !sameDurations(saved.durations, durations))
      return { phase: "focus" as TimerPhase, remaining: durations.focus, deadline: null as number | null };
    const remaining = saved.deadline === null ? saved.remaining
      : Math.max(0, Math.min(durations[saved.phase], Math.ceil((saved.deadline - Date.now()) / 1000)));
    return { phase: saved.phase, remaining,
      deadline: remaining && saved.deadline !== null ? Math.min(saved.deadline, Date.now() + remaining * 1000) : null };
  });
  const [phase, setPhase] = useState<TimerPhase>(initialState.phase);
  const [remaining, setRemaining] = useState(initialState.remaining);
  const [deadline, setDeadline] = useState<number | null>(initialState.deadline);
  useEffect(() => {
    if (!owner) return;
    const snapshot: TimerSnapshot = { owner, durations, phase, remaining, deadline };
    try { sessionStorage.setItem(TIMER_SESSION_KEY, JSON.stringify(snapshot)); } catch { /* optional recovery */ }
  }, [owner, durations, phase, remaining, deadline]);
  useEffect(() => {
    if (deadline === null) return;
    const tick = () => {
      const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setRemaining(seconds);
      if (!seconds) setDeadline(null);
    };
    const interval = window.setInterval(tick, 500);
    return () => window.clearInterval(interval);
  }, [deadline]);
  function reset(next: typeof phase) {
    setDeadline(null);
    setPhase(next);
    setRemaining(durations[next]);
  }
  const toggle = deadline === null ? "start" : "pause";
  return (
    <aside className="fixed bottom-6 right-6 z-40 flex items-center gap-2 rounded-2xl border border-[var(--color-border-accent)] bg-[var(--color-bg-surface)] px-4 py-2 text-sm text-[var(--color-text-primary)] shadow-lg">
      {onSelect && presets.length > 1 && <Select className="w-24" ariaLabel={t("contentLibrary.duration")}
        disabled={deadline !== null} value={String(durations.focus)}
        options={presets.map(item => ({ value: String(item.focus), label: item.focus / 60 + " / " + item.rest / 60 }))}
        onChange={value => {
          const next = presets.find(item => item.focus === Number(value));
          if (next) onSelect(next);
        }} />}
      <span role="status">{t("contentLibrary." + (remaining ? phase : "done"))}</span>
      <time className="tabular-nums text-[var(--color-accent)]">{Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, "0")}</time>
      {remaining > 0 && <button className="p-1" aria-label={t("contentLibrary." + toggle)}
        onClick={() => setDeadline(deadline === null ? Date.now() + remaining * 1000 : null)}>
        {deadline === null ? <Play size={16} /> : <Pause size={16} />}
      </button>}
      <button className="p-1" aria-label={t("contentLibrary.reset")} onClick={() => reset(phase)}><RotateCcw size={16} /></button>
      <button className="p-1" aria-label={t("contentLibrary.next")} onClick={() => reset(phase === "focus" ? "rest" : "focus")}><SkipForward size={16} /></button>
      <button className="p-1" aria-label={t("contentLibrary.cancel")} onClick={close}><X size={16} /></button>
    </aside>
  );
}
