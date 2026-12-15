/**
 * TtsTab — Auto-speak toggle, active playback settings,
 * and provider management section.
 *
 * Extracted from SettingsPanel lines 502–798.
 */
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { clsx } from "clsx";
import { Trash2, RefreshCw } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { inputClasses, labelClasses, sectionHeadingClasses } from "../../styles/settings-primitives";
import { Select } from "@/components/ui/select";
import { createTtsRequestId, getKokoroErrorMessage, synthesize, listGptSovitsModels, listOpenAITtsModels, onTtsPlaybackError } from "../../../lib/kokoro-bridge";
import { isOpenAITtsModelVoiceSupported, normalizeTtsVoice, stripTtsProviderVoiceId as stripProviderVoiceId } from "./tts-voice";
import type { GptSovitsModels } from "../../../lib/kokoro-bridge";
import type { ProviderStatus, VoiceProfile, TtsSystemConfig } from "../../../lib/kokoro-bridge";
import type { ProviderConfigData } from "../../../core/types/mod";

const isReferenceCloneProviderType = (providerType?: string) =>
    providerType === "gpt_sovits" || providerType === "omnivoice";

const providerTypeLabel = (providerType: string) =>
    providerType === "omnivoice" ? "OmniVoice" :
        providerType === "openai_realtime" ? "OpenAI Realtime TTS" : providerType.replace("_", " ");

const readExtraInputValue = (extra: Record<string, unknown> | undefined, key: string) => {
    const raw = extra?.[key];
    return typeof raw === "number" || typeof raw === "string" ? String(raw) : "";
};

const readExtraNumber = (extra: Record<string, unknown> | undefined, key: string, fallback: number) => {
    const raw = extra?.[key];
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    if (typeof raw === "string" && raw.trim()) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) return parsed;
    }
    return fallback;
};

const readExtraBool = (extra: Record<string, unknown> | undefined, key: string, fallback: boolean) => {
    const raw = extra?.[key];
    if (typeof raw === "boolean") return raw;
    if (typeof raw === "string") {
        const normalized = raw.trim().toLowerCase();
        if (["true", "1", "yes", "on"].includes(normalized)) return true;
        if (["false", "0", "no", "off"].includes(normalized)) return false;
    }
    return fallback;
};

const omnivoiceLanguageOptions = [
    { value: "", label: "Auto" },
    { value: "zh", label: "中文" },
    { value: "en", label: "English" },
    { value: "ja", label: "日本語" },
    { value: "ko", label: "한국어" },
    { value: "yue", label: "粵語" },
];

export interface TtsTabProps {
    ttsConfig: TtsSystemConfig | null;
    onTtsConfigChange: (config: TtsSystemConfig) => void;
    providers: ProviderStatus[];
    voices: VoiceProfile[];
    isTtsLoading: boolean;
    onRefresh: () => void;
    // Active playback settings
    ttsEnabled: boolean;
    onTtsEnabledChange: (v: boolean) => void;
    ttsProviderId: string;
    onTtsProviderIdChange: (v: string) => void;
    ttsVoice: string;
    onTtsVoiceChange: (v: string) => void;
    ttsSpeed: string;
    onTtsSpeedChange: (v: string) => void;
    ttsPitch: string;
    onTtsPitchChange: (v: string) => void;
}

