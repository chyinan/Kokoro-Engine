import { SettingsSwitch } from "@/ui/widgets/settings/SettingsSwitch";
import { useState, useEffect, useId, useMemo, useRef } from "react";
import SpeechAlignment from "./SpeechAlignment";
import { useTranslation } from "react-i18next";
import { clsx } from "clsx";
import { RefreshCw } from "lucide-react";
import { inputClasses, labelClasses, sectionHeadingClasses } from "../../styles/settings-primitives";
import { Select } from "@/components/ui/select";
import { createEventSubscriptions } from "@/lib/event-subscriptions";
import { moderationMessage } from "@/lib/moderation";
import {
    createTtsRequestId, getKokoroErrorMessage, synthesize, onTtsPlaybackError,
    type ProviderStatus, type VoiceProfile, type TtsSystemConfig,
} from "@/lib/kokoro-bridge";
import type { ProviderConfigData } from "@/core/types/mod";
import { getTtsVoiceOptions, isOpenAITtsModelVoiceSupported, isReferenceCloneProviderType, normalizeTtsVoice, stripTtsProviderVoiceId } from "./tts-voice";
import { TtsProviderCard } from "./TtsProviderCard";
import { SettingsSlider } from "./SettingsSlider";
import { connectionTemplate, createTemplateConnection, templateDisplayLabel, TemplateImporter } from "./TemplateTtsConnection";
import type { VoiceTemplate } from "@/lib/voice-template.mjs";

const providerTypeLabel = (providerType: string) =>
    providerType === "headtts" ? "HeadTTS" :
    providerType === "omnivoice" ? "OmniVoice" :
        providerType === "openai_realtime" ? "OpenAI Realtime TTS" : providerType.replace("_", " ");

