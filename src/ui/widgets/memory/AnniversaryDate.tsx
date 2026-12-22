import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CalendarDays, ChevronLeft, ChevronRight, X } from "lucide-react";
import { getDaysInMonth } from "date-fns";
import { localDay } from "@/ui/mods/companion-tools";
import { inputClasses } from "../../styles/settings-primitives";

export function formatOccasionDay(day: string, language: string) {
  const hasYear = day.length === 10;
  const date = new Date((hasYear ? day : "2000-" + day) + "T12:00:00");
  if (!Number.isFinite(date.getTime())) return day;
  return date.toLocaleDateString(language, {
    year: hasYear ? "numeric" : undefined, month: "long", day: "numeric",
  });
}

export function AnniversaryDate({ value, onChange }: { value: string; onChange: (day: string) => void }) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage || i18n.language;
  const dialog = useRef<HTMLDialogElement>(null);
  const [month, setMonth] = useState(new Date());
  const year = month.getFullYear();
  const index = month.getMonth();
  const mondayFirst = /^(zh(?:-CN|-Hans)?|ru(?:-RU)?)$/i.test(language);
  const offset = (new Date(year, index, 1).getDay() + (mondayFirst ? 6 : 0)) % 7;
  const dayLabel = new Intl.DateTimeFormat(language, { weekday: "short" });
  const choose = (day: string) => {
    onChange(day);
    dialog.current?.close();
  };
  return <>
    <button type="button" className={inputClasses + " max-w-52 flex items-center justify-between gap-2"}
      aria-haspopup="dialog" aria-label={t("calendar.date")} onClick={() => {
        setMonth(value ? new Date(value + "T12:00:00") : new Date());
        dialog.current?.showModal();
      }}>
      <span className={value ? "" : "text-[var(--color-text-muted)]"}>
        {value ? formatOccasionDay(value, language) : t("calendar.pick")}
      </span>
      <CalendarDays size={16} aria-hidden="true" />
    </button>
    <dialog ref={dialog} onClose={e => { const input = e.currentTarget.querySelector("input"); if (input) input.value = String(year); }} lang={language} aria-label={t("calendar.pick")} className="content-confirm max-w-[340px]">
      <div className="flex items-center justify-between gap-2">
        <button type="button" aria-label={t("calendar.previous")} disabled={year === 1000 && index === 0}
          onClick={() => setMonth(new Date(year, index - 1, 1))}><ChevronLeft size={18}/></button>
        <strong aria-live="polite">{month.toLocaleDateString(language, {year:"numeric", month:"long"})}</strong>
        <button type="button" aria-label={t("calendar.next")} disabled={year === 9999 && index === 11}
          onClick={() => setMonth(new Date(year, index + 1, 1))}><ChevronRight size={18}/></button>
        <button type="button" aria-label={t("contentLibrary.cancel")} onClick={() => dialog.current?.close()}><X size={16}/></button>
      </div>
      <div className="mt-4 grid grid-cols-7 gap-1 text-center text-sm">
        {Array.from({ length: 7 }, (_, n) => <span key={n} className="text-xs text-[var(--color-text-muted)]">
          {dayLabel.format(new Date(2024, 0, (mondayFirst ? 1 : 7) + n))}
        </span>)}
        {Array.from({ length: getDaysInMonth(month) }, (_, n) => {
          const day = localDay(new Date(year, index, n + 1).getTime());
          return <button type="button" key={day} aria-pressed={day === value}
            aria-label={formatOccasionDay(day, language)} style={n ? undefined : { gridColumnStart: offset + 1 }}
            className="rounded-lg py-2 hover:bg-white/10 aria-pressed:bg-[var(--color-accent-subtle)] aria-pressed:text-[var(--settings-accent)]"
            onClick={() => choose(day)}>{n + 1}</button>;
        })}
      </div>
      <div className="mt-3 flex items-center justify-between gap-3">
        <input type="number" aria-label={t("calendar.year")} min={1000} max={9999} className={inputClasses + " max-w-28"}
          key={year} defaultValue={year} onBlur={event => { event.currentTarget.value = String(year); }} onChange={e => {
            const next = e.currentTarget.valueAsNumber;
            if (Number.isInteger(next) && next >= 1000 && next <= 9999) setMonth(new Date(next, index, 1));
          }} onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }} />
        <button className="content-action" type="button" onClick={() => choose(localDay(Date.now()))}>{t("calendar.today")}</button>
      </div>
    </dialog>
  </>;
}
