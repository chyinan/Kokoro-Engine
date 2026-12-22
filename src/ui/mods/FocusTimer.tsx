import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Select } from "@/components/ui/select";
import { Pause, Play, RotateCcw, SkipForward, X } from "lucide-react";
import { createEventSubscriptions } from "@/lib/event-subscriptions";
import { disableMod, onModLayoutOverride } from "@/lib/kokoro-bridge";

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
    subscriptions.listen(onModLayoutOverride, value => {
      if (value === null) setLayout(null);
      else if (readFocusTimer(value)) setLayout(value);
    });
    return subscriptions.dispose;
  }, []);
  const durations = readFocusTimer(layout);
  if (!durations) return null;
  const { focusTimer: timer, timerModId } = layout as { focusTimer: { presets?: unknown }; timerModId?: string };
  const presets = Array.isArray(timer.presets)
    ? timer.presets.slice(0, 12).map(focusTimer => readFocusTimer({ focusTimer })).filter(item => item !== null)
    : [];
  return <TimerPresets key={JSON.stringify([durations, presets])} initial={durations} presets={presets} close={() => timerModId ? void disableMod(timerModId).catch(console.error) : setLayout(null)} />;
}

type Durations = { focus: number; rest: number };

function TimerPresets({ initial, presets, close }: { initial: Durations; presets: Durations[]; close: () => void }) {
  const [selected, setSelected] = useState(initial);
  return <Countdown key={selected.focus} durations={selected} close={close} presets={presets} onSelect={setSelected} />;
}

export function Countdown({ durations, close, presets = [], onSelect }: {
  durations: Durations; close: () => void; presets?: Durations[]; onSelect?: (value: Durations) => void;
}) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<"focus" | "rest">("focus");
  const [remaining, setRemaining] = useState(durations.focus);
  const [deadline, setDeadline] = useState<number | null>(null);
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
