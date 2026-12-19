// pattern: Imperative Shell
import { useEffect, useRef, useState } from "react";
import { connectionHint, uniqueModels, validEndpoint } from "@/features/onboarding/connection-feedback";
import { clsx } from "clsx";
import { Check, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { discoverProviderModels, providerToSetup } from "@/features/onboarding/provider-setup";
import {
  getCodexRuntimeStatus, getLlamaCppStatus, listAnthropicModels,
  listCodexRuntimeModels, type CodexRuntimeInfo, type LlmProviderConfig,
} from "@/lib/kokoro-bridge";
import { inputClasses, labelClasses } from "../../styles/settings-primitives";

const LLAMA_CPP_CURRENT_MODEL_KEY = "llama_cpp_current_model";
const LLAMA_CPP_CONTEXT_LENGTH_KEY = "llama_cpp_context_length";

function getProviderExtraString(provider: LlmProviderConfig, key: string): string | undefined {
  const value = provider.extra?.[key];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function getProviderExtraNumber(provider: LlmProviderConfig, key: string): number | undefined {
  const value = provider.extra?.[key];
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function CodexRuntimeStatus() {
  const { t } = useTranslation();
  const [codexRuntimeInfo, setCodexRuntimeInfo] = useState<CodexRuntimeInfo | null>(null);
  useEffect(() => {
    let active = true;
    getCodexRuntimeStatus()
      .then(info => { if (active) setCodexRuntimeInfo(info); })
      .catch(() => {
        if (active) setCodexRuntimeInfo({ status: "error", binary: "codex", version: null });
      });
    return () => { active = false; };
  }, []);

  const codexRuntimeStatusLabel = !codexRuntimeInfo
    ? t("settings.api.codex_runtime.checking", { defaultValue: "Checking" })
    : t(`settings.api.codex_runtime.${codexRuntimeInfo.status}`, {
        defaultValue: codexRuntimeInfo.status,
      });
  return (
    <div className="rounded-lg border border-[var(--color-accent)]/40 bg-[var(--color-accent)]/5 px-3 py-3 space-y-2">
      <div className="flex items-center justify-between gap-3">
        <div>
          <div className="text-xs font-medium text-[var(--color-text-main)]">
            {t("settings.api.codex_runtime.title", { defaultValue: "Codex Runtime" })}{" "}
            <span className="text-[10px] text-[var(--color-accent)]">
              — {t("settings.api.codex_runtime.experimental", { defaultValue: "Experimental" })}
            </span>
          </div>
          <div className="text-[10px] text-[var(--color-text-muted)] mt-1">
            {t("settings.api.codex_runtime.managed_description", {
              defaultValue: "Authentication and provider configuration are managed by Codex.",
            })}
          </div>
        </div>
        <span className={clsx(
          "text-[10px] uppercase tracking-wider",
          codexRuntimeInfo?.status === "available" ? "text-emerald-300" : "text-[var(--color-text-muted)]",
        )}>
          {codexRuntimeStatusLabel}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] text-[var(--color-text-muted)]">
        <span>{t("settings.api.codex_runtime.binary", { defaultValue: "Binary" })}</span>
        <code className="text-[var(--color-text-main)] truncate">{codexRuntimeInfo?.binary ?? "codex"}</code>
        <span>{t("settings.api.codex_runtime.authentication", { defaultValue: "Authentication" })}</span>
        <span className="text-[var(--color-text-main)]">{t("settings.api.codex_runtime.managed_by_codex", { defaultValue: "Managed by Codex" })}</span>
        <span>{t("settings.api.codex_runtime.provider", { defaultValue: "Provider" })}</span>
        <span className="text-[var(--color-text-main)]">{t("settings.api.codex_runtime.managed_by_codex", { defaultValue: "Managed by Codex" })}</span>
      </div>
      <p className="text-[9px] text-[var(--color-text-muted)]">
        {t("settings.api.codex_runtime.privacy", {
          defaultValue: "Kokoro does not read or store Codex credentials. Requests use a read-only, ephemeral Codex app-server thread.",
        })}
      </p>
    </div>
  );
}

async function fetchProviderModels(provider: LlmProviderConfig): Promise<{
  models: string[];
  updates?: Partial<LlmProviderConfig>;
}> {
  switch (provider.provider_type) {
    case "codex_runtime":
      return { models: await listCodexRuntimeModels() };
    case "anthropic":
      return { models: await listAnthropicModels(provider.base_url || "https://api.anthropic.com/v1", provider.api_key || "") };
    case "llama_cpp": {
      const status = await getLlamaCppStatus(provider.base_url || "http://127.0.0.1:8080");
      const extra = { ...provider.extra };
      if (status.current_model) extra[LLAMA_CPP_CURRENT_MODEL_KEY] = status.current_model;
      if (typeof status.context_length === "number") extra[LLAMA_CPP_CONTEXT_LENGTH_KEY] = status.context_length;
      return {
        models: status.available_models,
        updates: { model: status.current_model || status.available_models[0] || provider.model || "", extra },
      };
    }
    default:
      return { models: await discoverProviderModels(providerToSetup(provider)) };
  }
}

interface LlmProviderEditorProps {
  activeProvider: LlmProviderConfig;
  onChange: (updates: Partial<LlmProviderConfig>) => void;
  onError: (message: string | null) => void;
}

export function LlmProviderEditor({ activeProvider, onChange: updateActiveProvider, onError }: LlmProviderEditorProps) {
  const { t } = useTranslation();
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [isLoadingModels, setIsLoadingModels] = useState(false);
  const discovery = useRef(0);

  // Changes of provider or endpoint invalidate a lookup, including a switch away and back.
  useEffect(() => {
    setAvailableModels([]);
    setIsLoadingModels(false);
    return () => { discovery.current++; };
  }, [activeProvider.id, activeProvider.provider_type, activeProvider.base_url, activeProvider.api_key]);

  async function handleFetchModels() {
    if (activeProvider.provider_type !== "codex_runtime" && activeProvider.base_url?.trim() && !validEndpoint(activeProvider.base_url)) {
      onError(t("connectionHelp.address"));
      return;
    }
    const request = ++discovery.current;
    setIsLoadingModels(true);
    onError(null);
    try {
      const result = await fetchProviderModels(activeProvider);
      if (request !== discovery.current) return;
      const choices = uniqueModels(result.models);
      setAvailableModels(choices);
      if (!choices.length && !result.updates) onError(t("connectionHelp.empty"));
      if (result.updates) updateActiveProvider(result.updates);
    } catch (error) {
      const hint = connectionHint(error);
      if (request === discovery.current) onError(hint ? t(`connectionHelp.${hint}`) : t("onboarding.workflow.errors.model_discovery"));
    } finally {
      if (request === discovery.current) setIsLoadingModels(false);
    }
  }

  const isOllama = activeProvider.provider_type === "ollama";
  const isAnthropic = activeProvider.provider_type === "anthropic";
  const isLlamaCpp = activeProvider.provider_type === "llama_cpp";
  const isOpenAIResponses = activeProvider.provider_type === "openai_responses";
  const isCodexRuntime = activeProvider.provider_type === "codex_runtime";
  const showApiKey = activeProvider.provider_type === "openai" || isOpenAIResponses || isAnthropic;
  const configuredContextLength = getProviderExtraNumber(activeProvider, LLAMA_CPP_CONTEXT_LENGTH_KEY);
  const detectedCurrentModel = getProviderExtraString(activeProvider, LLAMA_CPP_CURRENT_MODEL_KEY);
  const modelFetchDisabled = isLoadingModels || (showApiKey && !activeProvider.api_key);

  return (
    <>
      {isCodexRuntime && <div className="settings-wide"><CodexRuntimeStatus /></div>}
      {/* Provider ID */}
      <div>
        <label className={labelClasses}>
          {t("settings.api.provider_id_label", { defaultValue: "Provider ID" })}
        </label>
        <input
          type="text"
          value={activeProvider.id || ""}
          onChange={(e) => {
            const newId = e.target.value.trim();
            if (!newId) return;
            updateActiveProvider({ id: newId });
          }}
          placeholder="e.g., comiai, xianyu-opus"
          className={clsx(inputClasses, "font-mono")}
        />
        <p className="text-[9px] text-[var(--color-text-muted)] mt-1">
          {t("settings.api.provider_id_hint", {
            defaultValue: "Unique identifier for this provider (used in system LLM selection)",
          })}
        </p>
      </div>

      {/* API Key (cloud providers) */}
      {showApiKey && (
        <div>
          <label className={labelClasses}>{t("settings.api.api_key")}</label>
          <input
            autoComplete="off"
            type="password"
            value={activeProvider.api_key || ""}
            onChange={(e) => updateActiveProvider({ api_key: e.target.value })}
            placeholder={isAnthropic ? "sk-ant-..." : "sk-..."}
            className={clsx(inputClasses, "font-mono")}
          />
          {activeProvider.api_key_env && (
            <p className="text-[9px] text-[var(--color-text-muted)] mt-1">
              {t("settings.api.fallback_env")} <code className="text-[var(--color-accent)]">{activeProvider.api_key_env}</code>
            </p>
          )}
        </div>
      )}

      {/* Base URL */}
      {!isCodexRuntime && <div className="settings-wide">
        <label className={labelClasses}>
          {isOllama
            ? t("settings.api.ollama_url")
            : isLlamaCpp
              ? t("settings.api.llama_cpp_url", { defaultValue: "llama.cpp Server URL" })
              : t("settings.api.endpoint_url")}
        </label>
        <input
          type="url"
          value={activeProvider.base_url || ""}
          onChange={(e) => updateActiveProvider({ base_url: e.target.value })}
          placeholder={
            isOllama
              ? "http://localhost:11434"
              : isLlamaCpp
                ? "http://127.0.0.1:8080"
                : isAnthropic
                  ? "https://api.anthropic.com/v1"
                  : "https://api.openai.com/v1"
          }
          className={clsx(inputClasses, "font-mono")}
        />
      </div>}

      {/* Model */}
      <div className="settings-wide">
        <div className="flex justify-between items-center mb-2">
          <label className={labelClasses.replace("mb-2", "mb-0")}>
            {isCodexRuntime
              ? t("settings.api.codex_runtime.model_override", { defaultValue: "Model override (optional)" })
              : t("settings.api.model_label")}
          </label>
          <button
            onClick={handleFetchModels}
            disabled={modelFetchDisabled}
            className="text-[10px] uppercase tracking-wider text-[var(--color-accent)] hover:underline disabled:opacity-50 flex items-center gap-1"
          >
            <RefreshCw size={10} className={isLoadingModels ? "animate-spin" : ""} />
            {isLoadingModels ? t("settings.api.fetching") : t("settings.api.fetch_models")}
          </button>
        </div>
        <div className="relative">
          <input
            type="text"
            value={activeProvider.model || ""}
            onChange={(e) => updateActiveProvider({ model: e.target.value })}
            placeholder={
              isOllama
                ? "llama3"
                : isLlamaCpp
                  ? "Qwen2.5-7B-Instruct"
                  : isAnthropic
                    ? "claude-sonnet-4-20250514"
                    : isOpenAIResponses
                      ? "gpt-4o"
                      : isCodexRuntime
                        ? t("settings.api.codex_runtime.model_placeholder", { defaultValue: "Use Codex configuration" })
                      : "gpt-4"
            }
            list="model-list"
            className={clsx(inputClasses, "font-mono")}
          />
          <datalist id="model-list">
            {availableModels.map(model => (
              <option key={model} value={model} />
            ))}
          </datalist>
        </div>
        {isCodexRuntime && availableModels.length > 0 && (
          <div className="mt-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)]/40 px-2.5 py-2">
            <div className="mb-1.5 text-[9px] uppercase tracking-wider text-[var(--color-text-muted)]">
              {t("settings.api.codex_runtime.available_models", { defaultValue: "Available models" })}
              <span className="ml-1 opacity-70">({availableModels.length})</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {availableModels.map((model) => (
                <button
                  key={model}
                  type="button"
                  onClick={() => updateActiveProvider({ model })}
                  className={clsx(
                    "rounded-md border px-2 py-1 text-[10px] font-mono transition-colors",
                    activeProvider.model === model
                      ? "border-[var(--color-accent)] bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                      : "border-[var(--color-border)] text-[var(--color-text-muted)] hover:border-[var(--color-accent)] hover:text-[var(--color-text-main)]",
                  )}
                >
                  {model}
                  {activeProvider.model === model && <Check size={10} className="ml-1 inline" />}
                </button>
              ))}
            </div>
          </div>
        )}
        {isOpenAIResponses && !activeProvider.api_key && activeProvider.api_key_env && (
          <p className="text-[9px] text-[var(--color-text-muted)] mt-1">
            {t("settings.api.responses_env_model_hint")}
          </p>
        )}
      </div>

      {isLlamaCpp && (
        <>
          <div>
            <label className={labelClasses}>
              {t("settings.api.current_model_label", { defaultValue: "Current Model" })}
            </label>
            <div className={clsx(inputClasses, "font-mono text-[var(--color-text-main)]")}>
              {detectedCurrentModel || t("settings.api.current_model_empty", { defaultValue: "Not detected yet" })}
            </div>
            <p className="text-[9px] text-[var(--color-text-muted)] mt-1">
              {t("settings.api.current_model_hint", { defaultValue: "Fetched from the active llama.cpp server." })}
            </p>
          </div>

          <div>
            <label className={labelClasses}>
              {t("settings.api.context_length_label", { defaultValue: "Context Length" })}
            </label>
            <input
              type="number"
              min={256}
              step={256}
              value={configuredContextLength ?? ""}
              onChange={(e) => {
                const value = e.target.value.trim();
                const extra = { ...activeProvider.extra };
                if (value) extra[LLAMA_CPP_CONTEXT_LENGTH_KEY] = Number(value);
                else delete extra[LLAMA_CPP_CONTEXT_LENGTH_KEY];
                updateActiveProvider({ extra });
              }}
              placeholder="16384"
              className={clsx(inputClasses, "font-mono [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none")}
            />
            <p className="text-[9px] text-[var(--color-text-muted)] mt-1">
              {t("settings.api.context_length_hint", {
                defaultValue: 'You can enter it manually or use "Fetch Available" to read it from llama.cpp.',
              })}
            </p>
          </div>
        </>
      )}
    </>
  );
}
