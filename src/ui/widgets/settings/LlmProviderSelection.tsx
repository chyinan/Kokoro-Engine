// pattern: Imperative Shell
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { clsx } from "clsx";
import { ChevronDown, Plus, Save, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Select } from "@/components/ui/select";
import { createProvider, getProviderTypeLabel, QUICK_PROVIDER_PRESETS } from "@/features/onboarding/provider-setup";
import { getKokoroErrorMessage, saveLlmConfig, type LlmConfig, type LlmProviderConfig } from "@/lib/kokoro-bridge";
import { providerIdentityIssue } from "@/features/onboarding/provider-identity";
import { labelClasses } from "../../styles/settings-primitives";
import { useActionDialog } from "../ActionDialog";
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
  repairingIdentity?: boolean;
  selectedPresetId: string;
  onSelectPreset: (id: string) => void;
  onChange: (config: LlmConfig) => void;
  onError: (message: string) => void;
}

export function LlmProviderSelection({
  config, repairingIdentity = false, selectedPresetId, onSelectPreset, onChange, onError,
}: LlmProviderSelectionProps) {
  const { t, i18n } = useTranslation();
  const noProviders = config.providers.length === 0;
  const malformedIdentity = providerIdentityIssue(config);
  const repairing = repairingIdentity || !!malformedIdentity;
  const [addOpen, setAddOpen] = useState(noProviders);
  const [presetsOpen, setPresetsOpen] = useState(false);
  const addId = useId();
  const presetsId = useId();
  const addTrigger = useRef<HTMLButtonElement>(null);
  const presetSaveTrigger = useRef<HTMLButtonElement>(null);
  const { ask, dialog } = useActionDialog();
  const [presetWriting, setPresetWriting] = useState(false);
  const presetInFlight = useRef(false);
  const latest = useRef({ config, selectedPresetId });

  useEffect(() => setAddOpen(noProviders), [noProviders]);
  useLayoutEffect(() => { latest.current = { config, selectedPresetId }; }, [config, selectedPresetId]);

  const currentPreset = selectedPresetId ? undefined : matchingPreset(config);
  const presets = config.presets ?? [];
  const selected = presets.find(preset => preset.id === selectedPresetId);

  function presetName(preset: typeof QUICK_PROVIDER_PRESETS[number]) {
    return i18n?.exists("providerNames." + preset.id) ? t("providerNames." + preset.id) : preset.label;
  }

  function providerName(id: string, url?: string | null) {
    const preset = QUICK_PROVIDER_PRESETS.find(item => item.id === id && item.baseUrl === url?.replace(/\/+$/, ""));
    return preset ? presetName(preset) : id;
  }

  function chooseEndpoint(preset: typeof QUICK_PROVIDER_PRESETS[number]) {
    const providers = availableProviders(config);
    const existing = providers.find(item => item.provider_type === preset.providerType
      && item.base_url?.trim().replace(/\/+$/, "") === preset.baseUrl);
    if (existing) {
      onChange(normalizeSelectedProviders({ ...config, providers, active_provider: existing.id }, repairing ? existing.id : undefined));
      return;
    }
    let id = preset.id;
    for (let n = 2; providers.some(item => item.id === id); n++) id = preset.id + "-" + n;
    const provider = {
      ...createProvider(preset.providerType, providers), id,
      base_url: preset.baseUrl, model: preset.model || undefined,
      api_key_env: preset.id === "openai" ? "OPENAI_API_KEY" : preset.id === "anthropic" ? "ANTHROPIC_API_KEY" : undefined,
    };
    onChange({ ...config, providers: [...providers, provider], active_provider: id });
  }

  function providerLabel(type: string) {
    if (type === "openai_responses") return t("settings.api.provider_types.openai_responses");
    if (type === "codex_runtime") return t("settings.api.provider_types.codex_runtime", { defaultValue: "Codex Runtime" });
    return getProviderTypeLabel(type);
  }

  function stillCurrent() {
    if (latest.current.config === config && latest.current.selectedPresetId === selectedPresetId) return true;
    onError(t("settings.workflow.actionFailed"));
    return false;
  }

  async function savePresetChange(updated: LlmConfig, newSelectedId: string) {
    if (presetInFlight.current) return;
    presetInFlight.current = true;
    setPresetWriting(true);
    try {
      onSelectPreset(newSelectedId);
      onChange(updated);
      await saveLlmConfig(updated);
    } catch (error) {
      onError(getKokoroErrorMessage(error));
    } finally {
      presetInFlight.current = false;
      setPresetWriting(false);
    }
  }

  async function handleSavePreset() {
    if (presetInFlight.current || repairing) return;
    const name = await ask({
      title: t("settings.api.preset.save"),
      text: { label: t("settings.api.preset.name_prompt"), initialValue: selected?.name },
      confirmLabel: t("common.actions.save"),
      cancelLabel: t("common.actions.cancel"),
    });
    if (!name || !stillCurrent()) return;
    const normalized = normalizeSelectedProviders(config);
    const preset = snapshotProviderPreset(normalized, selected?.id ?? crypto.randomUUID(), name);
    await savePresetChange({
      ...normalized,
      presets: selected ? presets.map(item => item === selected ? preset : item) : [...presets, preset],
    }, preset.id);
  }

  function handleLoadPreset(id: string) {
    if (presetInFlight.current) return;
    if (!id) { onSelectPreset(""); return; }
    if (repairing) { onSelectPreset(id); return; }
    const preset = presets.find(item => item.id === id);
    if (preset) void savePresetChange(applyProviderPreset(config, preset), id);
  }

  async function handleDeletePreset() {
    if (!selected || presetInFlight.current) return;
    const decision = await ask({
      title: t("settings.api.preset.delete"),
      description: selected.name,
      confirmLabel: t("common.actions.delete"),
      cancelLabel: t("common.actions.cancel"),
      danger: true,
    });
    if (decision === null || !stillCurrent()) return;
    presetSaveTrigger.current?.focus({ preventScroll: true });
    const updated = { ...config, presets: presets.filter(preset => preset.id !== selected.id) };
    if (repairing) {
      onSelectPreset("");
      onChange(updated);
      return;
    }
    await savePresetChange(updated, "");
  }

  function repairRowDescription(provider: LlmProviderConfig, index: number) {
    let origin = "";
    try {
      const url = new URL(provider.base_url ?? "");
      if (url.protocol === "http:" || url.protocol === "https:") origin = url.origin;
    } catch { /* Keep malformed endpoint bytes out of the repair display. */ }
    return [`#${index + 1}`, provider.model, origin].filter(Boolean).join(" · ");
  }

  async function removeProvider(provider: LlmProviderConfig, index: number) {
    const id = provider.id;
    const decision = await ask({
      title: t("common.actions.delete"),
      description: t("settings.workflow.remove", { name: repairing ? `${id} · ${repairRowDescription(provider, index)}` : id }),
      confirmLabel: t("common.actions.delete"),
      cancelLabel: t("common.actions.cancel"),
      danger: true,
    });
    if (decision === null || !stillCurrent() || config.providers[index] !== provider) return;
    addTrigger.current?.focus({ preventScroll: true });
    const remaining = config.providers.filter((_, row) => row !== index);
    const retained = remaining.some(item => item.id === id);
    onChange(normalizeSelectedProviders({
      ...config,
      providers: remaining,
      active_provider: config.active_provider === id && !retained && !repairing ? remaining[0]?.id ?? "" : config.active_provider,
      system_provider: config.system_provider === id && !retained && !repairing ? undefined : config.system_provider,
    }, repairing ? null : undefined));
  }

  function closeAddDisclosure() {
    setAddOpen(false);
    addTrigger.current?.focus({ preventScroll: true });
  }

  return (
    <section className="settings-section">
      {dialog}
      <h3>{t("settings.api.provider_label")}</h3>
      {config.providers.length > 0 && <div className="provider-list">
        {config.providers.map((provider, index) => (
          <div key={malformedIdentity ? `${index}:${provider.id}` : provider.id} className="relative min-w-0">
            <button
              aria-pressed={config.active_provider === provider.id && (!repairing || provider.enabled)}
              onClick={() => onChange(normalizeSelectedProviders(
                { ...config, active_provider: provider.id }, repairing ? provider.id : undefined,
              ))}
              className={clsx(
                "provider-entry",
                config.active_provider === provider.id && (!repairing || provider.enabled)
                  ? "border-[var(--color-accent)] bg-[var(--color-accent)]/10 text-[var(--color-accent)]"
                  : "border-[var(--color-border)] text-[var(--color-text-muted)] hover:border-[var(--color-text-muted)]"
              )}
            >
              <div className="truncate font-medium">{providerName(provider.id, provider.base_url)}</div>
              <div className="provider-detail">
                {t(`settings.api.provider_locations.${getProviderLocationLabel(provider.provider_type)}`, {
                  defaultValue: getProviderLocationLabel(provider.provider_type),
                })} · {providerLabel(provider.provider_type)}
              </div>
              {malformedIdentity && <div className="provider-detail truncate">{repairRowDescription(provider, index)}</div>}
            </button>
            {(config.providers.length > 1 || !!malformedIdentity) && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  void removeProvider(provider, index);
                }}
                className="provider-remove"
                title={t("common.actions.delete")}
              >
                <Trash2 size={15} />
              </button>
            )}
          </div>
        ))}
      </div>}
      <div className="provider-actions">
        <button
          ref={addTrigger}
          id={addId}
          type="button"
          className="provider-action-trigger"
          aria-expanded={addOpen}
          aria-controls={addId + "-panel"}
          onClick={() => setAddOpen(open => !open)}
        >
          <Plus size={16} aria-hidden="true" />
          <span>{t("settings.workflow.add")}</span>
          <ChevronDown size={16} aria-hidden="true" />
        </button>
        <button
          id={presetsId}
          type="button"
          className="provider-action-trigger"
          aria-expanded={presetsOpen}
          aria-controls={presetsId + "-panel"}
          onClick={() => setPresetsOpen(open => !open)}
        >
          <span>{t("settings.workflow.saved")}</span>
          <ChevronDown size={16} aria-hidden="true" />
        </button>
      </div>
      <div id={addId + "-panel"} aria-labelledby={addId} role="region" hidden={!addOpen} inert={!addOpen} className="disclosure-panel">
        <div className="provider-action-panel">
          <div className="provider-choices">
              <div>
                <div className={labelClasses}>{t("settings.workflow.quick")}</div>
                <div className="flex flex-wrap gap-2">
                  {QUICK_PROVIDER_PRESETS.map(preset =>
                    <button type="button" key={preset.id} title={preset.baseUrl} onClick={() => {
                      chooseEndpoint(preset);
                      closeAddDisclosure();
                    }}
                      className="rounded-md border border-[var(--color-border)] px-2.5 py-1.5 text-xs hover:border-[var(--color-accent)]">
                      {presetName(preset)}
                    </button>)}
                </div>
              </div>
              <div>
                <div className={labelClasses}>{t("settings.workflow.protocol")}</div>
                <div className="flex flex-wrap gap-2">
                  {(["openai", "openai_responses", "anthropic", "ollama", "llama_cpp", "codex_runtime"] as const).map((providerType) => (
                    <button
                      key={providerType}
                      type="button"
                      onClick={() => {
                        const provider = createProvider(providerType, config.providers);
                        onChange(normalizeSelectedProviders({
                          ...config,
                          providers: [...config.providers, provider],
                          active_provider: provider.id,
                        }, repairing ? provider.id : undefined));
                        closeAddDisclosure();
                      }}
                      className="px-3 py-1.5 text-[10px] rounded-lg border border-[var(--color-border)] text-[var(--color-text-muted)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] transition-all flex items-center gap-1"
                    >
                      <Plus size={10} />
                      {providerLabel(providerType)}
                    </button>
                  ))}
                </div>
              </div>
          </div>
        </div>
      </div>
      <div id={presetsId + "-panel"} aria-labelledby={presetsId} role="region" hidden={!presetsOpen} inert={!presetsOpen} className="disclosure-panel">
        <div className="provider-action-panel">
          <p className="settings-description mb-2">{t("settings.workflow.instant")}</p>
          <div className="flex gap-2">
            <Select
              value={selectedPresetId}
              onChange={handleLoadPreset}
              disabled={presetWriting}
              options={[
                { value: "", label: currentPreset?.name ?? t("settings.api.preset.current") },
                ...presets.map(preset => ({ value: preset.id, label: preset.name })),
              ]}
              className="min-w-0 flex-1"
            />
            <button
              ref={presetSaveTrigger}
              type="button"
              onClick={() => void handleSavePreset()}
              aria-disabled={presetWriting || repairing}
              disabled={repairing}
              className="px-3 py-1.5 text-xs rounded-lg border border-[var(--color-accent)] text-[var(--color-accent)] hover:bg-[var(--color-accent)]/10 transition-all flex items-center gap-1"
              title={t("settings.api.preset.save")}
            >
              <Save size={12} />
            </button>
            <button
              type="button"
              onClick={() => void handleDeletePreset()}
              disabled={!selected}
              aria-disabled={presetWriting}
              className="px-3 py-1.5 text-xs rounded-lg border border-[var(--color-border)] text-[var(--color-text-muted)] hover:border-red-400 hover:text-red-400 disabled:opacity-30 disabled:pointer-events-none transition-all flex items-center gap-1"
              title={t("settings.api.preset.delete")}
            >
              <Trash2 size={12} />
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
