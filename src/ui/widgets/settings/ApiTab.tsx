import { SettingsSwitch } from "@/ui/widgets/settings/SettingsSwitch";
// pattern: Imperative Shell
import { useCallback, useEffect, useRef, useState } from "react";
import { connectionHint, validEndpoint } from "@/features/onboarding/connection-feedback";
import { clsx } from "clsx";
import { AlertCircle, Check, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Select } from "@/components/ui/select";
import { providerToSetup, saveProviderSetup, testProviderSetup } from "@/features/onboarding/provider-setup";
import {
  getKokoroErrorMessage, getLlmConfig, saveLlmConfig, testLlmConnection,
  type LlmConfig, type LlmConnectionTestResult, type LlmProviderConfig,
} from "@/lib/kokoro-bridge";
import { inputClasses } from "../../styles/settings-primitives";
import { providerIdentityIssue } from "@/features/onboarding/provider-identity";
import { LlmContextSettings } from "./LlmContextSettings";
import { LlmProviderSelection } from "./LlmProviderSelection";
import { LlmProviderEditor } from "./LlmProviderEditor";
import {
  activeProviderFor, availableProviders, buildConfigForPersistence, normalizeSelectedProviders,
} from "./llm-provider-config";

export {
  createProvider,
  getDefaultModel,
  getProviderTypeLabel,
  type SupportedProviderType,
} from "@/features/onboarding/provider-setup";

export interface ApiTabProps {
  visionEnabled: boolean;
  onVisionEnabledChange: (v: boolean) => void;
  initialConfig?: LlmConfig | null;
  onConfigSaved?: (config: LlmConfig) => void;
  onConfigChange?: (config: LlmConfig) => void;
  registerDraftSave?: (save: () => Promise<void>) => () => void;
}

function ApiToggle({ title, description, enabled, onChange }: {
  title: string;
  description: string;
  enabled: boolean;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <div className="settings-line settings-row">
      <div>
        <div className="settings-caption">{title}</div>
        <p className="settings-description">{description}</p>
      </div>
      <SettingsSwitch checked={enabled} label={title} onClick={() => onChange(!enabled)} pressed />
    </div>
  );
}

