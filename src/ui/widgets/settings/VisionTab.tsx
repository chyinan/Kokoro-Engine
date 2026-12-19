import { SettingsSwitchRow } from "@/ui/widgets/settings/SettingsSwitch";
import { useEffect, useId, useState } from "react";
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
    id: string;
    checked: boolean;
    onChange: (checked: boolean) => void;
}

function VisionToggle({ icon: Icon, label, description, id, checked, onChange }: VisionToggleProps) {
    return <SettingsSwitchRow id={id} label={label} description={description}
        icon={<Icon size={16} strokeWidth={1.5} />}
        checked={checked} onClick={() => onChange(!checked)} />;
}

function VisionToggleCard(props: VisionToggleProps) {
    return <div className="settings-section"><VisionToggle {...props} /></div>;
}

export default function VisionTab({
    isActive = true,
    initialConfig = null,
    committedConfig = null,
    onConfigChange,
}: VisionTabProps = {}) {
    const { t } = useTranslation();
    const behaviorHeadingId = useId();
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
        <div className="settings-stack">
            <VisionToggleCard
                icon={Eye}
                label={t("settings.vision.enable.label")}
                description={t("settings.vision.enable.desc")}
                id="vlm-enable-toggle"
                checked={config.vlm_enabled}
                onChange={vlm_enabled => update({ vlm_enabled })}
            />

            {/* VLM Provider Config — always shown so user can configure before enabling */}
            <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                className="settings-stack"
            >
                <VisionProviderSettings config={config} update={update} />
                <VisionCaptureSettings config={config} update={update} />

                {/* Background observation behavior */}
                <section className="settings-section vision-behavior-section" aria-labelledby={behaviorHeadingId}>
                    <h3 id={behaviorHeadingId}>{t("settings.vision.behavior.title")}</h3>
                    {t("settings.vision.behavior.desc") && (
                        <p className="settings-description">{t("settings.vision.behavior.desc")}</p>
                    )}

                    <div className="vision-behavior-options">
                        <VisionToggle
                            icon={MonitorSmartphone}
                            label={t("settings.vision.auto.label")}
                            description={t("settings.vision.auto.desc")}
                            id="auto-vision-enable-toggle"
                            checked={config.auto_vision_enabled}
                            onChange={auto_vision_enabled => update({ auto_vision_enabled })}
                        />
                        <VisionToggle
                            icon={Eye}
                            label={t("settings.vision.proactive.label")}
                            description={t("settings.vision.proactive.desc")}
                            id="proactive-vision-enable-toggle"
                            checked={config.proactive_vision_enabled}
                            onChange={proactive_vision_enabled => update({ proactive_vision_enabled })}
                        />
                    </div>
                </section>

                {/* Test Capture Button */}
                <section className="settings-section space-y-2">
                    <h3>{t("settings.workflow.capturePreview")}</h3>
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
                        <div role="status" className="rounded-lg bg-[var(--color-bg-surface)] border border-[var(--color-border)] p-3">
                            <p className="text-xs text-[var(--color-text-muted)] leading-relaxed">
                                👁️ {captureResult}
                            </p>
                        </div>
                    )}
                </section>

                {/* Privacy note */}
                <div className="rounded-lg bg-[var(--color-bg-surface)] border border-[var(--color-border)] p-3">
                    <p className="text-xs text-[var(--color-text-muted)] leading-relaxed">
                        {t("settings.vision.privacy_note")}
                    </p>
                </div>
            </motion.div>

            {/* Camera section */}
            <div className="settings-stack">
                <VisionToggleCard
                    icon={Video}
                    label={t("settings.vision.camera.enable.label")}
                    description={t("settings.vision.camera.enable.desc")}
                    id="camera-enable-toggle"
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
