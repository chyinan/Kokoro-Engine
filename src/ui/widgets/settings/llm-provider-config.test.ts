import { expect, it } from "vitest";
import type { LlmConfig, LlmProviderConfig } from "@/lib/kokoro-bridge";
import { availableProviders, buildConfigForPersistence } from "./llm-provider-config";

const provider = (id: string, base_url: string): LlmProviderConfig => ({
  id, provider_type: "openai", enabled: true, supports_native_tools: true, base_url, model: "m", extra: {},
});

it("does not fold two current entries with the same provider identity into another endpoint", () => {
  const first = provider("ambiguous", "http://127.0.0.1:18001/v1");
  const second = provider("ambiguous", "http://127.0.0.1:18002/v1");
  const config: LlmConfig = { active_provider: "ambiguous", providers: [first, second] };
  expect(availableProviders(config)).toEqual([first, second]);
  expect(buildConfigForPersistence(config, "").providers).toEqual([first, second]);
});

it("does not rewrite a malformed saved preset when saving a current selection", () => {
  const current = provider("valid", "http://127.0.0.1:18003/v1");
  const first = provider("ambiguous", "http://127.0.0.1:18001/v1");
  const second = provider("ambiguous", "http://127.0.0.1:18002/v1");
  const config: LlmConfig = {
    active_provider: current.id, providers: [current],
    presets: [{ id: "bad", name: "Malformed", active_provider: "ambiguous", providers: [first, second] }],
  };
  expect(buildConfigForPersistence(config, "bad")).toEqual(config);
});

it("a valid preset may share an ID with a current service without replacing its current endpoint", () => {
  const current = provider("valid", "http://127.0.0.1:18003/v1");
  const older = provider("valid", "http://127.0.0.1:18004/v1");
  const distinct = provider("other", "http://127.0.0.1:18005/v1");
  const config: LlmConfig = {
    active_provider: current.id, providers: [current],
    presets: [{ id: "ok", name: "Valid", active_provider: current.id, providers: [older, distinct] }],
  };
  expect(availableProviders(config)).toEqual([current, distinct]);
});