export default function TtsTab({
    ttsConfig, onTtsConfigChange,
    providers, voices, isTtsLoading, onRefresh,
    ttsEnabled, onTtsEnabledChange,
    ttsProviderId, onTtsProviderIdChange,
    ttsVoice, onTtsVoiceChange,
    ttsSpeed, onTtsSpeedChange,
    ttsPitch, onTtsPitchChange,
}: TtsTabProps) {
    const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
    const [modelScans, setModelScans] = useState<Record<string, { path: string; models: GptSovitsModels }>>({});
    const latestScan = useRef(new Map<string, symbol>());
    const [modelQueries, setModelQueries] = useState<Map<string, {
        provider: ProviderConfigData; loading: boolean; models?: string[]; error?: string;
    }>>(() => new Map());
    const [customVoiceProviderId, setCustomVoiceProviderId] = useState<string | null>(null);
    const previewId = useRef<string | null>(null);
    const [testError, setTestError] = useState<string | null>(null);
    const { t } = useTranslation();
    const activeProvider = ttsConfig?.providers.find(p => p.id === ttsProviderId);
    const isActiveReferenceCloneProvider = isReferenceCloneProviderType(activeProvider?.provider_type);
    const isActiveOpenAI = activeProvider?.provider_type === "openai";
    const isActiveRealtime = activeProvider?.provider_type === "openai_realtime";
    const rawSpeed = Number.parseFloat(ttsSpeed);
    const realtimeSpeed = Math.min(1.5, Math.max(0.25, Number.isFinite(rawSpeed) ? rawSpeed : 1));
    const activeVoices = voices.filter(v => v.provider_id === ttsProviderId);
    const shouldUseShortVoiceId = useCallback((providerId: string) => {
        const provider = ttsConfig?.providers.find(p => p.id === providerId);
        return provider?.provider_type === "openai"
            || provider?.provider_type === "openai_realtime"
            || provider?.provider_type === "edge_tts";
    }, [ttsConfig]);

    const toVoiceOptionValue = useCallback((providerId: string, voiceId: string) => {
        return shouldUseShortVoiceId(providerId)
            ? stripProviderVoiceId(providerId, voiceId)
            : voiceId;
    }, [shouldUseShortVoiceId]);

    // Helper to get grouped voice options for any provider
    const getVoiceOptions = useCallback((providerId: string, voiceList: VoiceProfile[]) => {
        const filtered = voiceList.filter(v => v.provider_id === providerId);
        if (filtered.length === 0) {
            return [{ value: "", label: t("settings.tts.active_settings.no_voices") }];
        }

        const languages = new Set(filtered.map(v => v.language).filter(l => l && l !== "unknown"));
        const shouldGroup = ttsConfig?.providers.find(p => p.id === providerId)?.provider_type === "edge_tts" || languages.size > 1;

        if (shouldGroup) {
            const groups: Record<string, VoiceProfile[]> = {};
            filtered.forEach(v => {
                const lang = v.language || "Other";
                if (!groups[lang]) groups[lang] = [];
                groups[lang].push(v);
            });

            return Object.entries(groups)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([lang, items]) => ({
                    label: lang.toUpperCase(),
                    options: items.map(v => ({
                        value: toVoiceOptionValue(providerId, v.voice_id),
                        label: v.name,
                        description: `${v.gender} · ${v.engine}`
                    }))
                }));
        }

        return filtered.map(v => ({
            value: toVoiceOptionValue(providerId, v.voice_id),
            label: v.name,
            description: v.language ? `${v.gender} · ${v.language}` : v.gender
        }));
    }, [t, toVoiceOptionValue, ttsConfig]);

    // Simple memo for active settings voices
    const activeVoiceOptions = useMemo(() => getVoiceOptions(ttsProviderId, voices), [ttsProviderId, voices, getVoiceOptions]);
    const isVoiceSearchable = activeVoices.length > 8;

    const modelsFor = (provider: ProviderConfigData) => {
        const scan = modelScans[provider.id];
        return scan?.path === readExtraInputValue(provider.extra, "install_path").trim() ? scan.models : undefined;
    };

    const scanModels = useCallback(async (providerId: string, installPath: string) => {
        const path = installPath.trim();
        const request = Symbol();
        latestScan.current.set(providerId, request);
        if (path) {
            try {
                const models = await listGptSovitsModels(path);
                if (latestScan.current.get(providerId) !== request) return;
                setModelScans(prev => ({ ...prev, [providerId]: { path, models } }));
                return;
            } catch (e) {
                if (latestScan.current.get(providerId) !== request) return;
                console.warn("[TTS] Failed to scan GPT-SoVITS models:", e);
            }
        }
        setModelScans(prev => { const next = { ...prev }; delete next[providerId]; return next; });
    }, []);

    // Auto-scan on mount for providers that already have install_path
    useEffect(() => {
        if (!ttsConfig) return;
        for (const p of ttsConfig.providers) {
            if (p.provider_type === "gpt_sovits" && p.extra?.install_path) {
                scanModels(p.id, p.extra.install_path as string);
            }
        }
    }, [ttsConfig?.providers.length]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        let isMounted = true;
        let unlisten: (() => void) | null = null;
        void onTtsPlaybackError(event => {
            if (isMounted && event.request_id === previewId.current) setTestError(event.error);
        }).then(unlistenEvent => {
            if (isMounted) unlisten = unlistenEvent;
            else unlistenEvent();
        }).catch(() => {});
        return () => {
            isMounted = false;
            previewId.current = null;
            unlisten?.();
        };
    }, []);

    const stopPreview = () => {
        const requestId = previewId.current;
        previewId.current = null;
        setTestError(null);
        if (requestId) {
            window.dispatchEvent(new CustomEvent("kokoro-tts-stop", { detail: { request_id: requestId } }));
        }
    };

    const addProvider = (type: string) => {
        if (!ttsConfig) return;

        let baseId = type.toLowerCase();
        let newId = baseId;
        let counter = 2;

        const existingIds = ttsConfig.providers.map(p => p.id.toLowerCase());
        while (existingIds.includes(newId)) {
            newId = `${baseId}_${counter}`;
            counter++;
        }

        const newProvider: ProviderConfigData = {
            id: newId,
            provider_type: type,
            enabled: type !== "openai_realtime",
            api_key: "",
            ...(type === "openai_realtime" && { api_key_env: "OPENAI_API_KEY" }),
            extra: {},
            // Seed a sensible default voice so normalizeTtsVoice never has to
            // fall back to the first alphabetical entry in the voice list.
            ...(type === "edge_tts" && { default_voice: "zh-CN-XiaoyiNeural" }),
            ...(type === "openai"   && { default_voice: "alloy" }),
            ...(type === "openai_realtime" && {
                base_url: "https://api.openai.com/v1",
                model: "gpt-realtime-2.1-mini",
                default_voice: "marin",
            }),
        };
        onTtsConfigChange({
            ...ttsConfig,
            providers: [...ttsConfig.providers, newProvider]
        });
        setEditingProviderId(newId);
    };

    const updateProviderConfig = (index: number, update: Partial<ProviderConfigData>) => {
        if (!ttsConfig) return;
        const newProviders = [...ttsConfig.providers];
        newProviders[index] = { ...newProviders[index], ...update };
        onTtsConfigChange({ ...ttsConfig, providers: newProviders });
    };

    const updateProviderExtra = (index: number, provider: ProviderConfigData, key: string, value: ProviderConfigData["extra"][string] | undefined) => {
        const nextExtra = { ...(provider.extra || {}) };
        if (value === "" || value === null || value === undefined) {
            delete nextExtra[key];
        } else {
            nextExtra[key] = value;
        }
        updateProviderConfig(index, { extra: nextExtra });
    };

    const removeProvider = (index: number) => {
        if (!ttsConfig) return;
        if (ttsConfig.providers[index].id === "browser") return;

        const removedId = ttsConfig.providers[index].id;
        setModelQueries(current => {
            if (!current.has(removedId)) return current;
            const next = new Map(current);
            next.delete(removedId);
            return next;
        });
        const newProviders = ttsConfig.providers.filter((_, i) => i !== index);
        onTtsConfigChange({ ...ttsConfig, providers: newProviders });
        if (editingProviderId === ttsConfig.providers[index].id) {
            setEditingProviderId(null);
        }
    };

    const modelQueryFor = (provider: ProviderConfigData) => {
        const query = modelQueries.get(provider.id);
        const owner = query?.provider;
        return owner && owner.provider_type === provider.provider_type
            && owner.base_url === provider.base_url && owner.endpoint === provider.endpoint
            && owner.api_key === provider.api_key && owner.api_key_env === provider.api_key_env
            ? query : undefined;
    };

    const fetchOpenAITtsModels = async (provider: ProviderConfigData): Promise<void> => {
        const request = { provider, loading: true };
        setModelQueries(current => new Map(current).set(provider.id, request));
        const finish = (result: { models: string[] } | { error: string }) => {
            setModelQueries(current => current.get(provider.id) !== request ? current
                : new Map(current).set(provider.id, { provider, loading: false, ...result }));
        };
        try {
            finish({ models: await listOpenAITtsModels(provider) });
        } catch (error) {
            finish({ error: getKokoroErrorMessage(error) });
        }
    };

    const updateOpenAIModel = (index: number, provider: ProviderConfigData, model: string): void => {
        const providerUpdate: Partial<ProviderConfigData> = { model };
        if (provider.provider_type === "openai") {
            if (provider.id === ttsProviderId && !isOpenAITtsModelVoiceSupported(model, ttsVoice)) {
                onTtsVoiceChange("alloy");
                setCustomVoiceProviderId(current => current === provider.id ? null : current);
            } else if (
                !isOpenAITtsModelVoiceSupported(model, stripProviderVoiceId(provider.id, provider.default_voice ?? ""))
                && provider.id !== ttsProviderId
                && provider.default_voice
            ) {
                providerUpdate.default_voice = "alloy";
            }
        }
        updateProviderConfig(index, providerUpdate);
    };


    return (
        <div className="space-y-6">
            {/* Auto-speak toggle */}
            <div className="flex items-center justify-between p-3 rounded-lg bg-black/20 border border-[var(--color-border)]">
                <div>
                    <span className={labelClasses.replace("mb-2", "mb-0")}>{t("settings.tts.auto_speak.label")}</span>
                    <p className="text-[10px] text-[var(--color-text-muted)] mt-0.5">
                        {t("settings.tts.auto_speak.desc")}
                    </p>
                </div>
                <button
                    onClick={() => onTtsEnabledChange(!ttsEnabled)}
                    className={clsx(
                        "w-10 h-5 rounded-full transition-colors relative",
                        ttsEnabled ? "bg-[var(--color-accent)]" : "bg-[var(--color-border)]"
                    )}
                >
                    <motion.div
                        animate={{ x: ttsEnabled ? 20 : 2 }}
                        className="absolute top-0.5 w-4 h-4 rounded-full bg-white"
                    />
                </button>
            </div>

            {/* Section: Playback Settings */}
            <div className="space-y-4">
                <h3 className={clsx(sectionHeadingClasses, "mb-3")}>{t("settings.tts.active_settings.title")}</h3>

                {/* Active Provider Selector */}
                <div>
                    <label className={labelClasses}>{t("settings.tts.active_settings.provider")}</label>
                    <Select
                        value={ttsProviderId}
                        onChange={providerId => {
                            if (providerId !== ttsProviderId) {
                                stopPreview();
                                setCustomVoiceProviderId(null);
                                onTtsVoiceChange(normalizeTtsVoice(providerId, "", voices, ttsConfig));
                            }
                            onTtsProviderIdChange(providerId);
                        }}
                        options={
                            providers.length === 0
                                ? [{ value: "browser", label: t("settings.tts.active_settings.browser") }]
                                : providers.map(p => ({
                                    value: p.id,
                                    label: `${p.id.toUpperCase()}${p.available ? "" : " " + t("settings.tts.active_settings.unavailable")}`,
                                }))
                        }
                    />
                </div>

                {/* Voice Selector — hidden for reference-clone providers */}
                {!isActiveReferenceCloneProvider && (
                    <div>
                        <label className={labelClasses}>{t("settings.tts.active_settings.voice")}</label>
                        {isActiveOpenAI && customVoiceProviderId === ttsProviderId ? (
                            <div className="space-y-2">
                                <input
                                    type="text"
                                    value={ttsVoice}
                                    onChange={e => onTtsVoiceChange(e.target.value)}
                                    placeholder={t("settings.tts.active_settings.custom_voice_placeholder")}
                                    className={clsx(inputClasses, "font-mono text-xs")}
                                />
                                <button
                                    type="button"
                                    onClick={() => {
                                        if (!activeVoices.some(voice => stripProviderVoiceId(ttsProviderId, voice.voice_id) === ttsVoice)) {
                                            onTtsVoiceChange("alloy");
                                        }
                                        setCustomVoiceProviderId(null);
                                    }}
                                    className="text-[10px] text-[var(--color-accent)] hover:underline"
                                >
                                    {t("settings.tts.active_settings.built_in_voices")}
                                </button>
                            </div>
                        ) : (
                            <div className="space-y-2">
                                <Select
                                    value={ttsVoice}
                                    onChange={voice => {
                                        onTtsVoiceChange(voice);
                                        if (isActiveOpenAI) setCustomVoiceProviderId(null);
                                    }}
                                    options={activeVoiceOptions}
                                    searchable={isVoiceSearchable}
                                    searchPlaceholder={t("settings.tts.active_settings.voice_search")}
                                    emptyMessage={t("settings.tts.active_settings.voice_no_match")}
                                />
                                {isActiveOpenAI && (
                                    <button
                                        type="button"
                                        onClick={() => setCustomVoiceProviderId(ttsProviderId)}
                                        className="text-[10px] text-[var(--color-accent)] hover:underline"
                                    >
                                        {t("settings.tts.active_settings.custom_voice_id")}
                                    </button>
                                )}
                            </div>
                        )}
                        {(isActiveOpenAI || isActiveRealtime) && (
                            <p className="mt-1 text-[10px] text-[var(--color-text-muted)]">
                                {t("settings.tts.active_settings.openai_voice_catalog_hint")}
                            </p>
                        )}
                    </div>
                )}

                {/* Speed */}
                <div>
                    <label className={labelClasses}>
                        {isActiveRealtime
                            ? t("settings.tts.active_settings.realtime_speed")
                            : t("settings.tts.active_settings.speed")}
                    </label>
                    <div className="flex items-center gap-3">
                        <input
                            type="range"
                            min={isActiveRealtime ? "0.25" : "0.5"}
                            max={isActiveRealtime ? "1.5" : "2.0"}
                            step="0.1"
                            value={isActiveRealtime ? String(realtimeSpeed) : ttsSpeed}
                            onChange={e => onTtsSpeedChange(e.target.value)}
                            className="flex-1 accent-[var(--color-accent)]"
                        />
                        <span className="text-sm font-mono text-[var(--color-text-secondary)] w-10 text-right">
                            {isActiveRealtime ? realtimeSpeed : ttsSpeed}x
                        </span>
                    </div>
                </div>

                {/* Pitch — only show if selected provider supports it */}
                {providers.find(p => p.id === ttsProviderId)?.capabilities.supports_pitch && (
                    <div>
                        <label className={labelClasses}>{t("settings.tts.active_settings.pitch")}</label>
                        <div className="flex items-center gap-3">
                            <input
                                type="range"
                                min="0.5"
                                max="2.0"
                                step="0.1"
                                value={ttsPitch}
                                onChange={e => onTtsPitchChange(e.target.value)}
                                className="flex-1 accent-[var(--color-accent)]"
                            />
                            <span className="text-sm font-mono text-[var(--color-text-secondary)] w-10 text-right">
                                {ttsPitch}x
                            </span>
                        </div>
                    </div>
                )}

                {/* Test Voice Button */}
                <div className="pt-2">
                    <div className="flex gap-2">
                        <button
                            onClick={() => {
                                const requestId = createTtsRequestId();
                                previewId.current = requestId;
                                setTestError(null);
                                void synthesize("Hello! This is a test of the TTS system.", {
                                    request_id: requestId,
                                    provider_id: ttsProviderId || undefined,
                                    voice: ttsVoice || undefined,
                                    speed: parseFloat(ttsSpeed || "1.0"),
                                    pitch: parseFloat(ttsPitch || "1.0"),
                                }).catch(err => {
                                    if (previewId.current !== requestId) return;
                                    console.error("[TTS] Test failed:", err);
                                    setTestError(getKokoroErrorMessage(err));
                                });
                            }}
                            className={clsx(
                                "flex-1 py-2.5 rounded-lg text-xs font-heading font-semibold tracking-wider uppercase transition-all",
                                "border border-[var(--color-accent)]/40 text-[var(--color-accent)]",
                                "hover:bg-[var(--color-accent)]/10 hover:border-[var(--color-accent)]",
                                "active:scale-[0.98]"
                            )}
                        >
                            {t("settings.tts.active_settings.test")}
                        </button>
                        <button
                            type="button"
                            onClick={stopPreview}
                            className="px-4 py-2.5 rounded-lg text-xs font-heading font-semibold tracking-wider uppercase border border-[var(--color-border)] text-[var(--color-text-secondary)] hover:text-[var(--color-error)] hover:border-[var(--color-error)]/50"
                        >
                            {t("settings.tts.active_settings.stop_test")}
                        </button>
                    </div>
                    {isActiveRealtime && (
                        <p className="mt-2 text-[10px] text-[var(--color-text-muted)]">
                            {t("settings.tts.active_settings.ai_generated")}
                        </p>
                    )}
                    {testError && (
                        <p role="alert" className="mt-2 text-xs text-[var(--color-error)]">
                            {testError}
                        </p>
                    )}
                </div>
            </div>

            <div className="border-t border-[var(--color-border)] opacity-50" />

            {/* Section: Manage Providers */}
            <div className="space-y-4">
                <div className="flex justify-between items-center mb-2">
                    <h3 className={sectionHeadingClasses}>{t("settings.tts.manage_providers.title")}</h3>
                    <button
                        onClick={onRefresh}
                        disabled={isTtsLoading}
                        className="text-[10px] uppercase tracking-wider text-[var(--color-accent)] hover:underline disabled:opacity-50 flex items-center gap-1"
                    >
                        <RefreshCw size={10} className={isTtsLoading ? "animate-spin" : ""} />
                        {isTtsLoading ? t("settings.tts.manage_providers.loading") : t("settings.tts.manage_providers.refresh")}
                    </button>
                </div>

                <div className="space-y-3">
                    {ttsConfig?.providers.map((provider, index) => (
                        <motion.div
                            key={index}
                            layout
                            className={clsx(
                                "rounded-lg border overflow-hidden transition-all",
                                editingProviderId === provider.id
                                    ? "border-[var(--color-accent)] bg-[var(--color-bg-elevated)]"
                                    : "border-[var(--color-border)] bg-black/20"
                            )}
                        >
                            {/* Provider Header */}
                            <div className="flex items-center justify-between p-3">
                                <div className="flex items-center gap-3">
                                    <button
                                        onClick={() => updateProviderConfig(index, { enabled: !provider.enabled })}
                                        className={clsx(
                                            "w-8 h-4 rounded-full transition-colors relative",
                                            provider.enabled ? "bg-[var(--color-accent)]" : "bg-[var(--color-border)]"
                                        )}
                                    >
                                        <motion.div
                                            animate={{ x: provider.enabled ? 16 : 2 }}
                                            className="absolute top-0.5 w-3 h-3 rounded-full bg-white"
                                        />
                                    </button>
                                    <div className="flex flex-col">
                                        <span className={clsx(
                                            "text-sm font-heading font-bold uppercase",
                                            editingProviderId === provider.id ? "text-[var(--color-accent)]" : "text-[var(--color-text-primary)]"
                                        )}>
                                            {provider.id}
                                        </span>
                                        <span className="text-[10px] text-[var(--color-text-muted)] uppercase">
                                            {provider.provider_type}
                                        </span>
                                    </div>
                                </div>
                                <div className="flex items-center gap-2">
                                    <button
                                        onClick={() => setEditingProviderId(editingProviderId === provider.id ? null : provider.id)}
                                        className="p-1.5 rounded hover:bg-white/5 text-[var(--color-text-secondary)]"
                                    >
                                        {editingProviderId === provider.id ? t("settings.tts.manage_providers.done") : t("settings.tts.manage_providers.edit")}
                                    </button>
                                    {provider.id !== "browser" && (
                                        <button
                                            onClick={() => removeProvider(index)}
                                            className="p-1.5 rounded hover:bg-red-500/20 text-[var(--color-text-muted)] hover:text-red-400"
                                        >
                                            <Trash2 size={14} />
                                        </button>
                                    )}
                                </div>
                            </div>

                            {/* Edit Form */}
                            <AnimatePresence>
                                {editingProviderId === provider.id && (
                                    <motion.div
                                        initial={{ height: 0, opacity: 0 }}
                                        animate={{ height: "auto", opacity: 1 }}
                                        exit={{ height: 0, opacity: 0 }}
                                        className="border-t border-[var(--color-border)] p-4 space-y-3 bg-black/20"
                                    >
                                        {/* Common Fields */}
                                        {/* Common API Key Field */}
                                        {(provider.provider_type === "openai" || provider.provider_type === "openai_realtime" || provider.provider_type === "azure" || provider.provider_type === "elevenlabs") && (
                                            <div>
                                                <label className={labelClasses}>{t("settings.tts.fields.api_key")}</label>
                                                <input
                                                    type="password"
                                                    value={provider.api_key || ""}
                                                    onChange={e => updateProviderConfig(index, { api_key: e.target.value })}
                                                    placeholder="sk-..."
                                                    className={clsx(inputClasses, "font-mono text-xs")}
                                                />
                                                {provider.provider_type === "openai_realtime" && (
                                                    <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
                                                        {t("settings.tts.fields.realtime_api_key_hint")}
                                                    </p>
                                                )}
                                            </div>
                                        )}

                                        {/* Base URL Field */}
                                        {(provider.provider_type === "openai" || provider.provider_type === "openai_realtime" || provider.provider_type === "local_vits" || provider.provider_type === "gpt_sovits") && (
                                            <div>
                                                <label className={labelClasses}>
                                                    {(provider.provider_type.includes("local") || provider.provider_type === "gpt_sovits") ? t("settings.tts.fields.server_url") : t("settings.tts.fields.base_url")}
                                                </label>
                                                <input
                                                    type="text"
                                                    value={provider.base_url || provider.endpoint || ""}
                                                    onChange={e => updateProviderConfig(index, { base_url: e.target.value })}
                                                    placeholder={
                                                        provider.provider_type === "openai_realtime" ? "https://api.openai.com/v1" :
                                                            provider.provider_type === "gpt_sovits" ? "http://127.0.0.1:9880" :
                                                            provider.provider_type.includes("local") ? "http://127.0.0.1:5000" :
                                                                "https://api.openai.com/v1"
                                                    }
                                                    className={clsx(inputClasses, "font-mono text-xs")}
                                                />
                                                {provider.provider_type === "gpt_sovits" && (
                                                    <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
                                                        Requires running <code className="text-[var(--color-accent)]">api_v2.py</code> separately (not the WebUI)
                                                    </p>
                                                )}
                                                {provider.provider_type === "openai_realtime" && (
                                                    <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
                                                        {t("settings.tts.fields.realtime_endpoint_hint")}
                                                    </p>
                                                )}
                                            </div>
                                        )}

                                        {/* GPT-SoVITS Specific Fields */}
                                        {provider.provider_type === "gpt_sovits" && (
                                            <>
                                                <div>
                                                    <label className={labelClasses}>{t("settings.tts.fields.ref_audio.label")} <span className="text-red-400">*</span></label>
                                                    <input
                                                        type="text"
                                                        value={(provider.extra?.ref_audio_path as string) || ""}
                                                        onChange={e => updateProviderConfig(index, {
                                                            extra: { ...provider.extra, ref_audio_path: e.target.value }
                                                        })}
                                                        placeholder="D:/path/to/reference.wav"
                                                        className={clsx(inputClasses, "font-mono text-xs")}
                                                    />
                                                    <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
                                                        {t("settings.tts.fields.ref_audio.desc")}
                                                    </p>
                                                </div>
                                                <div>
                                                    <label className={labelClasses}>{t("settings.tts.fields.prompt_text.label")} <span className="text-[var(--color-text-muted)]">{t("settings.tts.fields.prompt_text.optional")}</span></label>
                                                    <input
                                                        type="text"
                                                        value={(provider.extra?.prompt_text as string) || ""}
                                                        onChange={e => updateProviderConfig(index, {
                                                            extra: { ...provider.extra, prompt_text: e.target.value }
                                                        })}
                                                        placeholder={t("settings.tts.fields.prompt_text.placeholder")}
                                                        className={clsx(inputClasses, "text-xs")}
                                                    />
                                                </div>
                                                <div className="grid grid-cols-2 gap-3">
                                                    <div>
                                                        <label className={labelClasses}>{t("settings.tts.fields.prompt_lang")}</label>
                                                        <Select
                                                            value={(provider.extra?.prompt_lang as string) || "zh"}
                                                            onChange={v => updateProviderConfig(index, {
                                                                extra: { ...provider.extra, prompt_lang: v }
                                                            })}
                                                            options={[
                                                                { value: "zh", label: "中文" },
                                                                { value: "en", label: "English" },
                                                                { value: "ja", label: "日本語" },
                                                                { value: "ko", label: "한국어" },
                                                                { value: "yue", label: "粵語" },
                                                                { value: "auto", label: "Auto" },
                                                            ]}
                                                        />
                                                    </div>
                                                    <div>
                                                        <label className={labelClasses}>{t("settings.tts.fields.text_lang")}</label>
                                                        <Select
                                                            value={(provider.extra?.text_lang as string) || "zh"}
                                                            onChange={v => updateProviderConfig(index, {
                                                                extra: { ...provider.extra, text_lang: v }
                                                            })}
                                                            options={[
                                                                { value: "zh", label: "中文" },
                                                                { value: "en", label: "English" },
                                                                { value: "ja", label: "日本語" },
                                                                { value: "ko", label: "한국어" },
                                                                { value: "yue", label: "粵語" },
                                                                { value: "auto", label: "Auto" },
                                                            ]}
                                                        />
                                                    </div>
                                                </div>
                                                <div>
                                                    <label className={labelClasses}>{t("settings.tts.fields.install_path.label")}</label>
                                                    <div className="flex gap-2">
                                                        <input
                                                            type="text"
                                                            value={(provider.extra?.install_path as string) || ""}
                                                            onChange={e => updateProviderConfig(index, {
                                                                extra: { ...provider.extra, install_path: e.target.value }
                                                            })}
                                                            placeholder="D:/Software/GPT-SoVITS-1007-cu124"
                                                            className={clsx(inputClasses, "font-mono text-xs flex-1")}
                                                        />
                                                        <button
                                                            type="button"
                                                            onClick={() => scanModels(provider.id, (provider.extra?.install_path as string) || "")}
                                                            className="px-2 py-1 rounded text-xs bg-[var(--color-surface-2)] hover:bg-[var(--color-surface-3)] text-[var(--color-text-secondary)] transition-colors"
                                                            title="Scan for models"
                                                        >
                                                            <RefreshCw size={14} />
                                                        </button>
                                                    </div>
                                                    <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
                                                        {t("settings.tts.fields.install_path.desc")}
                                                    </p>
                                                </div>
                                                <div className="grid grid-cols-2 gap-3">
                                                    <div>
                                                        <label className={labelClasses}>{t("settings.tts.fields.gpt_model")}</label>
                                                        <input
                                                            type="text"
                                                            list={`gpt-models-${provider.id}`}
                                                            value={(provider.extra?.gpt_weights as string) || ""}
                                                            onChange={e => updateProviderConfig(index, {
                                                                extra: { ...provider.extra, gpt_weights: e.target.value }
                                                            })}
                                                            placeholder={modelsFor(provider)?.gpt_models.length ? t("settings.tts.fields.model_placeholder") : "GPT_weights_v2Pro/xxx.ckpt"}
                                                            className={clsx(inputClasses, "font-mono text-xs")}
                                                        />
                                                        <datalist id={`gpt-models-${provider.id}`}>
                                                            {(modelsFor(provider)?.gpt_models || []).map(m => (
                                                                <option key={m} value={m} />
                                                            ))}
                                                        </datalist>
                                                    </div>
                                                    <div>
                                                        <label className={labelClasses}>{t("settings.tts.fields.sovits_model")}</label>
                                                        <input
                                                            type="text"
                                                            list={`sovits-models-${provider.id}`}
                                                            value={(provider.extra?.sovits_weights as string) || ""}
                                                            onChange={e => updateProviderConfig(index, {
                                                                extra: { ...provider.extra, sovits_weights: e.target.value }
                                                            })}
                                                            placeholder={modelsFor(provider)?.sovits_models.length ? t("settings.tts.fields.model_placeholder") : "SoVITS_weights_v2Pro/xxx.pth"}
                                                            className={clsx(inputClasses, "font-mono text-xs")}
                                                        />
                                                        <datalist id={`sovits-models-${provider.id}`}>
                                                            {(modelsFor(provider)?.sovits_models || []).map(m => (
                                                                <option key={m} value={m} />
                                                            ))}
                                                        </datalist>
                                                    </div>
                                                </div>
                                                <p className="text-[10px] text-[var(--color-text-muted)] -mt-1">
                                                    {t("settings.tts.fields.default_hint")}
                                                </p>
                                            </>
                                        )}

                                        {/* OmniVoice Specific Fields */}
                                        {provider.provider_type === "omnivoice" && (
                                            <>
                                                <div>
                                                    <label className={labelClasses}>{t("settings.tts.fields.project_path")}</label>
                                                    <input
                                                        type="text"
                                                        value={(provider.extra?.project_path as string) || ""}
                                                        onChange={e => updateProviderConfig(index, {
                                                            extra: { ...provider.extra, project_path: e.target.value }
                                                        })}
                                                        placeholder="D:/path/to/OmniVoice"
                                                        className={clsx(inputClasses, "font-mono text-xs")}
                                                    />
                                                </div>
                                                <div>
                                                    <label className={labelClasses}>{t("settings.tts.fields.python_executable")}</label>
                                                    <input
                                                        type="text"
                                                        value={(provider.extra?.python_executable as string) || ""}
                                                        onChange={e => updateProviderConfig(index, {
                                                            extra: { ...provider.extra, python_executable: e.target.value }
                                                        })}
                                                        placeholder="D:/path/to/OmniVoice/.venv/Scripts/python.exe"
                                                        className={clsx(inputClasses, "font-mono text-xs")}
                                                    />
                                                </div>
                                                <div>
                                                    <label className={labelClasses}>{t("settings.tts.fields.ref_audio.label")} <span className="text-red-400">*</span></label>
                                                    <input
                                                        type="text"
                                                        value={(provider.extra?.ref_audio_path as string) || ""}
                                                        onChange={e => updateProviderConfig(index, {
                                                            extra: { ...provider.extra, ref_audio_path: e.target.value }
                                                        })}
                                                        placeholder="D:/path/to/reference.wav"
                                                        className={clsx(inputClasses, "font-mono text-xs")}
                                                    />
                                                    <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
                                                        {t("settings.tts.fields.ref_audio.desc")}
                                                    </p>
                                                </div>
                                                <div>
                                                    <label className={labelClasses}>{t("settings.tts.fields.prompt_text.label")} <span className="text-[var(--color-text-muted)]">{t("settings.tts.fields.prompt_text.optional")}</span></label>
                                                    <input
                                                        type="text"
                                                        value={(provider.extra?.prompt_text as string) || ""}
                                                        onChange={e => updateProviderConfig(index, {
                                                            extra: { ...provider.extra, prompt_text: e.target.value }
                                                        })}
                                                        placeholder={t("settings.tts.fields.prompt_text.placeholder")}
                                                        className={clsx(inputClasses, "text-xs")}
                                                    />
                                                </div>
                                                <div>
                                                    <label className={labelClasses}>{t("settings.tts.fields.output_language")}</label>
                                                    <Select
                                                        value={(provider.extra?.language as string) || ""}
                                                        onChange={value => updateProviderExtra(index, provider, "language", value)}
                                                        options={omnivoiceLanguageOptions}
                                                    />
                                                </div>
                                                <div className="space-y-3 pt-3 border-t border-[var(--color-border)]/60">
                                                    <div className={clsx(labelClasses, "mb-0")}>
                                                        {t("settings.tts.fields.generation_settings")}
                                                    </div>
                                                    <div className="grid grid-cols-2 gap-3">
                                                        <div>
                                                            <label className={labelClasses}>{t("settings.tts.fields.speed_factor")}</label>
                                                            <input
                                                                type="number"
                                                                min="0.5"
                                                                max="1.5"
                                                                step="0.05"
                                                                value={readExtraInputValue(provider.extra, "speed")}
                                                                onChange={e => updateProviderExtra(index, provider, "speed", e.target.value === "" ? "" : Number(e.target.value))}
                                                                placeholder="1.0"
                                                                className={clsx(inputClasses, "number-input-no-spinner font-mono text-xs")}
                                                            />
                                                        </div>
                                                        <div>
                                                            <label className={labelClasses}>{t("settings.tts.fields.duration_seconds")}</label>
                                                            <input
                                                                type="number"
                                                                min="0"
                                                                step="0.1"
                                                                value={readExtraInputValue(provider.extra, "duration")}
                                                                onChange={e => updateProviderExtra(index, provider, "duration", e.target.value === "" ? "" : Number(e.target.value))}
                                                                placeholder="0"
                                                                className={clsx(inputClasses, "number-input-no-spinner font-mono text-xs")}
                                                            />
                                                        </div>
                                                    </div>
                                                    <div>
                                                        <label className={labelClasses}>{t("settings.tts.fields.inference_steps")}</label>
                                                        <div className="flex items-center gap-3">
                                                            <input
                                                                type="range"
                                                                min="4"
                                                                max="64"
                                                                step="1"
                                                                value={readExtraNumber(provider.extra, "num_step", 32)}
                                                                onChange={e => updateProviderExtra(index, provider, "num_step", Number(e.target.value))}
                                                                className="flex-1 accent-[var(--color-accent)]"
                                                            />
                                                            <input
                                                                type="number"
                                                                min="4"
                                                                max="64"
                                                                step="1"
                                                                value={readExtraNumber(provider.extra, "num_step", 32)}
                                                                onChange={e => updateProviderExtra(index, provider, "num_step", e.target.value === "" ? "" : Number(e.target.value))}
                                                                className={clsx(inputClasses, "number-input-no-spinner w-20 font-mono text-xs text-right")}
                                                            />
                                                        </div>
                                                    </div>
                                                    <div>
                                                        <label className={labelClasses}>{t("settings.tts.fields.guidance_scale")}</label>
                                                        <div className="flex items-center gap-3">
                                                            <input
                                                                type="range"
                                                                min="0"
                                                                max="4"
                                                                step="0.1"
                                                                value={readExtraNumber(provider.extra, "guidance_scale", 2)}
                                                                onChange={e => updateProviderExtra(index, provider, "guidance_scale", Number(e.target.value))}
                                                                className="flex-1 accent-[var(--color-accent)]"
                                                            />
                                                            <input
                                                                type="number"
                                                                min="0"
                                                                max="4"
                                                                step="0.1"
                                                                value={readExtraNumber(provider.extra, "guidance_scale", 2)}
                                                                onChange={e => updateProviderExtra(index, provider, "guidance_scale", e.target.value === "" ? "" : Number(e.target.value))}
                                                                className={clsx(inputClasses, "number-input-no-spinner w-20 font-mono text-xs text-right")}
                                                            />
                                                        </div>
                                                    </div>
                                                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                                                        {[
                                                            ["denoise", t("settings.tts.fields.denoise"), readExtraBool(provider.extra, "denoise", true)],
                                                            ["preprocess_prompt", t("settings.tts.fields.preprocess_prompt"), readExtraBool(provider.extra, "preprocess_prompt", true)],
                                                            ["postprocess_output", t("settings.tts.fields.postprocess_output"), readExtraBool(provider.extra, "postprocess_output", true)],
                                                        ].map(([key, label, checked]) => (
                                                            <label
                                                                key={key as string}
                                                                className="flex items-center gap-2 text-xs text-[var(--color-text-secondary)]"
                                                            >
                                                                <input
                                                                    type="checkbox"
                                                                    checked={checked as boolean}
                                                                    onChange={e => updateProviderExtra(index, provider, key as string, e.target.checked)}
                                                                    className="accent-[var(--color-accent)]"
                                                                />
                                                                <span>{label as string}</span>
                                                            </label>
                                                        ))}
                                                    </div>
                                                </div>
                                            </>
                                        )}

                                        {/* Model */}
                                        {(provider.provider_type === "openai" || provider.provider_type === "openai_realtime" || provider.provider_type === "azure") && (
                                            <div>
                                                <label className={labelClasses}>{t("settings.tts.fields.model_id")}</label>
                                                <div className="flex items-center gap-2">
                                                    <input
                                                        type="text"
                                                        list={provider.provider_type === "azure" ? undefined : `tts-models-${provider.id}`}
                                                        value={provider.model || ""}
                                                        onChange={e => {
                                                            if (provider.provider_type === "azure") {
                                                                updateProviderConfig(index, { model: e.target.value });
                                                            } else {
                                                                updateOpenAIModel(index, provider, e.target.value);
                                                            }
                                                        }}
                                                        placeholder={provider.provider_type === "openai_realtime" ? "gpt-realtime-2.1-mini" : "tts-1"}
                                                        className={clsx(inputClasses, "font-mono text-xs flex-1")}
                                                    />
                                                    {provider.provider_type !== "azure" && (
                                                        <>
                                                            <datalist id={`tts-models-${provider.id}`}>
                                                                {(modelQueryFor(provider)?.models ?? []).map(model => (
                                                                    <option key={model} value={model} />
                                                                ))}
                                                            </datalist>
                                                            <button
                                                                type="button"
                                                                onClick={() => { void fetchOpenAITtsModels(provider); }}
                                                                disabled={modelQueryFor(provider)?.loading}
                                                                aria-label={t("settings.tts.fields.fetch_models")}
                                                                title={t("settings.tts.fields.fetch_models")}
                                                                className="p-2 rounded border border-[var(--color-border)] text-[var(--color-text-secondary)] hover:text-[var(--color-accent)] disabled:opacity-50"
                                                            >
                                                                <RefreshCw size={14} className={modelQueryFor(provider)?.loading ? "animate-spin" : ""} />
                                                            </button>
                                                        </>
                                                    )}
                                                </div>
                                                {provider.provider_type !== "azure" && (
                                                    <>
                                                        <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
                                                            {t("settings.tts.fields.model_list_hint")}
                                                        </p>
                                                        {modelQueryFor(provider)?.error && (
                                                            <p role="alert" className="text-[10px] text-[var(--color-error)] mt-1">
                                                                {modelQueryFor(provider)?.error}
                                                            </p>
                                                        )}
                                                    </>
                                                )}
                                            </div>
                                        )}

                                        {(provider.provider_type === "openai" || provider.provider_type === "openai_realtime" || provider.provider_type === "edge_tts") && (() => {
                                            const isActive = provider.id === ttsProviderId;
                                            const providerVoices = voices.filter(v => v.provider_id === provider.id);
                                            const voiceOptions = getVoiceOptions(provider.id, voices);
                                            const hasVoices = providerVoices.length > 0;
                                            return (
                                                <div>
                                                    <label className={labelClasses}>
                                                        {t("settings.tts.active_settings.voice")}
                                                        {isActive && (
                                                            <span className="ml-1.5 text-[10px] text-[var(--color-accent)] uppercase tracking-wider">
                                                                {t("settings.tts.manage_providers.active")}
                                                            </span>
                                                        )}
                                                    </label>
                                                    {hasVoices ? (
                                                        <Select
                                                            value={isActive
                                                                ? toVoiceOptionValue(provider.id, ttsVoice)
                                                                : (provider.default_voice || "")}
                                                            onChange={v => {
                                                                if (isActive) {
                                                                    onTtsVoiceChange(v);
                                                                } else {
                                                                    updateProviderConfig(index, { default_voice: v });
                                                                }
                                                            }}
                                                            options={voiceOptions}
                                                            searchable={providerVoices.length > 8}
                                                            placeholder={provider.provider_type === "edge_tts" ? "zh-CN-XiaoyiNeural" : provider.provider_type === "openai_realtime" ? "marin" : "alloy"}
                                                            searchPlaceholder={t("settings.tts.active_settings.voice_search")}
                                                            emptyMessage={t("settings.tts.active_settings.voice_no_match")}
                                                        />
                                                    ) : (
                                                        <p className="text-xs text-[var(--color-text-muted)] italic py-1">
                                                            {t("settings.tts.manage_providers.voices_after_save")}
                                                        </p>
                                                    )}
                                                </div>
                                            );
                                        })()}

                                        {provider.provider_type === "openai_realtime" && (
                                            <div>
                                                <label className={labelClasses}>{t("settings.tts.fields.reading_style")}</label>
                                                <textarea
                                                    value={typeof provider.extra?.instructions === "string" ? provider.extra.instructions : ""}
                                                    onChange={e => updateProviderExtra(index, provider, "instructions", e.target.value)}
                                                    maxLength={1000}
                                                    rows={3}
                                                    placeholder={t("settings.tts.fields.reading_style_placeholder")}
                                                    className={clsx(inputClasses, "text-xs resize-y")}
                                                />
                                                <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
                                                    {t("settings.tts.fields.realtime_style_hint")}
                                                </p>
                                            </div>
                                        )}

                                        {/* Model Path (Local) */}
                                        {(provider.provider_type.includes("local")) && (
                                            <div>
                                                <label className={labelClasses}>{t("settings.tts.fields.model_path")}</label>
                                                <input
                                                    type="text"
                                                    value={provider.model_path || ""}
                                                    onChange={e => updateProviderConfig(index, { model_path: e.target.value })}
                                                    placeholder="path/to/model.pth"
                                                    className={clsx(inputClasses, "font-mono text-xs")}
                                                />
                                            </div>
                                        )}

                                        <div className="pt-2 text-[10px] text-[var(--color-text-muted)] italic">
                                            {t("settings.tts.manage_providers.save_hint")}
                                        </div>
                                    </motion.div>
                                )}
                            </AnimatePresence>
                        </motion.div>
                    ))}
                </div>

                {/* Add Provider Dropdown */}
                <div className="pt-2">
                    <div className="grid grid-cols-2 gap-2">
                        {["openai", "openai_realtime", "edge_tts", "local_vits", "gpt_sovits", "omnivoice", "azure", "elevenlabs"].map(type => (
                            <button
                                key={type}
                                onClick={() => addProvider(type)}
                                className="px-3 py-2 text-xs border border-[var(--color-border)] rounded hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] transition-colors uppercase tracking-wider"
                            >
                                {t("settings.tts.manage_providers.add")} {providerTypeLabel(type)}
                            </button>
                        ))}
                    </div>
                </div>
            </div>
        </div>
    );
}
