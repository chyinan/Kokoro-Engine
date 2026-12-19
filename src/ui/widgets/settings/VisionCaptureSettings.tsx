import { useEffect, useId, useRef, useState } from "react";
import { Gauge, MonitorSmartphone, Pencil, Timer } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Select } from "@/components/ui/select";
import { getKokoroErrorMessage, listVisionScreens, type VisionConfig, type VisionScreenInfo } from "@/lib/kokoro-bridge";
import { SettingsSlider } from "./SettingsSlider";

interface VisionCaptureSettingsProps {
    config: VisionConfig;
    update: (patch: Partial<VisionConfig>) => void;
}

export function VisionCaptureSettings({ config, update }: VisionCaptureSettingsProps) {
    const { t, i18n } = useTranslation();
    const intervalId = useId();
    const sensitivityId = useId();
    const intervalButtonRef = useRef<HTMLButtonElement>(null);
    const restoreIntervalFocus = useRef(false);
    const [screens, setScreens] = useState<VisionScreenInfo[]>([]);
    const [screensLoading, setScreensLoading] = useState(false);
    const [screensError, setScreensError] = useState<string | null>(null);
    const [editingInterval, setEditingInterval] = useState(false);
    const [intervalInput, setIntervalInput] = useState("");

    useEffect(() => {
        if (!editingInterval && restoreIntervalFocus.current) {
            restoreIntervalFocus.current = false;
            intervalButtonRef.current?.focus();
        }
    }, [editingInterval]);

    useEffect(() => {
        let cancelled = false;
        const loadScreens = async () => {
            setScreensLoading(true);
            setScreensError(null);
            try {
                const list = await listVisionScreens();
                if (cancelled) return;
                setScreens(Array.isArray(list) ? list : []);
            } catch (error) {
                if (cancelled) return;
                setScreens([]);
                setScreensError(getKokoroErrorMessage(error));
            } finally {
                if (!cancelled) setScreensLoading(false);
            }
        };

        loadScreens().catch((error) => {
            console.error("[VisionCaptureSettings] Failed to load screens:", error);
        });

        return () => {
            cancelled = true;
        };
    }, []);

    const selectedDisplayId = config.display_id ?? "__auto__";
    const screenOptions = [
        {
            value: "__auto__",
            label: t("settings.vision.display.auto"),
            description: t("settings.vision.display.auto_desc"),
        },
        ...screens.map((screen) => ({
            value: screen.display_id,
            label: screen.label,
            description: `${screen.x},${screen.y} · ${screen.width}×${screen.height}${screen.is_primary ? ` · ${t("settings.vision.display.primary")}` : ""}`,
        })),
        ...(config.display_id && !screens.some((screen) => screen.display_id === config.display_id)
            ? [{
                value: config.display_id,
                label: t("settings.vision.display.missing"),
                description: config.display_id,
            }]
            : []),
    ];
    const changeThresholdPercent = (config.change_threshold ?? 0) * 100;
    const locale = i18n?.resolvedLanguage ?? i18n?.language;
    const seconds = new Intl.NumberFormat(locale, { style: "unit", unit: "second", unitDisplay: "long" });
    const percent = new Intl.NumberFormat(locale, { style: "percent" });
    const intervalLabel = t("settings.vision.interval.label");
    const editIntervalLabel = t("settings.vision.interval.edit");
    const finishIntervalEdit = (commit: boolean) => {
        if (commit) {
            const parsed = parseInt(intervalInput, 10);
            if (Number.isFinite(parsed) && parsed >= 5) update({ capture_interval_secs: parsed });
        }
        setEditingInterval(false);
    };

    return (
        <>
            {/* Display selection */}
            <div className="space-y-2">
                <div className="flex items-center gap-2">
                    <MonitorSmartphone size={14} strokeWidth={1.5} className="text-[var(--color-text-muted)]" />
                    <label className="text-sm text-[var(--color-text-primary)]">
                        {t("settings.vision.display.label")}
                    </label>
                </div>
                <Select
                    value={selectedDisplayId}
                    onChange={(value) => update({ display_id: value === "__auto__" ? null : value })}
                    options={screenOptions}
                    disabled={screensLoading}
                    placeholder={screensLoading ? t("settings.vision.display.loading") : t("settings.vision.display.auto")}
                />
                <p className="text-xs text-[var(--color-text-muted)]">
                    {screensError
                        ? t("settings.vision.display.error", { error: screensError })
                        : t("settings.vision.display.desc")}
                </p>
            </div>

            <div className="divide-y divide-[var(--color-border)] rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-surface)]/40 px-3">
                {/* Interval */}
                <div className="py-3">
                    <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                            <Timer aria-hidden="true" size={14} strokeWidth={1.5} className="shrink-0 text-[var(--color-text-muted)]" />
                            <label htmlFor={intervalId} className="text-sm text-[var(--color-text-primary)]">{intervalLabel}</label>
                        </div>
                        {editingInterval ? (
                            <input
                                type="number"
                                min={5}
                                autoFocus
                                aria-label={editIntervalLabel}
                                value={intervalInput}
                                onChange={(e) => setIntervalInput(e.target.value)}
                                onBlur={() => finishIntervalEdit(true)}
                                onKeyDown={(e) => {
                                    if (e.key === "Enter" || e.key === "Escape") {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        restoreIntervalFocus.current = true;
                                        finishIntervalEdit(e.key === "Enter");
                                    }
                                }}
                                className="settings-slider-value number-input-no-spinner w-20 text-right"
                            />
                        ) : (
                            <button
                                ref={intervalButtonRef}
                                type="button"
                                className="settings-slider-value gap-1.5"
                                title={editIntervalLabel}
                                aria-label={editIntervalLabel + ": " + seconds.format(config.capture_interval_secs)}
                                onClick={() => {
                                    setIntervalInput(String(config.capture_interval_secs));
                                    setEditingInterval(true);
                                }}
                            >
                                {config.capture_interval_secs}s
                                <Pencil aria-hidden="true" size={11} strokeWidth={1.5} />
                            </button>
                        )}
                    </div>
                    <SettingsSlider
                        id={intervalId}
                        min={5}
                        max={60}
                        step={5}
                        value={config.capture_interval_secs}
                        onChange={(e) => update({ capture_interval_secs: e.target.valueAsNumber })}
                        descriptionId={intervalId + "-desc"}
                        formatValue={value => seconds.format(value)}
                    />
                    <p id={intervalId + "-desc"} className="text-xs text-[var(--color-text-muted)]">
                        {t("settings.vision.interval.desc")}
                        {config.capture_interval_secs > 60 && (
                            <span className="ml-1 text-[var(--color-accent)]">
                                ({t("settings.vision.interval.custom")})
                            </span>
                        )}
                    </p>
                </div>

                {/* Sensitivity */}
                <div className="py-3">
                    <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                            <Gauge aria-hidden="true" size={14} strokeWidth={1.5} className="shrink-0 text-[var(--color-text-muted)]" />
                            <label htmlFor={sensitivityId} className="text-sm text-[var(--color-text-primary)]">
                                {t("settings.vision.sensitivity.label")}
                            </label>
                        </div>
                        <span className="settings-slider-value">{changeThresholdPercent.toFixed(0)}%</span>
                    </div>
                    <SettingsSlider
                        id={sensitivityId}
                        min={1}
                        max={20}
                        step={1}
                        value={changeThresholdPercent}
                        onChange={(e) => update({ change_threshold: e.target.valueAsNumber / 100 })}
                        descriptionId={sensitivityId + "-desc"}
                        formatValue={value => percent.format(value / 100)}
                    />
                    <p id={sensitivityId + "-desc"} className="text-xs text-[var(--color-text-muted)]">
                        {t("settings.vision.sensitivity.desc", { percent: changeThresholdPercent.toFixed(0) })}
                    </p>
                </div>
            </div>

            {/* LLM context history */}
            <div className="space-y-2 rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-surface)]/60 px-3 py-3">
                <div className="flex items-start gap-3">
                    <MonitorSmartphone size={15} strokeWidth={1.5} className="mt-0.5 text-[var(--color-text-muted)]" />
                    <div className="min-w-0">
                        <div className="text-sm text-[var(--color-text-primary)]">
                            {t("settings.vision.contextHistory.label")}
                        </div>
                        <div className="mt-0.5 text-xs text-[var(--color-text-muted)] leading-relaxed">
                            {t("settings.vision.contextHistory.desc")}
                        </div>
                    </div>
                </div>
                <Select
                    value={config.vision_context_history_mode ?? "latest"}
                    onChange={value => update({ vision_context_history_mode: value })}
                    options={[
                        { value: "latest", label: t("settings.vision.contextHistory.latest") },
                        { value: "full", label: t("settings.vision.contextHistory.full") },
                    ]}
                    className="w-full"
                />
            </div>
        </>
    );
}