export interface TtsTabProps {
    ttsConfig: TtsSystemConfig | null;
    committedTtsConfig?: TtsSystemConfig | null;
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

function useTtsPreview() {
    const previewId = useRef<string | null>(null);
    const [testError, setTestError] = useState<string | null>(null);

    function cancelPreview() {
        const requestId = previewId.current;
        previewId.current = null;
        if (requestId) {
            window.dispatchEvent(new CustomEvent("kokoro-tts-stop", { detail: { request_id: requestId } }));
        }
    }

    useEffect(() => {
        const subscriptions = createEventSubscriptions();
        subscriptions.listen(onTtsPlaybackError, event => {
            if (event.request_id === previewId.current) setTestError(event.error);
        });
        return () => {
            subscriptions.dispose();
            cancelPreview();
        };
    }, []);

    const stopPreview = () => {
        cancelPreview();
        setTestError(null);
    };

    const startPreview = (providerId: string, voice: string, speed: string, pitch: string) => {
        const requestId = createTtsRequestId();
        previewId.current = requestId;
        setTestError(null);
        void synthesize("Hello! This is a test of the TTS system.", {
            request_id: requestId,
            provider_id: providerId || undefined,
            voice: voice || undefined,
            speed: parseFloat(speed || "1.0"),
            pitch: parseFloat(pitch || "1.0"),
        }).catch(err => {
            if (previewId.current !== requestId) return;
            console.error("[TTS] Test failed:", err);
            setTestError(getKokoroErrorMessage(err));
        });
    };

    return { startPreview, stopPreview, testError };
}

export default function TtsTab({
    ttsConfig, committedTtsConfig, onTtsConfigChange,
    providers, voices, isTtsLoading, onRefresh,
    ttsEnabled, onTtsEnabledChange,
    ttsProviderId, onTtsProviderIdChange,
    ttsVoice, onTtsVoiceChange,
    ttsSpeed, onTtsSpeedChange,
    ttsPitch, onTtsPitchChange,
}: TtsTabProps) {
    const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
    const [customVoiceProviderId, setCustomVoiceProviderId] = useState<string | null>(null);
    const { startPreview, stopPreview, testError } = useTtsPreview();
    const { t } = useTranslation();
    const speedSliderId = useId();
    const pitchSliderId = useId();
    // An exiting animated provider card can still receive events from its mounted form.
    // Resolve every card action against the latest config and its stable connection ID.
    const configurationRef = useRef(ttsConfig);
    configurationRef.current = ttsConfig;
    const activeProvider = ttsConfig?.providers.find(p => p.id === ttsProviderId);
    const activeTemplate = connectionTemplate(activeProvider);
    const isActiveTemplate = activeProvider?.provider_type === "template_wav";
    const templateVoiceOverride = activeTemplate && Object.values(activeTemplate.bindings).includes("voice.id");
    const committedProvider = committedTtsConfig?.providers.find(p => p.id === ttsProviderId);
    // A removed or uncommitted template must never send a preview to the old destination.
    // Non-template providers may historically have arbitrary IDs starting with "template:".
    const missingTemplate = !activeProvider && ttsProviderId.startsWith("template:");
    const previewBlocked = missingTemplate || (isActiveTemplate && (
        !activeTemplate || !activeProvider.enabled || !committedProvider?.enabled ||
        JSON.stringify(activeProvider) !== JSON.stringify(committedProvider)
    ));
    const isActiveReferenceCloneProvider = isReferenceCloneProviderType(activeProvider?.provider_type);
    const isActiveOpenAI = activeProvider?.provider_type === "openai";
    const isActiveRealtime = activeProvider?.provider_type === "openai_realtime";
    const rawSpeed = Number.parseFloat(ttsSpeed);
    const realtimeSpeed = Math.min(1.5, Math.max(0.25, Number.isFinite(rawSpeed) ? rawSpeed : 1));
    const activeVoices = useMemo(() => voices.filter(v => v.provider_id === ttsProviderId), [voices, ttsProviderId]);
    const activeVoiceOptions = useMemo(() => activeVoices.length
        ? getTtsVoiceOptions(activeProvider?.provider_type, activeVoices)
        : [{ value: "", label: t("settings.tts.active_settings.no_voices") }],
    [activeProvider?.provider_type, activeVoices, t]);

    const addProvider = (type: string) => {
        if (!ttsConfig) return;

        const baseId = type.toLowerCase();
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
            ...(type === "headtts" && { base_url: "http://127.0.0.1:8882", default_voice: "af_bella" }),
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

    const importTemplate = (template: VoiceTemplate) => {
        if (!ttsConfig) return;
        const provider = createTemplateConnection(template, ttsConfig.providers);
        onTtsConfigChange({ ...ttsConfig, providers: [...ttsConfig.providers, provider] });
        setEditingProviderId(provider.id);
    };

    const updateProviderConfig = (id: string, patch: Partial<ProviderConfigData>) => {
        const current = configurationRef.current;
        const index = current?.providers.findIndex(p => p.id === id) ?? -1;
        if (!current || index < 0) return;
        const provider = current.providers[index];
        if (provider.provider_type === "template_wav" && provider.id === ttsProviderId) stopPreview();
        const updated = { ...provider, ...patch };
        if (provider.provider_type === "openai" && patch.model !== undefined) {
            const isActive = provider.id === ttsProviderId;
            const selected = isActive ? ttsVoice : stripTtsProviderVoiceId(provider.id, provider.default_voice ?? "");
            if (!isOpenAITtsModelVoiceSupported(patch.model, selected)) {
                if (isActive) {
                    onTtsVoiceChange("alloy");
                    setCustomVoiceProviderId(current => current === provider.id ? null : current);
                } else {
                    updated.default_voice = "alloy";
                }
            }
        }
        const newProviders = [...current.providers];
        newProviders[index] = updated;
        const next = { ...current, providers: newProviders };
        configurationRef.current = next;
        onTtsConfigChange(next);
    };

    const removeProvider = (id: string) => {
        const current = configurationRef.current;
        const provider = current?.providers.find(p => p.id === id);
        if (!current || !provider || provider.id === "browser") return;
        if (id === ttsProviderId && provider.provider_type === "template_wav") stopPreview();
        const next = { ...current, providers: current.providers.filter(p => p.id !== id) };
        configurationRef.current = next;
        onTtsConfigChange(next);
        setEditingProviderId(previous => previous === id ? null : previous);
    };

    return (
        <div className="settings-stack">
            {/* Auto-speak toggle */}
            <div className="settings-section settings-line">
                <div>
                    <span className={labelClasses.replace("mb-2", "mb-0")}>{t("settings.tts.auto_speak.label")}</span>
                    <p className="text-[10px] text-[var(--color-text-muted)] mt-0.5">
                        {t("settings.tts.auto_speak.desc")}
                    </p>
                </div>
                <SettingsSwitch checked={ttsEnabled} label={t("settings.tts.auto_speak.label")} onClick={() => onTtsEnabledChange(!ttsEnabled)} />
            </div>

            {/* Section: Playback Settings */}
            <div className="settings-section space-y-4">
                <h3 className={clsx(sectionHeadingClasses, "mb-3")}>{t("settings.tts.active_settings.title")}</h3>

                {/* Active Provider Selector */}
                <div>
                    <label className={labelClasses}>{t("settings.tts.active_settings.provider")}</label>
                    <Select
                        value={ttsProviderId}
                        placeholder={t("settings.tts.active_settings.none")}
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
                                : providers.map(p => {
                                    const config = ttsConfig?.providers.find(provider => provider.id === p.id);
                                    const label = config?.provider_type === "template_wav" ? templateDisplayLabel(config) : p.id.toUpperCase();
                                    return {
                                        value: p.id,
                                        label: label + (p.available ? "" : " " + t("settings.tts.active_settings.unavailable")),
                                    };
                                })
                        }
                    />
                </div>

                {/* Voice Selector — hidden for reference-clone providers */}
                {isActiveTemplate && templateVoiceOverride && (
                    <label className={labelClasses}>
                        {t("settings.tts.templates.voice_override")}
                        <input aria-label={t("settings.tts.templates.voice_override")} value={ttsVoice}
                            className={clsx(inputClasses, "font-mono text-xs")}
                            onChange={e => { stopPreview(); onTtsVoiceChange(e.target.value); }} />
                    </label>
                )}
                {!isActiveTemplate && !missingTemplate && !isActiveReferenceCloneProvider && (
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
                                        if (!activeVoices.some(voice => stripTtsProviderVoiceId(ttsProviderId, voice.voice_id) === ttsVoice)) {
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
                                    searchable={activeVoices.length > 8}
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
                {!isActiveTemplate && <div>
                    <label htmlFor={speedSliderId} className={labelClasses}>
                        {isActiveRealtime
                            ? t("settings.tts.active_settings.realtime_speed")
                            : t("settings.tts.active_settings.speed")}
                    </label>
                    <div className="flex items-center gap-3">
                        <SettingsSlider
                            id={speedSliderId}
                            min={isActiveRealtime ? 0.25 : 0.5}
                            max={isActiveRealtime ? 1.5 : 2}
                            step={0.1}
                            value={isActiveRealtime ? String(realtimeSpeed) : ttsSpeed}
                            onChange={e => onTtsSpeedChange(e.target.value)}
                            className="flex-1"
                            formatValue={value => value + "×"}
                        />
                        <span className="settings-slider-value">
                            {isActiveRealtime ? realtimeSpeed : ttsSpeed}x
                        </span>
                    </div>
                </div>}

                {/* Pitch — only show if selected provider supports it */}
                {providers.find(p => p.id === ttsProviderId)?.capabilities.supports_pitch && (
                    <div>
                        <label htmlFor={pitchSliderId} className={labelClasses}>{t("settings.tts.active_settings.pitch")}</label>
                        <div className="flex items-center gap-3">
                            <SettingsSlider
                                id={pitchSliderId}
                                min={0.5}
                                max={2}
                                step={0.1}
                                value={ttsPitch}
                                onChange={e => onTtsPitchChange(e.target.value)}
                                className="flex-1"
                                formatValue={value => value + "×"}
                            />
                            <span className="settings-slider-value">
                                {ttsPitch}x
                            </span>
                        </div>
                    </div>
                )}

                {/* Test Voice Button */}
                <div className="pt-2">
                    <div className="flex gap-2">
                        <button
                            disabled={previewBlocked}
                            onClick={() => {
                                if (!previewBlocked) startPreview(ttsProviderId,
                                    isActiveTemplate && !templateVoiceOverride ? "" : ttsVoice, ttsSpeed, ttsPitch);
                            }}
                            className={clsx(
                                "flex-1 py-2.5 rounded-lg text-xs font-heading font-semibold tracking-wider uppercase transition-all",
                                "border border-[var(--color-accent)]/40 text-[var(--color-accent)]",
                                "hover:bg-[var(--color-accent)]/10 hover:border-[var(--color-accent)]",
                                "active:scale-[0.98] disabled:opacity-50"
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
                    {previewBlocked && <p className="text-[10px] text-[var(--color-text-muted)]">
                        {t("settings.tts.templates.save_before_preview")}
                    </p>}
                    {isActiveRealtime && (
                        <p className="mt-2 text-[10px] text-[var(--color-text-muted)]">
                            {t("settings.tts.active_settings.ai_generated")}
                        </p>
                    )}
                    {testError && (
                        <p role="alert" className="mt-2 text-xs text-[var(--color-error)]">
                            {moderationMessage(testError, t) ?? testError}
                        </p>
                    )}
                </div>
            </div>



            <SpeechAlignment />
            {/* Section: Manage Providers */}
            <div className="settings-section space-y-4">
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
                    {ttsConfig?.providers.map(provider => (
                        <TtsProviderCard
                            key={provider.id}
                            provider={provider}
                            expanded={editingProviderId === provider.id}
                            onToggle={() => setEditingProviderId(editingProviderId === provider.id ? null : provider.id)}
                            onRemove={() => removeProvider(provider.id)}
                            onUpdate={patch => updateProviderConfig(provider.id, patch)}
                            voices={voices}
                            activeVoice={provider.id === ttsProviderId
                                ? { value: ttsVoice, onChange: onTtsVoiceChange }
                                : undefined}
                        />
                    ))}
                </div>

                {ttsConfig && <TemplateImporter onImport={importTemplate} />}

                {/* Add Provider Dropdown */}
                <div className="pt-2">
                    <div className="grid grid-cols-2 gap-2">
                        {["openai", "openai_realtime", "edge_tts", "headtts", "local_vits", "gpt_sovits", "omnivoice", "azure", "elevenlabs"].map(type => (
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
