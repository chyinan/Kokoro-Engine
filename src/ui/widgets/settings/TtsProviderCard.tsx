import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { clsx } from "clsx";
import { Trash2, RefreshCw } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { inputClasses, labelClasses } from "../../styles/settings-primitives";
import { SettingsSwitch } from "./SettingsSwitch";
import { Select } from "@/components/ui/select";
import {
    getKokoroErrorMessage, listGptSovitsModels, listOpenAITtsModels,
    type GptSovitsModels, type VoiceProfile,
} from "@/lib/kokoro-bridge";
import type { ProviderConfigData } from "@/core/types/mod";
import { getTtsVoiceOptions, stripTtsProviderVoiceId } from "./tts-voice";
import { GptSovitsFields, OmniVoiceFields } from "./TtsReferenceVoiceFields";
import { templateDisplayLabel, TemplateTtsConnectionFields } from "./TemplateTtsConnection";

interface TtsProviderCardProps {
    provider: ProviderConfigData;
    expanded: boolean;
    onToggle: () => void;
    onRemove: () => void;
    onUpdate: (patch: Partial<ProviderConfigData>) => void;
    voices: VoiceProfile[];
    activeVoice?: { value: string; onChange: (voice: string) => void };
}

// Exact Speech model IDs in https://developers.openai.com/api/docs/deprecations
const RETIRING_SPEECH_MODELS = new Set([
    "tts-1", "tts-1-hd", "gpt-4o-mini-tts",
    "gpt-4o-mini-tts-2025-03-20", "gpt-4o-mini-tts-2025-12-15",
]);

function usesRetiringOpenAISpeech(provider: ProviderConfigData): boolean {
    if (provider.provider_type !== "openai") return false;
    // Match OpenAITtsProvider::new: a blank model defaults, a nonblank ID is sent as-is.
    if (!RETIRING_SPEECH_MODELS.has(provider.model?.trim() ? provider.model : "tts-1")) return false;
    try {
        // Speech reads base_url, not the endpoint alias used by other providers.
        const url = new URL(provider.base_url ?? "https://api.openai.com/v1");
        return url.protocol === "https:" && url.host === "api.openai.com";
    } catch {
        return false;
    }
}

interface SpeechModelQuery {
    provider: ProviderConfigData;
    loading: boolean;
    models?: string[];
    error?: string;
}

// The card stays mounted when collapsed. A changed endpoint or key owns a separate catalog.
function useSpeechModels(provider: ProviderConfigData) {
    const [query, setQuery] = useState<SpeechModelQuery>();
    const owner = query?.provider;
    const current = owner && owner.provider_type === provider.provider_type
        && owner.base_url === provider.base_url && owner.endpoint === provider.endpoint
        && owner.api_key === provider.api_key && owner.api_key_env === provider.api_key_env
        ? query : undefined;

    const fetchModels = async () => {
        const request = { provider, loading: true };
        setQuery(request);
        const finish = (result: { models: string[] } | { error: string }) => {
            setQuery(previous => previous === request ? { provider, loading: false, ...result } : previous);
        };
        try {
            finish({ models: await listOpenAITtsModels(provider) });
        } catch (error) {
            finish({ error: getKokoroErrorMessage(error) });
        }
    };
    return { query: current, fetchModels };
}

function useGptSovitsModels(provider: ProviderConfigData) {
    const path = provider.provider_type === "gpt_sovits" && typeof provider.extra?.install_path === "string"
        ? provider.extra.install_path.trim() : "";
    const initialPath = useRef(path);
    const latestScan = useRef(0);
    const [scan, setScan] = useState<{ path: string; models: GptSovitsModels }>();

    const scanModels = async (directory: string) => {
        const request = ++latestScan.current;
        if (directory) {
            try {
                const models = await listGptSovitsModels(directory);
                if (request === latestScan.current) setScan({ path: directory, models });
                return;
            } catch (error) {
                if (request !== latestScan.current) return;
                console.warn("[TTS] Failed to scan GPT-SoVITS models:", error);
            }
        }
        setScan(undefined);
    };

    // Scan a saved directory on mount. Further scans require the explicit button.
    useEffect(() => {
        if (initialPath.current) void scanModels(initialPath.current);
        return () => { latestScan.current++; };
    }, []);
    return { models: scan?.path === path ? scan.models : undefined, onScan: () => scanModels(path) };
}

