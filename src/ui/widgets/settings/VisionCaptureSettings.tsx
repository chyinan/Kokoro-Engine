import { useEffect, useState } from "react";
import { Gauge, MonitorSmartphone, Timer } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Select } from "@/components/ui/select";
import { getKokoroErrorMessage, listVisionScreens, type VisionConfig, type VisionScreenInfo } from "@/lib/kokoro-bridge";

interface VisionCaptureSettingsProps {
    config: VisionConfig;
    update: (patch: Partial<VisionConfig>) => void;
}

export function VisionCaptureSettings({ config, update }: VisionCaptureSettingsProps) {
    const { t } = useTranslation();
    const [screens, setScreens] = useState<VisionScreenInfo[]>([]);
    const [screensLoading, setScreensLoading] = useState(false);
    const [screensError, setScreensError] = useState<string | null>(null);
    const [editingInterval, setEditingInterval] = useState(false);
    const [intervalInput, setIntervalInput] = useState("");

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

            {/* Interval */}
            <div className="space-y-2">
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                        <Timer size={14} strokeWidth={1.5} className="text-[var(--color-text-muted)]" />
                        <label className="text-sm text-[var(--color-text-primary)]">
                            {t("settings.vision.interval.label")}
                        </label>
                    </div>
                    {editingInterval ? (
                        <input
                            type="number"
                            min={5}
                            autoFocus
                            value={intervalInput}
                            onChange={(e) => setIntervalInput(e.target.value)}
                            onBlur={() => {
                                const v = parseInt(intervalInput, 10);
                                if (!isNaN(v) && v >= 5) update({ capture_interval_secs: v });
                                setEditingInterval(false);
                            }}
                            onKeyDown={(e) => {
                                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                                if (e.key === "Escape") setEditingInterval(false);
                            }}
                            className="w-20 px-2 py-0.5 rounded text-sm text-right font-mono bg-[var(--color-bg-surface)] border border-[var(--color-accent)] text-[var(--color-accent)] focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        />
                    ) : (
                        <span
                            className="text-sm text-[var(--color-accent)] font-mono cursor-pointer select-none"
                            title={t("settings.vision.interval.dblclick_hint")}
                            onDoubleClick={() => {
                                setIntervalInput(String(config.capture_interval_secs));
                                setEditingInterval(true);
                            }}
                        >
                            {config.capture_interval_secs}s
                        </span>
                    )}
                </div>
                <input
                    type="range"
                    min={5}
                    max={60}
                    step={5}
                    value={Math.min(config.capture_interval_secs, 60)}
                    onChange={(e) => update({ capture_interval_secs: Number(e.target.value) })}
                    className="w-full accent-[var(--color-accent)]"
                />
                <p className="text-xs text-[var(--color-text-muted)]">
                    {t("settings.vision.interval.desc")}
                    {config.capture_interval_secs > 60 && (
                        <span className="ml-1 text-[var(--color-accent)]">
                            ({t("settings.vision.interval.custom")})
                        </span>
                    )}
                </p>
            </div>

            {/* Sensitivity */}
            <div className="space-y-2">
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                        <Gauge size={14} strokeWidth={1.5} className="text-[var(--color-text-muted)]" />
                        <label className="text-sm text-[var(--color-text-primary)]">
                            {t("settings.vision.sensitivity.label")}
                        </label>
                    </div>
                    <span className="text-sm text-[var(--color-accent)] font-mono">{changeThresholdPercent.toFixed(0)}%</span>
                </div>
                <input
                    type="range"
                    min={1}
                    max={20}
                    step={1}
                    value={changeThresholdPercent}
                    onChange={(e) => update({ change_threshold: Number(e.target.value) / 100 })}
                    className="w-full accent-[var(--color-accent)]"
                />
                <p className="text-xs text-[var(--color-text-muted)]">
                    {t("settings.vision.sensitivity.desc", { percent: changeThresholdPercent.toFixed(0) })}
                </p>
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
