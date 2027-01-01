import { SettingsSwitch, SettingsSwitchRow } from "@/ui/widgets/settings/SettingsSwitch";
import { motion } from "framer-motion";
import { clsx } from "clsx";
import { useTranslation } from "react-i18next";
import { useEffect, useId, useState } from "react";
import { Mic, Languages, Send, HandMetal, Server, Wand2, Radio, Download, FolderOpen, ChevronDown, Settings2 } from "lucide-react";
import type { SttConfig, SttProviderConfig, SenseVoiceLocalModelStatus, SenseVoiceLocalDownloadProgress } from "../../../lib/kokoro-bridge";
import { getKokoroErrorMessage, getSenseVoiceLocalStatus, downloadSenseVoiceLocalModel, onSenseVoiceLocalProgress } from "../../../lib/kokoro-bridge";
import { Select } from "@/components/ui/select";
import "./stt-settings.css";

interface SttTabProps {
    sttConfig: SttConfig;
    onSttConfigChange: (config: SttConfig) => void;
    voiceInterrupt: boolean;
    onVoiceInterruptChange: (enabled: boolean) => void;
}

const LANG_OPTIONS = [
    { value: "", label: "settings.stt.language.auto" },
    { value: "zh", label: "中文 (Chinese)" },
    { value: "en", label: "English" },
    { value: "ja", label: "日本語 (Japanese)" },
    { value: "ko", label: "한국어 (Korean)" },
    { value: "es", label: "Español (Spanish)" },
    { value: "fr", label: "Français (French)" },
    { value: "de", label: "Deutsch (German)" },
    { value: "ru", label: "Русский (Russian)" },
];

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// The recommended model has one install location. Rust keeps the task alive
// when settings close or the user switches providers in this webview.
let pendingInstall: Promise<SenseVoiceLocalModelStatus> | null = null;