function ProviderVoiceField({ provider, voices, activeVoice, onUpdate }: Pick<TtsProviderCardProps,
    "provider" | "voices" | "activeVoice" | "onUpdate">) {
    const { t } = useTranslation();
    const providerVoices = voices.filter(v => v.provider_id === provider.id);
    return (
        <div>
            <label className={labelClasses}>
                {t("settings.tts.active_settings.voice")}
                {activeVoice && (
                    <span className="ml-1.5 text-[10px] text-[var(--color-accent)] uppercase tracking-wider">
                        {t("settings.tts.manage_providers.active")}
                    </span>
                )}
            </label>
            {providerVoices.length > 0 ? (
                <Select
                    value={activeVoice
                        ? stripTtsProviderVoiceId(provider.id, activeVoice.value)
                        : provider.default_voice || ""}
                    onChange={activeVoice?.onChange ?? (voice => onUpdate({ default_voice: voice }))}
                    options={getTtsVoiceOptions(provider.provider_type, providerVoices)}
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
}

export function TtsProviderCard({
    provider, expanded, onToggle, onRemove, onUpdate, voices, activeVoice,
}: TtsProviderCardProps) {
    const { t } = useTranslation();
    const { query, fetchModels } = useSpeechModels(provider);
    const sovits = useGptSovitsModels(provider);
    const isOpenAI = provider.provider_type === "openai" || provider.provider_type === "openai_realtime";

    const setExtra = (key: string, value: string | number | boolean | undefined) => {
        const extra = { ...provider.extra };
        if (value === undefined) delete extra[key];
        else extra[key] = value;
        onUpdate({ extra });
    };

    return (
        <motion.div
            layout
            className={clsx(
                "rounded-lg border overflow-hidden transition-all",
                expanded
                    ? "border-[var(--color-accent)] bg-[var(--color-bg-elevated)]"
                    : "border-[var(--color-border)] bg-black/20"
            )}
        >
            {/* Provider Header */}
            <div className="flex items-center justify-between p-3">
                <div className="flex items-center gap-3">
                    <SettingsSwitch
                        checked={provider.enabled}
                        label={provider.id}
                        onClick={() => onUpdate({ enabled: !provider.enabled })}
                    />
                    <span className={clsx(
                        "text-sm font-heading font-bold uppercase",
                        expanded ? "text-[var(--color-accent)]" : "text-[var(--color-text-primary)]"
                    )}>
                        {templateDisplayLabel(provider)}
                    </span>
                </div>
                <div className="flex items-center gap-2">
                    <button
                        onClick={onToggle}
                        className="p-1.5 rounded hover:bg-white/5 text-[var(--color-text-secondary)]"
                    >
                        {expanded ? t("settings.tts.manage_providers.done") : t("settings.tts.manage_providers.edit")}
                    </button>
                    {provider.id !== "browser" && (
                        <button
                            onClick={onRemove}
                            className="p-1.5 rounded hover:bg-red-500/20 text-[var(--color-text-muted)] hover:text-red-400"
                        >
                            <Trash2 size={14} />
                        </button>
                    )}
                </div>
            </div>

            {(expanded || activeVoice) && usesRetiringOpenAISpeech(provider) && (
                <p className="px-3 pb-3 text-xs text-[var(--color-text-secondary)]">
                    {t("settings.tts.fields.openai_speech_retirement")}
                </p>
            )}

            {/* Edit Form */}
            <AnimatePresence>
                {expanded && (
                    <motion.div
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: "auto", opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        className="border-t border-[var(--color-border)] p-4 space-y-3 bg-black/20"
                    >
                        {provider.provider_type === "template_wav" && (
                            <TemplateTtsConnectionFields provider={provider} onUpdate={onUpdate} />
                        )}

                        {/* Common API Key Field */}
                        {(isOpenAI || provider.provider_type === "azure" || provider.provider_type === "elevenlabs") && (
                            <div>
                                <label className={labelClasses}>{t("settings.tts.fields.api_key")}</label>
                                <input
                                    type="password"
                                    value={provider.api_key || ""}
                                    onChange={e => onUpdate({ api_key: e.target.value })}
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
                        {(isOpenAI || provider.provider_type === "headtts" || provider.provider_type === "local_vits" || provider.provider_type === "gpt_sovits") && (
                            <div>
                                <label className={labelClasses}>
                                    {(provider.provider_type.includes("local") || provider.provider_type === "gpt_sovits") ? t("settings.tts.fields.server_url") : t("settings.tts.fields.base_url")}
                                </label>
                                <input
                                    type="text"
                                    value={provider.base_url || provider.endpoint || ""}
                                    onChange={e => onUpdate({ base_url: e.target.value })}
                                    placeholder={
                                        provider.provider_type === "headtts" ? "http://127.0.0.1:8882" :
                                        provider.provider_type === "openai_realtime" ? "https://api.openai.com/v1" :
                                            provider.provider_type === "gpt_sovits" ? "http://127.0.0.1:9880" :
                                            provider.provider_type.includes("local") ? "http://127.0.0.1:5000" :
                                                "https://api.openai.com/v1"
                                    }
                                    className={clsx(inputClasses, "font-mono text-xs")}
                                />
                                {provider.provider_type === "headtts" && (
                                    <p className="text-xs text-[var(--color-text-muted)] mt-1">{t("settings.tts.fields.headtts_hint")}</p>
                                )}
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

                        {provider.provider_type === "gpt_sovits" && (
                            <GptSovitsFields providerId={provider.id} extra={provider.extra} setExtra={setExtra} {...sovits} />
                        )}
                        {provider.provider_type === "omnivoice" && (
                            <OmniVoiceFields extra={provider.extra} setExtra={setExtra} />
                        )}

                        {/* Model */}
                        {(isOpenAI || provider.provider_type === "azure") && (
                            <div>
                                <label className={labelClasses}>{t("settings.tts.fields.model_id")}</label>
                                <div className="flex items-center gap-2">
                                    <input
                                        type="text"
                                        list={provider.provider_type === "azure" ? undefined : `tts-models-${provider.id}`}
                                        value={provider.model || ""}
                                        onChange={e => onUpdate({ model: e.target.value })}
                                        placeholder={provider.provider_type === "openai_realtime" ? "gpt-realtime-2.1-mini" : "tts-1"}
                                        className={clsx(inputClasses, "font-mono text-xs flex-1")}
                                    />
                                    {provider.provider_type !== "azure" && (
                                        <>
                                            <datalist id={`tts-models-${provider.id}`}>
                                                {(query?.models ?? []).map(model => (
                                                    <option key={model} value={model} />
                                                ))}
                                            </datalist>
                                            <button
                                                type="button"
                                                onClick={fetchModels}
                                                disabled={query?.loading}
                                                aria-label={t("settings.tts.fields.fetch_models")}
                                                title={t("settings.tts.fields.fetch_models")}
                                                className="p-2 rounded border border-[var(--color-border)] text-[var(--color-text-secondary)] hover:text-[var(--color-accent)] disabled:opacity-50"
                                            >
                                                <RefreshCw size={14} className={query?.loading ? "animate-spin" : ""} />
                                            </button>
                                        </>
                                    )}
                                </div>
                                {provider.provider_type !== "azure" && (
                                    <>
                                        <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
                                            {t("settings.tts.fields.model_list_hint")}
                                        </p>
                                        {query?.error && (
                                            <p role="alert" className="text-[10px] text-[var(--color-error)] mt-1">
                                                {query?.error}
                                            </p>
                                        )}
                                    </>
                                )}
                            </div>
                        )}

                        {(isOpenAI || provider.provider_type === "edge_tts") && (
                            <ProviderVoiceField provider={provider} voices={voices} activeVoice={activeVoice} onUpdate={onUpdate} />
                        )}

                        {provider.provider_type === "openai_realtime" && (
                            <div>
                                <label className={labelClasses}>{t("settings.tts.fields.reading_style")}</label>
                                <textarea
                                    value={typeof provider.extra?.instructions === "string" ? provider.extra.instructions : ""}
                                    onChange={e => setExtra("instructions", e.target.value || undefined)}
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
                                    onChange={e => onUpdate({ model_path: e.target.value })}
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
    );
}
