import { useEffect, useState } from "react";
import { motion } from "framer-motion";
import { clsx } from "clsx";
import { Camera, Eye, Loader2, MonitorSmartphone, Video, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { captureScreenNow, getKokoroErrorMessage, getVisionConfig, type VisionConfig } from "@/lib/kokoro-bridge";
import { isVisionConfigDirty } from "../settings-dirty-check";
import { VisionCameraPreview } from "./VisionCameraPreview";
import { VisionCaptureSettings } from "./VisionCaptureSettings";
import { VisionProviderSettings } from "./VisionProviderSettings";

export interface VisionTabProps {
    isActive?: boolean;
    initialConfig?: VisionConfig | null;
    committedConfig?: VisionConfig | null;
    onConfigChange?: (cfg: VisionConfig) => void;
}

interface VisionToggleProps {
    icon: LucideIcon;
    label: string;
    description: string;
    ariaLabel: string;
    checked: boolean;
    onChange: (checked: boolean) => void;
    heading?: boolean;
}

function VisionToggle({ icon: Icon, label, description, ariaLabel, checked, onChange, heading }: VisionToggleProps) {
    return (
        <div className={clsx("flex items-center justify-between", !heading && "gap-4 px-3 py-3")}>
            <div className={clsx("flex gap-3", heading ? "items-center" : "items-start")}>
                <Icon
                    size={heading ? 16 : 15}
                    strokeWidth={1.5}
                    className={heading ? "text-[var(--color-accent)]" : "mt-0.5 text-[var(--color-text-muted)]"}
                />
                <div>
                    <div className={clsx("text-sm text-[var(--color-text-primary)]", heading && "font-heading font-semibold")}>
                        {label}
                    </div>
                    <div className={clsx("text-xs text-[var(--color-text-muted)]", !heading && "leading-relaxed")}>
                        {description}
                    </div>
                </div>
            </div>
            <motion.button
                whileTap={{ scale: 0.95 }}
                aria-label={ariaLabel}
                aria-pressed={checked}
                onClick={() => onChange(!checked)}
                className={clsx(
                    "w-12 h-6 rounded-full relative transition-colors duration-200",
                    !heading && "shrink-0",
                    checked ? "bg-[var(--color-accent)]" : "bg-[var(--color-bg-surface)] border border-[var(--color-border)]"
                )}
            >
                <motion.div
                    animate={{ x: checked ? 24 : 2 }}
                    transition={{ type: "spring", stiffness: 500, damping: 30 }}
                    className={clsx(
                        "w-5 h-5 rounded-full absolute top-0.5",
                        checked ? "bg-black" : "bg-[var(--color-text-muted)]"
                    )}
                />
            </motion.button>
        </div>
    );
}

export default function VisionTab({
    isActive = true,
    initialConfig = null,
    committedConfig = null,
    onConfigChange,
}: VisionTabProps = {}) {
    const { t } = useTranslation();
    const [config, setConfig] = useState<VisionConfig | null>(initialConfig ?? committedConfig);
    const [baseline, setBaseline] = useState<VisionConfig | null>(committedConfig ?? initialConfig);
    const [capturing, setCapturing] = useState(false);
    const [captureResult, setCaptureResult] = useState<string | null>(null);

    useEffect(() => {
        if (initialConfig) setConfig(initialConfig);
    }, [initialConfig]);

    useEffect(() => {
        const saved = committedConfig ?? initialConfig;
        if (!saved) return;
        setBaseline(saved);
        setConfig(previous => previous ?? saved);
    }, [committedConfig, initialConfig]);

    useEffect(() => {
        // A draft or saved snapshot supersedes the fallback IPC read.
        if (initialConfig || committedConfig || config) return;
        let cancelled = false;
        getVisionConfig().then(saved => {
            if (cancelled) return;
            setConfig(saved);
            setBaseline(saved);
        }).catch(error => {
            if (!cancelled) console.error("[VisionTab] Failed to load config:", error);
        });
        return () => { cancelled = true; };
    }, [initialConfig, committedConfig, config]);

    useEffect(() => {
        const handleSaved = () => {
            try {
                const raw = localStorage.getItem("kokoro_vision_config");
                if (!raw) return;
                const saved = JSON.parse(raw) as VisionConfig;
                setBaseline(saved);
                setConfig(saved);
            } catch { /* Keep the current draft if the saved snapshot is unreadable. */ }
        };
        window.addEventListener("kokoro-vision-settings-changed", handleSaved);
        return () => window.removeEventListener("kokoro-vision-settings-changed", handleSaved);
    }, []);

    if (!config) {
        return (
            <div className="flex items-center justify-center py-12 text-[var(--color-text-muted)]">
                <Loader2 size={20} className="animate-spin mr-2" /> {t("settings.vision.loading")}
            </div>
        );
    }

    const dirty = isVisionConfigDirty(baseline, config);
    const update = (patch: Partial<VisionConfig>) => {
        const next = { ...config, ...patch };
        setConfig(next);
        onConfigChange?.(next);
    };

    const handleTestCapture = async () => {
        setCapturing(true);
        setCaptureResult(null);
        try {
            const desc = await captureScreenNow();
            setCaptureResult(desc);
        } catch (e) {
            setCaptureResult(`Error: ${getKokoroErrorMessage(e)}`);
        } finally {
            setCapturing(false);
        }
    };

    return (
        <div className="space-y-5">
            <VisionToggle
                heading
                icon={Eye}
                label={t("settings.vision.enable.label")}
                description={t("settings.vision.enable.desc")}
                ariaLabel="vlm-enable-toggle"
                checked={config.vlm_enabled}
                onChange={vlm_enabled => update({ vlm_enabled })}
            />

            {/* VLM Provider Config — always shown so user can configure before enabling */}
            <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                className="space-y-4 pl-7"
            >
                <VisionProviderSettings config={config} update={update} />
                <VisionCaptureSettings config={config} update={update} />

                {/* Background observation behavior */}
                <div className="overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-surface)]/60">
                    <div className="border-b border-[var(--color-border)]/70 px-3 py-2">
                        <div className="text-xs font-heading font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
                            {t("settings.vision.behavior.title")}
                        </div>
                        {t("settings.vision.behavior.desc") && (
                            <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--color-text-muted)]">
                                {t("settings.vision.behavior.desc")}
                            </div>
                        )}
                    </div>

                    <div className="divide-y divide-[var(--color-border)]/70">
                        <VisionToggle
                            icon={MonitorSmartphone}
                            label={t("settings.vision.auto.label")}
                            description={t("settings.vision.auto.desc")}
                            ariaLabel="auto-vision-enable-toggle"
                            checked={config.auto_vision_enabled}
                            onChange={auto_vision_enabled => update({ auto_vision_enabled })}
                        />
                        <VisionToggle
                            icon={Eye}
                            label={t("settings.vision.proactive.label")}
                            description={t("settings.vision.proactive.desc")}
                            ariaLabel="proactive-vision-enable-toggle"
                            checked={config.proactive_vision_enabled}
                            onChange={proactive_vision_enabled => update({ proactive_vision_enabled })}
                        />
                    </div>
                </div>

                {/* Test Capture Button */}
                <div className="space-y-2">
                    <motion.button
                        whileTap={{ scale: 0.97 }}
                        onClick={handleTestCapture}
                        disabled={capturing || dirty}
                        className={clsx(
                            "w-full flex items-center justify-center gap-2 py-2 rounded-lg text-sm font-heading font-semibold tracking-wider",
                            "border border-[var(--color-border)] text-[var(--color-text-secondary)]",
                            "hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] transition-colors",
                            (capturing || dirty) && "opacity-50 cursor-not-allowed"
                        )}
                    >
                        {capturing ? (
                            <Loader2 size={14} className="animate-spin" />
                        ) : (
                            <Camera size={14} strokeWidth={1.5} />
                        )}
                        <span className="relative top-[2px]">
                            {capturing ? t("settings.vision.test.capturing") : t("settings.vision.test.button")}
                        </span>
                    </motion.button>
                    {dirty && (
                        <p className="text-xs text-[var(--color-warning)] text-center">
                            {t("settings.vision.test.save_first")}
                        </p>
                    )}
                    {captureResult && (
                        <div className="rounded-lg bg-[var(--color-bg-surface)] border border-[var(--color-border)] p-3">
                            <p className="text-xs text-[var(--color-text-muted)] leading-relaxed">
                                👁️ {captureResult}
                            </p>
                        </div>
                    )}
                </div>

                {/* Privacy note */}
                <div className="rounded-lg bg-[var(--color-bg-surface)] border border-[var(--color-border)] p-3">
                    <p className="text-xs text-[var(--color-text-muted)] leading-relaxed">
                        {t("settings.vision.privacy_note")}
                    </p>
                </div>
            </motion.div>

            {/* Camera section */}
            <div className="pt-2 border-t border-[var(--color-border)] space-y-4">
                <VisionToggle
                    heading
                    icon={Video}
                    label={t("settings.vision.camera.enable.label")}
                    description={t("settings.vision.camera.enable.desc")}
                    ariaLabel="camera-enable-toggle"
                    checked={config.camera_enabled}
                    onChange={camera_enabled => update({ camera_enabled })}
                />
                <VisionCameraPreview
                    isActive={isActive}
                    enabled={config.camera_enabled}
                    preferredDeviceId={config.camera_device_id ?? null}
                    onDeviceChange={camera_device_id => update({ camera_device_id })}
                />
            </div>
        </div>
    );
}
