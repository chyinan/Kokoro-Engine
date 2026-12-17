// pattern: Imperative Shell
import { useEffect, useRef, useState } from "react";
import { clsx } from "clsx";
import { useTranslation } from "react-i18next";
import { getContextSettings, setContextSettings, type ContextSettings } from "@/lib/kokoro-bridge";
import { inputClasses } from "../../styles/settings-primitives";

export function LlmContextSettings() {
  const { t } = useTranslation();
  const [contextSettings, setDraft] = useState<ContextSettings>({ strategy: "window", max_message_chars: 2000 });
  const pending = useRef<ContextSettings | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const edited = useRef(false);

  function flush() {
    clearTimeout(timer.current);
    if (!pending.current) return;
    setContextSettings(pending.current).catch(error => console.error("Failed to save context settings:", error));
    pending.current = null;
  }

  useEffect(() => {
    let active = true;
    getContextSettings()
      .then(settings => { if (active && !edited.current) setDraft(settings); })
      .catch(error => console.error("Failed to load context settings:", error));
    return () => {
      active = false;
      flush();
    };
  }, []);

  function handleContextSettingsChange(updates: Partial<ContextSettings>) {
    edited.current = true;
    pending.current = { ...contextSettings, ...updates };
    setDraft(pending.current);
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, 400);
  }

  return (
    <div className="pt-4 border-t border-[var(--color-border)]">
      <div className="mb-3">
        <label className="text-xs font-medium text-[var(--color-text-main)] block mb-1">
          {t("settings.api.context.title")}
        </label>
        <p className="text-[10px] text-[var(--color-text-muted)]">
          {t("settings.api.context.desc")}
        </p>
      </div>
      <div className="flex gap-2 mb-3">
        {(["window", "summary"] as const).map(strategy => (
          <button
            key={strategy}
            onClick={() => handleContextSettingsChange({ strategy })}
            className={clsx(
              "flex-1 px-3 py-2 text-xs rounded-lg border transition-all",
              contextSettings.strategy === strategy
                ? "border-[var(--color-accent)] bg-[var(--color-accent)]/10 text-[var(--color-accent)]"
                : "border-[var(--color-border)] text-[var(--color-text-muted)] hover:border-[var(--color-text-muted)]"
            )}
          >
            <div className="font-medium">
              {t(`settings.api.context.strategy_${strategy}`)}
            </div>
            <div className="text-[9px] opacity-70 mt-0.5">
              {t(`settings.api.context.strategy_${strategy}_desc`)}
            </div>
          </button>
        ))}
      </div>
      <div>
        <label className="text-[10px] uppercase tracking-wider text-[var(--color-text-muted)] font-semibold mb-1 block">
          {t("settings.api.context.max_chars_label")}
        </label>
        <input
          type="number"
          min={100}
          max={20000}
          value={contextSettings.max_message_chars}
          onChange={(e) => handleContextSettingsChange({ max_message_chars: Number(e.target.value) })}
          className={clsx(inputClasses, "font-mono [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none")}
        />
        <p className="text-[9px] text-[var(--color-text-muted)] mt-1">
          {t("settings.api.context.max_chars_hint")}
        </p>
      </div>
    </div>
  );
}
