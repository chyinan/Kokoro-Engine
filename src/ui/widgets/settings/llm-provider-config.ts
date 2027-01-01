// pattern: Functional Core
import type { LlmConfig, LlmPreset, LlmProviderConfig } from "@/lib/kokoro-bridge";

import { providerIdentityIssue } from "@/features/onboarding/provider-identity";

// During identity repair, only an explicit selection may enable the chosen
// provider. Undefined retains the historical normalization; null enables none.
export function normalizeSelectedProviders(config: LlmConfig, explicitSelection?: string | null): LlmConfig {
  if (explicitSelection === null || providerIdentityIssue(config) !== undefined) return config;
  let changed = false;
  const providers = config.providers.map(provider => {
    if (provider.enabled || !provider.id ||
      (explicitSelection !== undefined && provider.id !== explicitSelection) ||
      (provider.id !== config.active_provider && provider.id !== config.system_provider)) return provider;
    changed = true;
    return { ...provider, enabled: true };
  });
  return changed ? { ...config, providers } : config;
}

export function activeProviderFor(config: LlmConfig) {
  return config.providers.find(provider => provider.id === config.active_provider) ?? config.providers[0];
}

// A preset can supply a missing provider. Current edits always win for a shared ID.
export function availableProviders(config: LlmConfig): LlmProviderConfig[] {
  // A malformed list must remain visible for explicit repair, not be
  // automatically collapsed by the normal current-entry/preset merge.
  if (providerIdentityIssue(config) !== undefined) return [...config.providers];
  const providers = new Map(config.providers.map(provider => [provider.id, provider]));
  for (const preset of config.presets ?? []) {
    for (const provider of preset.providers) {
      if (!providers.has(provider.id)) providers.set(provider.id, provider);
    }
  }
  return [...providers.values()];
}

export function applyProviderPreset(config: LlmConfig, preset: LlmPreset): LlmConfig {
  if (providerIdentityIssue(config) !== undefined) return config;
  return normalizeSelectedProviders({
    ...config,
    active_provider: preset.active_provider,
    system_provider: preset.system_provider,
    system_model: preset.system_model,
    providers: availableProviders(config),
  });
}

export function matchingPreset(config: LlmConfig) {
  const active = config.providers.find(provider => provider.id === config.active_provider);
  if (!active) return;
  return config.presets?.find(preset => {
    if (preset.active_provider !== config.active_provider ||
        preset.system_provider !== config.system_provider ||
        preset.system_model !== config.system_model) return false;
    const saved = preset.providers.find(provider => provider.id === active.id);
    return saved && saved.model === active.model && saved.base_url === active.base_url && saved.api_key === active.api_key;
  });
}

export function snapshotProviderPreset(config: LlmConfig, id: string, name: string): LlmPreset {
  return {
    id, name,
    active_provider: config.active_provider,
    system_provider: config.system_provider,
    system_model: config.system_model,
    providers: structuredClone(config.providers),
  };
}

export function buildConfigForPersistence(config: LlmConfig, selectedPresetId: string): LlmConfig {
  if (providerIdentityIssue(config) !== undefined) return config;
  const next = normalizeSelectedProviders({ ...config, providers: availableProviders(config) });
  if (!selectedPresetId || !next.presets?.some(preset => preset.id === selectedPresetId)) return next;
  return {
    ...next,
    presets: next.presets.map(preset => preset.id === selectedPresetId
      ? { ...preset, ...snapshotProviderPreset(next, preset.id, preset.name) }
      : preset),
  };
}