function SenseVoiceLocalPanel({ config, onUpdate }: {
    config: SttProviderConfig;
    onUpdate: (update: Partial<SttProviderConfig>) => void;
}) {
    const { t } = useTranslation();
    const pathId = useId();
    const [modelStatus, setModelStatus] = useState<SenseVoiceLocalModelStatus | null>(null);
    const [progress, setProgress] = useState<SenseVoiceLocalDownloadProgress | null>(null);
    const [installation, setInstallation] = useState(() => pendingInstall);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        let active = true;
        const subscription = onSenseVoiceLocalProgress(p => {
            if (active) setProgress(p);
        }).catch(console.error);
        return () => {
            active = false;
            void subscription.then(stop => stop?.()).catch(console.error);
        };
    }, []);

    useEffect(() => {
        if (!installation && (modelStatus || error !== null)) return;
        let active = true;
        const request = installation ?? getSenseVoiceLocalStatus();
        request.then(status => {
            if (!active) return;
            setModelStatus(status);
            setInstallation(null);
        }, reason => {
            if (!active) return;
            setError(getKokoroErrorMessage(reason));
            setInstallation(null);
        });
        return () => { active = false; };
    }, [installation, modelStatus, error]);

    const startDownload = () => {
        if (!pendingInstall) {
            pendingInstall = downloadSenseVoiceLocalModel();
            const clear = () => { pendingInstall = null; };
            void pendingInstall.then(clear, clear);
        }
        setProgress(null);
        setError(null);
        setInstallation(pendingInstall);
    };

    const progressPercent = progress && progress.total_bytes
        ? Math.round((progress.downloaded_bytes / progress.total_bytes) * 100)
        : null;

    const inputClass = "w-full px-3 py-1.5 rounded-md text-sm bg-[var(--color-bg-elevated)] border border-[var(--color-border)] focus:border-[var(--color-accent)] outline-none text-[var(--color-text-primary)]";

    return (
        <div className="space-y-4">
            {/* Model Install Card */}
            <div className="rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-surface)] overflow-hidden">
                <div className="flex items-center justify-between px-4 py-3">
                    <div className="flex items-center gap-2">
                        <Server size={14} strokeWidth={1.5} className="text-[var(--color-accent)]" />
                        <span className="text-sm font-semibold text-[var(--color-text-primary)]">
                            {t("settings.stt.sensevoice_local.install_title")}
                        </span>
                    </div>
                    {modelStatus && (
                        modelStatus.installed ? (
                            <span role="status" className="text-xs text-emerald-400">
                                {t("settings.stt.sensevoice_local.installed")}
                            </span>
                        ) : (
                            <span role="status" className="text-xs text-[var(--color-text-muted)]">
                                {t("settings.stt.sensevoice_local.not_installed")}
                            </span>
                        )
                    )}
                </div>

                {!modelStatus?.installed && (
                    <div className="border-t border-[var(--color-border)]/60 px-4 py-3 space-y-3">
                        {/* Progress bar or download button */}
                        {installation ? (
                            <div className="space-y-2">
                                <div className="w-full h-1.5 bg-[var(--color-border)] rounded-full overflow-hidden">
                                    <motion.div
                                        className="h-full bg-[var(--color-accent)] rounded-full"
                                        animate={{ width: progressPercent != null ? `${progressPercent}%` : "40%" }}
                                        transition={{ ease: "linear", duration: 0.3 }}
                                        style={{ width: progressPercent != null ? `${progressPercent}%` : undefined }}
                                    />
                                </div>
                                <p className="text-xs text-[var(--color-text-muted)]">
                                    {progress?.stage === "extracting"
                                        ? t("settings.stt.sensevoice_local.extracting")
                                        : progress?.stage === "complete"
                                            ? t("settings.stt.sensevoice_local.complete")
                                            : t("settings.stt.sensevoice_local.downloading", {
                                                downloaded: formatBytes(progress?.downloaded_bytes ?? 0),
                                                total: progress?.total_bytes ? formatBytes(progress.total_bytes) : "…",
                                            })
                                    }
                                </p>
                            </div>
                        ) : (
                            <button
                                onClick={startDownload}
                                className="flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors text-black bg-[var(--color-accent)] hover:opacity-90 active:scale-95"
                            >
                                <Download size={12} />
                                {t("settings.stt.sensevoice_local.download")}
                            </button>
                        )}

                        {error && <p role="alert" className="text-xs text-red-400 break-words">{error}</p>}

                    </div>
                )}
            </div>

            <details className="settings-fold stt-advanced" data-stt-advanced>
                <summary>
                    <Settings2 size={14} aria-hidden="true" />
                    {t("settings.stt.sensevoice_local.advanced")}
                    <ChevronDown size={14} aria-hidden="true" />
                </summary>
                <div className="stt-advanced-body">
                    <p className="settings-description">{t("settings.stt.sensevoice_local.advanced_hint")}</p>
                    <div className="stt-advanced-controls">
                        <div className="settings-line settings-row stt-thread-row">
                            <div>
                                <label htmlFor={pathId + "-threads"} className="settings-caption block">
                                    {t("settings.stt.sensevoice_local.cpu_threads")}
                                </label>
                                <p id={pathId + "-threads-help"} className="settings-description">
                                    {t("settings.stt.sensevoice_local.cpu_threads_hint")}
                                </p>
                            </div>
                            <input
                                id={pathId + "-threads"} type="number" min={1} max={32}
                                value={config.num_threads ?? 2}
                                onChange={event => onUpdate({ num_threads: parseInt(event.target.value) || 2 })}
                                aria-describedby={pathId + "-threads-help"}
                                className={clsx(
                                    inputClass,
                                    "stt-thread-input appearance-none [appearance:textfield] [-moz-appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                                )}
                            />
                        </div>
                        <SettingsSwitchRow
                            label={t("settings.stt.sensevoice_local.format_text")}
                            description={t("settings.stt.sensevoice_local.format_text_hint")}
                            checked={config.use_itn ?? true}
                            onClick={() => onUpdate({ use_itn: !(config.use_itn ?? true) })}
                        />
                    </div>
                    <details className="settings-fold stt-custom-paths" data-stt-custom-paths>
                        <summary>
                            <FolderOpen size={14} aria-hidden="true" />
                            {t("settings.stt.sensevoice_local.custom_paths")}
                            <ChevronDown size={14} aria-hidden="true" />
                        </summary>
                        <div className="grid min-w-0 gap-3">
                            <p id={pathId + "-help"} className="settings-description">
                                {t("settings.stt.sensevoice_local.custom_paths_hint")}
                            </p>
                            {modelStatus?.installed && (
                                <div>
                                    <span className="settings-caption block">{t("settings.stt.sensevoice_local.install_dir")}</span>
                                    <code className="settings-description block break-all">{modelStatus.install_dir}</code>
                                </div>
                            )}
                            <div>
                                <label htmlFor={pathId + "-model"} className="settings-caption block">{t("settings.stt.fields.model_path")}</label>
                                <input
                                    id={pathId + "-model"} type="text"
                                    value={config.model_path || ""}
                                    onChange={event => onUpdate({ model_path: event.target.value || undefined })}
                                    placeholder={modelStatus?.model_path ?? ""}
                                    aria-describedby={pathId + "-help"}
                                    className={inputClass}
                                />
                            </div>
                            <div>
                                <label htmlFor={pathId + "-tokens"} className="settings-caption block">{t("settings.stt.fields.tokens_path")}</label>
                                <input
                                    id={pathId + "-tokens"} type="text"
                                    value={config.tokens_path || ""}
                                    onChange={event => onUpdate({ tokens_path: event.target.value || undefined })}
                                    placeholder={modelStatus?.tokens_path ?? ""}
                                    aria-describedby={pathId + "-help"}
                                    className={inputClass}
                                />
                            </div>
                        </div>
                    </details>
                </div>
            </details>
        </div>
    );
}

export default function SttTab({
    sttConfig,
    onSttConfigChange,
    voiceInterrupt,
    onVoiceInterruptChange,
}: SttTabProps) {
    const { t } = useTranslation();
    const wakeFieldId = useId();
    if (!sttConfig || !sttConfig.providers) {
        return <div className="p-4 text-sm text-red-400">{t("settings.stt.error_invalid_config")}</div>;
    }

    // Malformed imports may reuse ids. A duplicate cannot identify an endpoint,
    // including when one of its entries is disabled. Never silently repair it.
    const idCounts = new Map<string, number>();
    for (const p of sttConfig.providers) idCounts.set(p.id, (idCounts.get(p.id) ?? 0) + 1);
    const selectable = sttConfig.providers.filter(p => p.id.trim() && idCounts.get(p.id) === 1);
    const activeProvider = selectable.find(p => p.id === sttConfig.active_provider);

    const updateConfig = (update: Partial<SttConfig>) => {
        onSttConfigChange({ ...sttConfig, ...update });
    };

    const updateProvider = (providerId: string, update: Partial<SttProviderConfig>) => {
        const newProviders = sttConfig.providers.map(p => {
            if (p.id === providerId) {
                return { ...p, ...update };
            }
            return p;
        });
        updateConfig({ providers: newProviders });
    };

    const isEnabled = activeProvider?.enabled ?? false;

    const isOpenAiFile = activeProvider?.provider_type === "openai_whisper" || activeProvider?.provider_type === "openai_transcribe";
    const defaultOpenAiModel = activeProvider?.provider_type === "openai_transcribe" ? "gpt-transcribe" : "whisper-1";
    const toggleEnabled = () => {
        if (!activeProvider) return;
        updateProvider(activeProvider.id, { enabled: !isEnabled });
    };

    const getProviderLabel = (type: string) => {
        const key = `settings.stt.providers.${type}`;
        const label = t(key);
        return label !== key ? label : type;
    };

    const infoText = (() => {
        if (!activeProvider) return "";
        switch (activeProvider.provider_type) {
            case "openai_transcribe":
                return t("settings.stt.info.openai_transcribe");
            case "openai_whisper":
                return t("settings.stt.info.openai");
            case "whisper_cpp":
                return t("settings.stt.info.whisper_cpp", { url: activeProvider.base_url || "default URL" });
            case "sensevoice_local":
                return null;
            default:
                return t("settings.stt.info.generic");
        }
    })();

    return (
        <div className="settings-stack">
            {/* Enable STT toggle (mapped to active provider's enable state) */}
            <div className="settings-section settings-line">
                <div className="flex items-center gap-3">
                    <Mic size={16} strokeWidth={1.5} className="text-[var(--color-accent)]" />
                    <div>
                        <div className="text-sm font-heading font-semibold text-[var(--color-text-primary)]">
                            {t("settings.stt.voice_input.title")}
                        </div>
                        <div className="text-xs text-[var(--color-text-muted)]">
                            {t("settings.stt.voice_input.desc")}
                        </div>
                    </div>
                </div>
                <SettingsSwitch checked={isEnabled} disabled={!activeProvider} label={t("settings.stt.voice_input.title")} onClick={toggleEnabled} />
            </div>

            {/* Changing unrelated settings must never select another audio destination. */}
            <div className="settings-section space-y-3">
                <div className="flex items-center gap-2 mb-2">
                    <Server size={14} strokeWidth={1.5} className="text-[var(--color-text-secondary)]" />
                    <label className="text-sm font-semibold text-[var(--color-text-primary)]">
                        {t("settings.stt.provider.label")}
                    </label>
                </div>

                <Select
                    ariaLabel={t("settings.stt.provider.label")}
                    placeholder={t("settings.stt.provider.label")}
                    disabled={!selectable.length}
                    value={activeProvider?.id ?? ""}
                    onChange={(newId) => updateConfig({ active_provider: newId })}
                    options={selectable.map(p => ({
                        value: p.id,
                        label: selectable.some(other => other.id !== p.id && other.provider_type === p.provider_type)
                            ? `${getProviderLabel(p.provider_type)} (${p.id})`
                            : getProviderLabel(p.provider_type),
                    }))}
                />
            </div>

            {isEnabled && (
                <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    className="settings-stack"
                >
                    <div className="settings-section space-y-3">
                        {/* Active Provider Config Fields */}
                        {activeProvider && (
                            <div className="space-y-3 pt-2 border-t border-[var(--color-border)]/50 mt-2">
                                {activeProvider.provider_type === "sensevoice_local" ? (
                                    <SenseVoiceLocalPanel
                                        config={activeProvider}
                                        onUpdate={(update) => updateProvider(activeProvider.id, update)}
                                    />
                                ) : (
                                    <div className="grid grid-cols-1 gap-3">
                                        {/* Base URL */}
                                        {(isOpenAiFile || activeProvider.provider_type === 'whisper_cpp' || activeProvider.provider_type === 'faster_whisper' || activeProvider.provider_type === 'sensevoice') && (
                                            <div className="space-y-1">
                                                <div className="text-xs text-[var(--color-text-secondary)]">
                                                    {isOpenAiFile
                                                        ? t("settings.stt.fields.base_url")
                                                        : t("settings.stt.fields.server_url")}
                                                </div>
                                                <input
                                                    type="text"
                                                    value={activeProvider.base_url || ""}
                                                    onChange={(e) => updateProvider(activeProvider.id, { base_url: e.target.value })}
                                                    placeholder={isOpenAiFile
                                                        ? "https://api.openai.com/v1"
                                                        : "http://127.0.0.1:8080"}
                                                    className="w-full px-3 py-1.5 rounded-md text-sm bg-[var(--color-bg-elevated)] border border-[var(--color-border)] focus:border-[var(--color-accent)] outline-none"
                                                />
                                            </div>
                                        )}

                                        {/* Model (faster_whisper and openai_whisper) */}
                                        {(activeProvider.provider_type === 'faster_whisper' || isOpenAiFile) && (
                                            <div className="space-y-1">
                                                <div className="text-xs text-[var(--color-text-secondary)]">{t("settings.stt.fields.model")}</div>
                                                <input
                                                    type="text"
                                                    value={activeProvider.model || ""}
                                                    onChange={(e) => updateProvider(activeProvider.id, { model: e.target.value })}
                                                    placeholder={isOpenAiFile ? defaultOpenAiModel : "base"}
                                                    className="w-full px-3 py-1.5 rounded-md text-sm bg-[var(--color-bg-elevated)] border border-[var(--color-border)] focus:border-[var(--color-accent)] outline-none"
                                                />
                                            </div>
                                        )}

                                        {/* API Key (OpenAI mainly) */}
                                        {isOpenAiFile && (
                                            <div className="space-y-1">
                                                <div className="text-xs text-[var(--color-text-secondary)]">{t("settings.stt.fields.api_key_hint")}</div>
                                                <input
                                                    type="password"
                                                    value={activeProvider.api_key || ""}
                                                    onChange={(e) => updateProvider(activeProvider.id, { api_key: e.target.value })}
                                                    placeholder="sk-..."
                                                    className="w-full px-3 py-1.5 rounded-md text-sm bg-[var(--color-bg-elevated)] border border-[var(--color-border)] focus:border-[var(--color-accent)] outline-none"
                                                />
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}
                    </div>

                    <section className="settings-section">
                        <h3>{t("settings.workflow.speechBehavior")}</h3>
                        <SettingsSwitchRow
                            icon={<Send size={14} strokeWidth={1.5} />}
                            label={t("settings.stt.auto_send.title")}
                            description={t("settings.stt.auto_send.desc")}
                            checked={sttConfig.auto_send}
                            onClick={() => updateConfig({ auto_send: !sttConfig.auto_send })}
                        />

                        {/* Language hint */}
                        <div className="settings-row space-y-2">
                            <div className="flex items-center gap-2">
                                <Languages size={14} strokeWidth={1.5} className="text-[var(--color-text-muted)]" />
                                <label className="text-sm text-[var(--color-text-primary)]">
                                    {t("settings.stt.language.label")}
                                </label>
                            </div>
                            <Select
                                value={sttConfig.language || ""}
                                onChange={(v) => updateConfig({ language: v || undefined })}
                                options={LANG_OPTIONS.map(opt => ({
                                    value: opt.value,
                                    label: opt.value === "" ? t(opt.label) : opt.label,
                                }))}
                            />
                            <p className="text-xs text-[var(--color-text-muted)]">
                                {t("settings.stt.language.hint")}
                            </p>
                        </div>

                        <SettingsSwitchRow
                            icon={<HandMetal size={14} strokeWidth={1.5} />}
                            label={t("settings.stt.voice_interrupt.title")}
                            description={t("settings.stt.voice_interrupt.desc")}
                            checked={voiceInterrupt}
                            onClick={() => onVoiceInterruptChange(!voiceInterrupt)}
                        />

                        <SettingsSwitchRow
                            icon={<Radio size={14} strokeWidth={1.5} />}
                            label={t("settings.stt.continuous_listening.title")}
                            description={t("settings.stt.continuous_listening.desc")}
                            checked={sttConfig.continuous_listening}
                            onClick={() => updateConfig({ continuous_listening: !sttConfig.continuous_listening })}
                        />

                        <SettingsSwitchRow
                            icon={<Wand2 size={14} strokeWidth={1.5} />}
                            label={t("settings.stt.wake_word.title")}
                            description={t("settings.stt.wake_word.desc")}
                            checked={sttConfig.wake_word_enabled}
                            onClick={() => updateConfig({ wake_word_enabled: !sttConfig.wake_word_enabled })}
                            controlsId={sttConfig.wake_word_enabled ? wakeFieldId : undefined}
                            detail={sttConfig.wake_word_enabled ? (
                                <div id={wakeFieldId} className="stt-wake-field">
                                    <label htmlFor={wakeFieldId + "-input"} className="settings-caption block">
                                        {t("settings.stt.wake_word.phrase")}
                                    </label>
                                    <input
                                        id={wakeFieldId + "-input"} type="text"
                                        value={sttConfig.wake_word || ""}
                                        onChange={event => updateConfig({ wake_word: event.target.value || undefined })}
                                        placeholder={t("settings.stt.wake_word.placeholder")}
                                        className="w-full px-3"
                                    />
                                </div>
                            ) : null}
                        />
                    </section>

                    {infoText && (
                        <div className="rounded-lg bg-[var(--color-bg-surface)] border border-[var(--color-border)] p-3">
                            <p className="text-xs text-[var(--color-text-muted)] leading-relaxed flex gap-2">
                                <span className="shrink-0 pt-0.5">ℹ️</span>
                                <span>{infoText}</span>
                            </p>
                        </div>
                    )}
                </motion.div>
            )}
        </div>
    );
}
