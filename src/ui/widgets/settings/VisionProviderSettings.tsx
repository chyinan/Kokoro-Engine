import { useEffect, useState, useSyncExternalStore } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { AlertTriangle, Cpu, KeyRound, MonitorSmartphone, Server } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Select } from "@/components/ui/select";
import { formatBytes } from "@/lib/utils";
import { pullOllamaModel, getKokoroErrorMessage, getLlamaCppStatus, listAnthropicModels, listOllamaModels, type VisionConfig } from "@/lib/kokoro-bridge";

interface VisionProviderSettingsProps {
    config: VisionConfig;
    update: (patch: Partial<VisionConfig>) => void;
}

const inputClasses = "w-full px-3 py-2 rounded-lg text-sm bg-[var(--color-bg-surface)] border border-[var(--color-border)] text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-accent)] transition-colors";

function providerDefaults(provider: string) {
    switch (provider) {
        case "ollama": return { vlm_base_url: "http://localhost:11434/v1", vlm_model: "minicpm-v" };
        case "llama_cpp": return { vlm_base_url: "http://127.0.0.1:8080", vlm_model: "minicpm-v" };
        case "anthropic": return { vlm_base_url: "https://api.anthropic.com/v1", vlm_model: "claude-sonnet-4-20250514" };
        case "llm": return { vlm_base_url: null, vlm_model: "" };
        default: return { vlm_base_url: "https://api.openai.com/v1", vlm_model: "gpt-4o" };
    }
}

async function discoverModels(provider: string, baseUrl: string, apiKey: string): Promise<string[]> {
    if (provider === "ollama") return (await listOllamaModels(baseUrl)).map(model => model.name);
    if (provider === "llama_cpp") {
        const status = await getLlamaCppStatus(baseUrl);
        const models = new Set(status.available_models);
        if (status.current_model) models.add(status.current_model);
        return [...models];
    }
    if (provider === "anthropic" && apiKey) return listAnthropicModels(baseUrl, apiKey);
    return [];
}

// Keep the transfer attached when Settings closes or another provider is selected.
type Pull = { base: string; model: string; completed: number; total: number; error?: string };
let currentPull: Pull | null = null;
const subscribers = new Set<() => void>();
function observePull(listener: () => void) {
    subscribers.add(listener);
    return () => { subscribers.delete(listener); };
}
function publishPull(value: Pull | null) {
    currentPull = value;
    subscribers.forEach(listener => listener());
}
async function installModel(base: string, model: string) {
    if (currentPull && !currentPull.error) return;
    const start = { base, model, completed: 0, total: 0 };
    publishPull(start);
    try {
        await pullOllamaModel(base, model, ({ completed, total }) => publishPull({ base, model, completed, total }));
        publishPull(null);
    } catch (error) {
        publishPull({ ...start, error: getKokoroErrorMessage(error) || "Ollama" });
    }
}

function localOllama(base: string) {
    try {
        const url = new URL(base);
        return ["http:", "https:"].includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
            && ["/", "/v1", "/v1/"].includes(url.pathname) && !url.search && !url.hash && !url.username && !url.password;
    } catch { return false; }
}

function modelKey(name: string) {
    return name.trim().toLowerCase().replace(/:latest$/, "");
}

