// pattern: Imperative Shell
import { clsx } from "clsx";
import { Plus, Save, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Select } from "@/components/ui/select";
import { createProvider, getProviderTypeLabel, OPENAI_COMPATIBLE_PRESETS } from "@/features/onboarding/provider-setup";
import { getKokoroErrorMessage, saveLlmConfig, type LlmConfig } from "@/lib/kokoro-bridge";
import { labelClasses } from "../../styles/settings-primitives";
import {
  applyProviderPreset, availableProviders, matchingPreset, normalizeSelectedProviders, snapshotProviderPreset,
} from "./llm-provider-config";

function getProviderLocationLabel(providerType: string): "cloud" | "local" | "runtime" {
  if (providerType === "codex_runtime") return "runtime";
  return providerType === "openai"
    || providerType === "openai_responses"
    || providerType === "anthropic"
    ? "cloud"
    : "local";
}

interface LlmProviderSelectionProps {
  config: LlmConfig;
  selectedPresetId: string;
  onSelectPreset: (id: string) => void;
  onChange: (config: LlmConfig) => void;
  onError: (message: string) => void;
}

export function LlmProviderSelection({
  config, selectedPresetId, onSelectPreset, onChange, onError,
}: LlmProviderSelectionProps) {
  const { t } = useTranslation();
  const currentPreset = selectedPresetId ? undefined : matchingPreset(config);
  const presets = config.presets ?? [];
  const selected = presets.find(preset => preset.id === selectedPresetId);

  function chooseEndpoint(preset: typeof OPENAI_COMPATIBLE_PRESETS[number]) {
    const providers = availableProviders(config);
    const existing = providers.find(item => item.provider_type === preset.providerType
      && item.base_url?.trim().replace(/\/+$/, "") === preset.baseUrl);
    if (existing) {
      onChange(normalizeSelectedProviders({ ...config, providers, active_provider: existing.id }));
      return;
    }
    let id = preset.id;
    for (let n = 2; providers.some(item => item.id === id); n++) id = preset.id + "-" + n;
    const provider = {
      ...createProvider(preset.providerType, providers), id,
      base_url: preset.baseUrl, model: preset.model,
      api_key_env: preset.id === "openai" ? "OPENAI_API_KEY" : undefined,
    };
    onChange({ ...config, providers: [...providers, provider], active_provider: id });
  }

  function providerLabel(type: string) {
    if (type === "openai_responses") return t("settings.api.provider_types.openai_responses");
    if (type === "codex_runtime") return t("settings.api.provider_types.codex_runtime", { defaultValue: "Codex Runtime" });
    return getProviderTypeLabel(type);
  }

  function savePresetChange(updated: LlmConfig) {
    onChange(updated);
    saveLlmConfig(updated).catch(error => onError(getKokoroErrorMessage(error)));
  }

  function handleSavePreset() {
    const name = window.prompt(t("settings.api.preset.name_prompt"), selected?.name ?? "");
    if (!name) return;
    const normalized = normalizeSelectedProviders(config);
    const preset = snapshotProviderPreset(normalized, selected?.id ?? crypto.randomUUID(), name);
    onSelectPreset(preset.id);
    savePresetChange({
      ...normalized,
      presets: selected ? presets.map(item => item === selected ? preset : item) : [...presets, preset],
    });
  }

  function handleLoadPreset(id: string) {
    onSelectPreset(id);
    const preset = presets.find(item => item.id === id);
    if (id && preset) savePresetChange(applyProviderPreset(config, preset));
  }

  function handleDeletePreset() {
    if (!selected || !window.confirm(`${t("settings.api.preset.delete")} "${selected.name}"?`)) return;
    onSelectPreset("");
    savePresetChange({ ...config, presets: presets.filter(preset => preset.id !== selected.id) });
  }

  return (
    <>
      <div className="settings-presets">
        <div>
          <label className={labelClasses}>{t("settings.api.preset.label")}</label>
          <div className="flex gap-2">
            <Select
              value={selectedPresetId}
              onChange={handleLoadPreset}
              options={[
                { value: "", label: currentPreset?.name ?? t("settings.api.preset.current") },
                ...presets.map(preset => ({ value: preset.id, label: preset.name })),
              ]}
              className="flex-1"
            />
            <button
              onClick={handleSavePreset}
              className="px-3 py-1.5 text-xs rounded-lg border border-[var(--color-accent)] text-[var(--color-accent)] hover:bg-[var(--color-accent)]/10 transition-all flex items-center gap-1"
              title={t("settings.api.preset.save")}
            >
              <Save size={12} />
            </button>
            <button
              onClick={handleDeletePreset}
              disabled={!selectedPresetId}
              className="px-3 py-1.5 text-xs rounded-lg border border-[var(--color-border)] text-[var(--color-text-muted)] hover:border-red-400 hover:text-red-400 disabled:opacity-30 disabled:pointer-events-none transition-all flex items-center gap-1"
              title={t("settings.api.preset.delete")}
            >
              <Trash2 size={12} />
            </button>
          </div>
        </div>

        <div>
          <div className={labelClasses}>{t("onboarding.workflow.provider.preset")}</div>
          <div className="flex flex-wrap gap-2">
            {OPENAI_COMPATIBLE_PRESETS.map(preset =>
              <button type="button" key={preset.id} onClick={() => chooseEndpoint(preset)}
                className="rounded-md border border-[var(--color-border)] px-2.5 py-1.5 text-xs hover:border-[var(--color-accent)]">
                {preset.label}
              </button>)}
          </div>
        </div>
      </div>

      {/* Provider Selector */}
      <div>
        <label className={labelClasses}>{t("settings.api.provider_label")}</label>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {config.providers.map(provider => (
            <div key={provider.id} className="relative min-w-0 group/card">
              <button
                onClick={() => onChange(normalizeSelectedProviders({ ...config, active_provider: provider.id }))}
                className={clsx(
                  "w-full px-3 py-2 text-xs rounded-lg border transition-all",
                  config.active_provider === provider.id
                    ? "border-[var(--color-accent)] bg-[var(--color-accent)]/10 text-[var(--color-accent)]"
                    : "border-[var(--color-border)] text-[var(--color-text-muted)] hover:border-[var(--color-text-muted)]"
                )}
              >
                <div className="truncate font-medium capitalize">{provider.id}</div>
                <div className="text-[8px] leading-tight whitespace-nowrap opacity-70 mt-0.5 overflow-hidden">
                  {t(`settings.api.provider_locations.${getProviderLocationLabel(provider.provider_type)}`, {
                    defaultValue: getProviderLocationLabel(provider.provider_type),
                  })} · {providerLabel(provider.provider_type)}
                </div>
              </button>
              {config.providers.length > 1 && (
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    const remaining = config.providers.filter(item => item.id !== provider.id);
                    const newActive = config.active_provider === provider.id
                      ? remaining[0]?.id ?? ""
                      : config.active_provider;
                    const newSystemProvider = config.system_provider === provider.id
                      ? undefined
                      : config.system_provider;
                    onChange(normalizeSelectedProviders({
                      ...config,
                      providers: remaining,
                      active_provider: newActive,
                      system_provider: newSystemProvider,
                    }));
                  }}
                  className="absolute top-1 right-2 text-[var(--color-text-muted)] hover:text-red-400 opacity-0 group-hover/card:opacity-100 transition-opacity"
                  title={t("common.actions.delete")}
                >
                  <svg width="6" height="6" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <line x1="1" y1="1" x2="7" y2="7"/>
                    <line x1="7" y1="1" x2="1" y2="7"/>
                  </svg>
                </button>
              )}
            </div>
          ))}
        </div>
        <div className="flex flex-wrap gap-2 mt-2">
          {(["openai", "openai_responses", "anthropic", "ollama", "llama_cpp", "codex_runtime"] as const).map((providerType) => (
            <button
              key={providerType}
              onClick={() => {
                const provider = createProvider(providerType, config.providers);
                onChange(normalizeSelectedProviders({
                  ...config,
                  providers: [...config.providers, provider],
                  active_provider: provider.id,
                }));
              }}
              className="px-3 py-1.5 text-[10px] rounded-lg border border-[var(--color-border)] text-[var(--color-text-muted)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] transition-all flex items-center gap-1"
            >
              <Plus size={10} />
              {providerLabel(providerType)}
            </button>
          ))}
        </div>
      </div>
    </>
  );
}
