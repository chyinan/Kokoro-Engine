// pattern: Imperative Shell
import { useEffect, useId, useRef, useState } from "react";
import { clsx } from "clsx";
import { useTranslation } from "react-i18next";
import { getContextSettings, setContextSettings, type ContextSettings } from "@/lib/kokoro-bridge";
import { inputClasses, labelClasses } from "../../styles/settings-primitives";

export function LlmContextSettings() {
  const { t } = useTranslation();
  const id = useId();
  const [contextSettings, setDraft] = useState<ContextSettings | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const saved = useRef<ContextSettings | null>(null);
  const pending = useRef<ContextSettings | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const writeQueue = useRef(Promise.resolve());
  const active = useRef(false);

  function flush() {
    clearTimeout(timer.current);
    const next = pending.current;
    if (!next) return;
    pending.current = null;
    writeQueue.current = writeQueue.current.then(async () => {
      try {
        await setContextSettings(next);
        saved.current = next;
        if (active.current) setSaveError(false);
      } catch (error) {
        console.error("Failed to save context settings:", error);
        if (active.current) {
          setSaveError(true);
          setDraft(current => current === next ? saved.current : current);
        }
      }
    });
  }

  useEffect(() => {
    active.current = true;
    let current = true;
    getContextSettings().then(settings => {
      if (current) {
        saved.current = settings;
        setDraft(settings);
      }
    }).catch(error => {
      console.error("Failed to load context settings:", error);
      if (current) setLoadError(true);
    });
    return () => {
      current = false;
      active.current = false;
      flush();
    };
  }, []);

  function change(updates: Partial<ContextSettings>) {
    // Editing a length limit must not replace an older saved strategy while it
    // is loading, nor may reading this panel itself write preferences.
    const base = pending.current ?? contextSettings;
    if (!base) return;
    const next = { ...base, ...updates };
    pending.current = next;
    setDraft(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, 400);
  }

  return (
    <section className="settings-section space-y-3" aria-labelledby={id + "-heading"}>
      <div>
        <h3 id={id + "-heading"} className="settings-heading inline">{t("settings.api.context.title")}</h3>
        <span className="settings-mode">{t("settings.workflow.instant")}</span>
      </div>
      <div>
        <label htmlFor={id + "-length"} className={labelClasses}>{t("settings.api.context.max_chars_label")}</label>
        <input
          id={id + "-length"} type="number" min={100} max={20000}
          value={contextSettings?.max_message_chars ?? ""} disabled={!contextSettings}
          aria-describedby={id + "-hint"}
          onChange={event => change({ max_message_chars: Number(event.target.value) })}
          className={clsx(inputClasses, "font-mono [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none")}
        />
        <p id={id + "-hint"} className="settings-description mt-1">{t("settings.api.context.max_chars_hint")}</p>
      </div>
      {contextSettings?.strategy === "window" && (
        <div className="settings-actions border-t border-[var(--color-border)] pt-3">
          <p className="settings-description">{t("settings.api.context.legacy_window_note")}</p>
          <button type="button" className="rounded-md border border-[var(--color-border)] px-2"
            onClick={() => change({ strategy: "summary" })}>
            {t("settings.api.context.legacy_enable_summary")}
          </button>
        </div>
      )}
      {(loadError || saveError) && <p role="alert">{t(loadError ? "settings.api.context.load_failed" : "settings.api.context.save_failed")}</p>}
    </section>
  );
}
