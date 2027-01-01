import type { LlmConfig, LlmProviderConfig } from "@/lib/kokoro-bridge";

export type ProviderIdentityIssue = {
  key: "settings.api.duplicate_provider_ids" | "settings.api.empty_provider_id";
  id: string;
};

function issueInList(providers: readonly LlmProviderConfig[]): ProviderIdentityIssue | undefined {
  const seen = new Set<string>();
  for (const provider of providers) {
    if (!provider.id.trim()) return { key: "settings.api.empty_provider_id", id: provider.id };
    if (seen.has(provider.id)) return { key: "settings.api.duplicate_provider_ids", id: provider.id };
    seen.add(provider.id);
  }
}

export function providerIdentityIssue(config: LlmConfig): ProviderIdentityIssue | undefined {
  const current = issueInList(config.providers);
  if (current) return current;
  for (const preset of config.presets ?? []) {
    const issue = issueInList(preset.providers);
    if (issue) return issue;
  }
}