export default function ApiTab({
  visionEnabled, onVisionEnabledChange, initialConfig = null, onConfigSaved, onConfigChange, registerDraftSave,
}: ApiTabProps) {
  const { t } = useTranslation();
  const [config, setDraft] = useState<LlmConfig | null>(initialConfig);
  const draft = useRef(initialConfig);
  const repairingIdentity = useRef(!!initialConfig && !!providerIdentityIssue(initialConfig));
  const savedSnapshot = useRef<LlmConfig | null>(null);
  const onConfigChangeRef = useRef(onConfigChange);
  onConfigChangeRef.current = onConfigChange;
  const setConfig = useCallback((next: LlmConfig) => {
    if (providerIdentityIssue(next) || (draft.current && providerIdentityIssue(draft.current))) {
      repairingIdentity.current = true;
    }
    draft.current = next;
    setSaved(false);
    setDraft(next);
    onConfigChangeRef.current?.(next);
  }, []);
  const [loadRevision, setLoadRevision] = useState(0);
  const [loading, setLoading] = useState(initialConfig === null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [testingConnection, setTestingConnection] = useState(false);
  const [connectionTestSummary, setConnectionTestSummary] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedPresetId, setSelectedPresetId] = useState("");

  useEffect(() => {
    if (initialConfig) {
      // The parent echoes the saved config, even when the editor has moved on.
      if (initialConfig !== savedSnapshot.current) setConfig(normalizeSelectedProviders(initialConfig, repairingIdentity.current ? null : undefined));
      savedSnapshot.current = null;
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    getLlmConfig()
      .then(loaded => { if (active) setConfig(normalizeSelectedProviders(loaded, repairingIdentity.current ? null : undefined)); })
      .catch(error => { if (active) setError(getKokoroErrorMessage(error)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [initialConfig, setConfig, loadRevision]);

  useEffect(() => () => clearTimeout(savedTimer.current), []);

  useEffect(() => {
    setConnectionTestSummary(null);
    setError(null);
  }, [config, selectedPresetId]);

  const identityIssue = config ? providerIdentityIssue(config) : undefined;
  const missingActive = !!config && repairingIdentity.current &&
    !config.providers.some(provider => provider.enabled && provider.id.trim() && provider.id === config.active_provider);
  const missingSystem = !!config && repairingIdentity.current && config.system_provider != null &&
    !config.providers.some(provider => provider.enabled && provider.id.trim() && provider.id === config.system_provider);
  const repairError = identityIssue
    ? t(identityIssue.key, { id: identityIssue.id })
    : missingActive || missingSystem ? t("settings.api.provider_selection_required") : undefined;
  const activeProvider = config && !identityIssue && !missingActive ? activeProviderFor(config) : undefined;
  function updateActiveProvider(updates: Partial<LlmProviderConfig>) {
    const current = draft.current;
    // Model discovery can finish after an edit. Patch only the unchanged provider,
    // preserving any intervening edits to system routing or other providers.
    if (!current || !activeProvider || activeProviderFor(current) !== activeProvider) return;
    const id = updates.id ?? activeProvider.id;
    setConfig({
      ...current,
      providers: current.providers.map(provider =>
        provider === activeProvider ? { ...provider, ...updates } : provider
      ),
      active_provider: current.active_provider === activeProvider.id ? id : current.active_provider,
      system_provider: current.system_provider === activeProvider.id ? id : current.system_provider,
    });
  }

  const formatConnectionTestSummary = (result: LlmConnectionTestResult): string => {
    const targets = result.tested_targets.map((target) => {
      const roleLabel = target.role === "system"
        ? t("settings.api.connection_test.system_role")
        : t("settings.api.connection_test.active_role");
      const modelLabel = target.model ? ` (${target.model})` : "";
      return `${roleLabel}: ${target.provider_id}${modelLabel}`;
    });
    return `${t("settings.api.connection_test.success")}: ${targets.join(", ")}`;
  };

  const addressOk = () => {
    if (!activeProvider?.base_url?.trim() || activeProvider.provider_type === "codex_runtime"
        || validEndpoint(activeProvider.base_url)) return true;
    setError(t("connectionHelp.address"));
    return false;
  };

  const handleSave = async () => {
    if (!config) return;
    if (repairError !== undefined) {
      setError(repairError);
      throw new Error(repairError);
    }
    if (!addressOk()) throw new Error(t("connectionHelp.address"));
    setSaving(true);
    setError(null);
    try {
      const updatedConfig = buildConfigForPersistence(config, selectedPresetId);
      const persistedProvider = activeProviderFor(updatedConfig);
      const persistedConfig = persistedProvider
        ? await saveProviderSetup(updatedConfig, providerToSetup(persistedProvider))
        : updatedConfig;
      if (!persistedProvider) await saveLlmConfig(updatedConfig);
      savedSnapshot.current = persistedConfig;
      if (draft.current !== config) {
        onConfigSaved?.(persistedConfig);
        if (draft.current) onConfigChangeRef.current?.(draft.current);
        return;
      }
      repairingIdentity.current = false;
      setConfig(persistedConfig);
      onConfigSaved?.(persistedConfig);
      setSaved(true);
      clearTimeout(savedTimer.current);
      savedTimer.current = setTimeout(() => setSaved(false), 2000);
    } catch (e) {
      const message = t("onboarding.workflow.errors.provider_save");
      if (draft.current === config) setError(message);
      throw new Error(message);
    } finally {
      setSaving(false);
    }
  };

  // The settings footer uses the same validation and preset snapshot logic as
  // the standalone editor, instead of exposing two different Save buttons.
  useEffect(() => registerDraftSave?.(handleSave));

  const handleTestConnection = async () => {
    if (!config || repairError !== undefined || !addressOk()) return;
    setConnectionTestSummary(null);
    setTestingConnection(true);
    setError(null);
    try {
      const updatedConfig = buildConfigForPersistence(config, selectedPresetId);
      const testedProvider = activeProviderFor(updatedConfig);
      const result = testedProvider
        ? await testProviderSetup(updatedConfig, providerToSetup(testedProvider))
        : await testLlmConnection(updatedConfig);
      if (draft.current === config) setConnectionTestSummary(formatConnectionTestSummary(result));
    } catch (e) {
      if (draft.current !== config) return;
      const hint = connectionHint(e);
      setConnectionTestSummary(null);
      setError(hint ? t(`connectionHelp.${hint}`) : t("onboarding.workflow.errors.connection_failed"));
    } finally {
      setTestingConnection(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-8 text-[var(--color-text-muted)]">
        <RefreshCw size={14} className="animate-spin mr-2" />
        {t("settings.api.loading_config", { defaultValue: "Loading LLM config..." })}
      </div>
    );
  }

  if (!config) {
    return (
      <div className="text-center py-8 text-red-400">
        <button type="button" className="block mx-auto mb-2 underline" onClick={() => setLoadRevision(value => value + 1)}>{t("onboarding.workflow.retry")}</button>
        <AlertCircle size={20} className="mx-auto mb-2" />
        {t("settings.api.load_failed", { defaultValue: "Failed to load LLM configuration" })}
      </div>
    );
  }

  return (
    <div className="settings-stack">
      <LlmProviderSelection
        config={config}
        repairingIdentity={repairingIdentity.current}
        onChange={setConfig}
        selectedPresetId={selectedPresetId}
        onSelectPreset={setSelectedPresetId}
        onError={setError}
      />
      {repairError !== undefined && (
        <div role="alert" className="text-xs leading-relaxed text-red-400 bg-red-400/10 px-3 py-2 rounded-lg">
          {repairError}
        </div>
      )}
      {activeProvider ? <>
        <section className="settings-section">
          <h3>{t("settings.workflow.connection")}</h3>
          <div className="settings-fields">
            <LlmProviderEditor activeProvider={activeProvider} onChange={updateActiveProvider} onError={setError} />
          </div>
        </section>
        {/* System LLM Config */}
        <div className="settings-section">
          <div className="mb-3">
            <label className="settings-heading">
              {t("settings.api.system_llm.title")}
            </label>
            <p className="text-[10px] text-[var(--color-text-muted)]">
              {t("settings.api.system_llm.desc")}
            </p>
          </div>

          <div className="settings-fields">
            {/* System Provider Selector */}
            <div>
              <label className="text-[10px] uppercase tracking-wider text-[var(--color-text-muted)] font-semibold mb-1 block">
                {t("settings.api.system_llm.provider")}
              </label>
              <Select
                value={config.system_provider || ""}
                onChange={id => setConfig(normalizeSelectedProviders(
                  { ...config, system_provider: id || undefined }, repairingIdentity.current ? id || null : undefined,
                ))}
                options={[
                  { value: "", label: t("settings.api.system_llm.same_as_active", { provider: config.active_provider }) },
                  ...availableProviders(config).map(provider => ({
                    value: provider.id,
                    label: `${provider.id} (${provider.provider_type})`,
                  })),
                ]}
              />
            </div>

            {/* System Model Override */}
            <div>
              <label className="text-[10px] uppercase tracking-wider text-[var(--color-text-muted)] font-semibold mb-1 block">
                {t("settings.api.system_llm.model_override")}
              </label>
              <input
                type="text"
                value={config.system_model || ""}
                onChange={(e) => setConfig({ ...config, system_model: e.target.value || undefined })}
                placeholder="default"
                className={clsx(inputClasses, "py-1.5 px-2 font-mono")}
              />
            </div>
          </div>
        </div>

        <section className="settings-section">
          <h3>{t("settings.workflow.capabilities")}</h3>
          <ApiToggle
            title={t("settings.api.native_tools.toggle")}
            description={t("settings.api.native_tools.desc")}
            enabled={activeProvider.supports_native_tools ?? true}
            onChange={enabled => updateActiveProvider({ supports_native_tools: enabled })}
          />
          <ApiToggle
            title={t("settings.api.vision_toggle")}
            description={t("settings.api.vision_desc")}
            enabled={visionEnabled}
            onChange={onVisionEnabledChange}
          />
        </section>
        <div className="connection-actions settings-section">
            <div className="flex flex-wrap gap-2">
              <button
                onClick={handleTestConnection}
                disabled={testingConnection || saving}
                className={clsx(
                  "py-2 text-xs rounded-lg border transition-all",
                  connectionTestSummary
                    ? "border-emerald-400/50 bg-emerald-400/10 text-emerald-300"
                    : "border-[var(--color-border)] text-[var(--color-text-main)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
                )}
              >
                {testingConnection ? (
                  <span className="flex items-center justify-center gap-1.5">
                    <RefreshCw size={10} className="animate-spin" /> {t("settings.api.connection_test.testing")}
                  </span>
                ) : connectionTestSummary ? (
                  <span className="flex items-center justify-center gap-1.5">
                    <Check size={10} /> {t("settings.api.connection_test.success")}
                  </span>
                ) : (
                  t("settings.api.connection_test.button")
                )}
              </button>
              {!registerDraftSave && <button
                type="button"
                onClick={() => void handleSave().catch(() => {/* Inline feedback is already set. */})}
                disabled={saving || testingConnection}
                className={clsx(
                  "py-2 text-xs rounded-lg border transition-all",
                  saved
                    ? "border-[var(--color-accent)]/50 bg-[var(--color-accent)]/10 text-[var(--color-accent)]"
                    : "border-[var(--color-accent)] bg-[var(--color-accent)]/10 text-[var(--color-accent)] hover:bg-[var(--color-accent)]/20"
                )}
              >
                {saving ? (
                  <span className="flex items-center justify-center gap-1.5">
                    <RefreshCw size={10} className="animate-spin" /> {t("settings.api.saving")}
                  </span>
                ) : saved ? (
                  <span className="flex items-center justify-center gap-1.5">
                    <Check size={10} /> {t("common.actions.saved")}
                  </span>
                ) : (
                  t("settings.api.save_config")
                )}
              </button>}
            </div>

          {/* Error display */}
          {error && (
            <div role="alert" className="mt-3 text-xs leading-relaxed text-red-400 bg-red-400/10 px-3 py-2 rounded-lg">
              {error}
            </div>
          )}

          {connectionTestSummary && !error && (
            <div role="status" className="mt-3 text-[10px] text-emerald-300 bg-emerald-400/10 px-3 py-2 rounded-lg">
              {connectionTestSummary}
            </div>
          )}
        </div>
        <LlmContextSettings />
      </> : repairError === undefined && error && <div role="alert">{error}</div>}
    </div>
  );
}