function useProviderModels({ vlm_provider: provider, vlm_base_url: baseUrl, vlm_api_key: apiKey }: VisionConfig) {
    const [models, setModels] = useState<string[]>([]);
    const [reachable, setReachable] = useState(true);
    const [loaded, setLoaded] = useState(false);
    const pull = useSyncExternalStore(observePull, () => currentPull);
    const installing = provider === "ollama" && pull !== null && pull.base === baseUrl && !pull.error;

    useEffect(() => {
        if (installing) {
            setLoaded(false);
            return;
        }
        setLoaded(false);
        setModels([]);
        setReachable(true);
        if (!baseUrl || provider === "llm" || provider === "openai" || (provider === "anthropic" && !apiKey)) return;

        let cancelled = false;
        const timer = window.setTimeout(async () => {
            try {
                const detected = await discoverModels(provider, baseUrl, apiKey ?? "");
                if (!cancelled) {
                    setModels(detected);
                    setLoaded(true);
                }
            } catch {
                if (!cancelled) setReachable(false);
            }
        }, 300);

        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, [provider, baseUrl, apiKey, installing]);

    return { models, reachable, loaded, pull };
}

export function VisionProviderSettings({ config, update }: VisionProviderSettingsProps) {
    const { t } = useTranslation();
    const { models: detectedModels, reachable: providerReachable, loaded, pull } = useProviderModels(config);
    const defaults = providerDefaults(config.vlm_provider);
    const isOllamaProvider = config.vlm_provider === "ollama";
    const isLlamaCppProvider = config.vlm_provider === "llama_cpp";
    const isAnthropicProvider = config.vlm_provider === "anthropic";
    const isLlmProvider = config.vlm_provider === "llm";
    const isOnlineProvider = config.vlm_provider === "openai" || isAnthropicProvider;
    // Ollama model names can have a `:latest` suffix.
    const base = config.vlm_base_url ?? "";
    const selectedModel = (config.vlm_model || "").trim();
    const matching = detectedModels.find(model => isOllamaProvider ? modelKey(model) === modelKey(selectedModel) : model === selectedModel);
    const hasMatchingDetectedModel = Boolean(matching);
    const transfer = pull?.base === base && pull.model === selectedModel ? pull : null;
    const showModelWarning = isOllamaProvider && selectedModel && !matching && (loaded || (transfer && !transfer.error));
    const percent = transfer?.total ? Math.min(100, Math.floor(100 * transfer.completed / transfer.total)) : null;

    return (
        <>
            {/* Provider Type */}
            <div className="space-y-2">
                <div className="flex items-center gap-2">
                    <Cpu size={14} strokeWidth={1.5} className="text-[var(--color-text-muted)]" />
                    <label className="text-sm text-[var(--color-text-primary)]">{t("settings.vision.provider.label")}</label>
                </div>
                <Select
                    value={config.vlm_provider}
                    onChange={provider => update({
                        vlm_provider: provider,
                        ...providerDefaults(provider),
                        vlm_api_key: provider === "openai" || provider === "anthropic" ? config.vlm_api_key : null,
                    })}
                    options={[
                        { value: "ollama", label: t("settings.vision.provider.ollama") },
                        { value: "llama_cpp", label: t("settings.vision.provider.llama_cpp") },
                        { value: "openai", label: t("settings.vision.provider.openai") },
                        { value: "anthropic", label: t("settings.vision.provider.anthropic") },
                        { value: "llm", label: t("settings.vision.provider.llm") },
                    ]}
                />
            </div>

            {/* Local provider not reachable warning */}
            <AnimatePresence>
                {(isOllamaProvider || isLlamaCppProvider || isAnthropicProvider) && !providerReachable && (
                    <motion.div
                        initial={{ opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: "auto" }}
                        exit={{ opacity: 0, height: 0 }}
                        className="rounded-lg border border-[var(--color-warning)]/30 bg-[var(--color-warning)]/5 p-3"
                    >
                        <div className="flex items-start gap-2">
                            <AlertTriangle size={14} className="text-[var(--color-warning)] mt-0.5 shrink-0" />
                            <p className="text-xs text-[var(--color-warning)] leading-relaxed">
                                {isOllamaProvider
                                    ? t("settings.vision.ollama.warning")
                                    : isLlamaCppProvider
                                        ? t("settings.vision.llama_cpp.warning")
                                        : t("settings.vision.anthropic.warning")}{" "}
                                <span className="font-mono">{config.vlm_base_url || defaults.vlm_base_url}</span>
                            </p>
                        </div>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* LLM provider info note */}
            {isLlmProvider && (
                <div className="rounded-lg bg-[var(--color-bg-surface)] border border-[var(--color-accent)]/30 p-3">
                    <p className="text-xs text-[var(--color-text-muted)] leading-relaxed">
                        {t("settings.vision.provider.llm_note")}
                    </p>
                </div>
            )}

            {/* Base URL */}
            {!isLlmProvider && (
                <div className="space-y-2">
                    <div className="flex items-center gap-2">
                        <Server size={14} strokeWidth={1.5} className="text-[var(--color-text-muted)]" />
                        <label className="text-sm text-[var(--color-text-primary)]">{t("settings.vision.base_url")}</label>
                    </div>
                    <input
                        type="text"
                        value={config.vlm_base_url || ""}
                        onChange={(e) => update({ vlm_base_url: e.target.value || null })}
                        placeholder={defaults.vlm_base_url ?? ""}
                        className={inputClasses}
                    />
                </div>
            )}

            {/* Model */}
            {!isLlmProvider && (
                <div className="space-y-2">
                    <div className="flex items-center gap-2">
                        <MonitorSmartphone size={14} strokeWidth={1.5} className="text-[var(--color-text-muted)]" />
                        <label className="text-sm text-[var(--color-text-primary)]">{t("settings.vision.model.label")}</label>
                    </div>
                    {detectedModels.length > 0 ? (
                        <Select
                            value={matching ?? config.vlm_model}
                            onChange={(v) => update({ vlm_model: v })}
                            options={[
                                ...detectedModels.map((model) => ({ value: model, label: model })),
                                ...(!hasMatchingDetectedModel && config.vlm_model
                                    ? [{
                                        value: config.vlm_model,
                                        label: isOllamaProvider
                                            ? `${config.vlm_model} ${t("settings.vision.model.not_installed_prefix")}`
                                            : config.vlm_model,
                                    }]
                                    : []),
                            ]}
                        />
                    ) : (
                        <input
                            type="text"
                            value={config.vlm_model}
                            onChange={(e) => update({ vlm_model: e.target.value })}
                            placeholder={defaults.vlm_model}
                            className={inputClasses}
                        />
                    )}
                    <p className="text-xs text-[var(--color-text-muted)]">
                        {config.vlm_provider === "ollama"
                            ? t("settings.vision.model.recommend.ollama")
                            : config.vlm_provider === "llama_cpp"
                                ? t("settings.vision.model.recommend.llama_cpp")
                                : config.vlm_provider === "anthropic"
                                    ? t("settings.vision.model.recommend.anthropic")
                                    : t("settings.vision.model.recommend.openai")}
                    </p>
                </div>
            )}

            {/* ── Model not installed warning ── */}
            <AnimatePresence>
                {showModelWarning && (
                    <motion.div
                        initial={{ opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: "auto" }}
                        exit={{ opacity: 0, height: 0 }}
                        className="rounded-lg border border-[var(--color-warning)]/30 bg-[var(--color-warning)]/5 p-3 space-y-3"
                    >
                        <div className="flex items-start gap-2">
                            <AlertTriangle size={14} className="text-[var(--color-warning)] mt-0.5 shrink-0" />
                            <div className="min-w-0 flex-1 space-y-1">
                                <p className="text-xs text-[var(--color-warning)] font-semibold">
                                    {t("settings.vision.model.install_warning", { model: config.vlm_model })}
                                </p>
                                {!localOllama(base) ? (
                                    <p className="text-xs text-[var(--color-text-muted)]">{t("settings.vision.model.install_desc_manual")}</p>
                                ) : transfer && !transfer.error ? (
                                    <div role="status" className="space-y-2 text-xs">
                                        <div>{percent === null ? t("settings.vision.model.installing", { model: selectedModel }) :
                                            `${t("settings.vision.model.layer")} · ${percent}% · ${formatBytes(transfer.completed)} / ${formatBytes(transfer.total)}`}</div>
                                        <div role="progressbar" aria-label={selectedModel} aria-valuenow={percent ?? undefined}
                                            className="h-1.5 overflow-hidden rounded-full bg-[var(--color-bg-elevated)]">
                                            <div className={`h-full bg-[var(--color-accent)] ${percent === null ? "animate-pulse" : ""}`}
                                                style={{ width: percent === null ? "35%" : `${percent}%` }} />
                                        </div>
                                    </div>
                                ) : (
                                    <>
                                        {transfer?.error && <p role="alert" className="break-words text-xs text-red-400">{transfer.error}</p>}
                                        <button type="button" disabled={Boolean(pull && !pull.error)}
                                            onClick={() => void installModel(base, selectedModel)}
                                            className="rounded-lg bg-[var(--color-accent)] px-3 py-2 text-xs font-semibold text-black disabled:opacity-50">
                                            {t(pull && !pull.error ? "settings.vision.model.installing" : "settings.vision.model.install", { model: pull && !pull.error ? pull.model : selectedModel })}
                                        </button>
                                    </>
                                )}
                            </div>
                        </div>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* API Key (only for online providers) */}
            {isOnlineProvider && (
                <div className="space-y-2">
                    <div className="flex items-center gap-2">
                        <KeyRound size={14} strokeWidth={1.5} className="text-[var(--color-text-muted)]" />
                        <label className="text-sm text-[var(--color-text-primary)]">{t("settings.vision.api_key")}</label>
                    </div>
                    <input
                        type="password"
                        value={config.vlm_api_key || ""}
                        onChange={(e) => update({ vlm_api_key: e.target.value || null })}
                        placeholder={isAnthropicProvider ? "sk-ant-..." : "sk-..."}
                        className={inputClasses}
                    />
                </div>
            )}
        </>
    );
}
