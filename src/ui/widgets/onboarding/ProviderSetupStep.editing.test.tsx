// @vitest-environment jsdom
// pattern: Imperative Shell

import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { saveProviderSetup, type ProviderSetup } from "../../../features/onboarding/provider-setup";
import { ProviderSetupStep } from "./ProviderSetupStep";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const initial: ProviderSetup = {
  providerType: "ollama",
  presetId: null,
  endpoint: "http://localhost:11434",
  apiKey: null,
  model: "llama3",
};

test.each([
  { provider: "Ollama", firstValue: "", url: "http://localhost:11435/", model: "qwen2.5:7b", initial },
  {
    provider: "OpenAI-compatible",
    firstValue: "https:/",
    url: "https://chat.example.test/v1/",
    model: "custom-model",
    initial: { providerType: "openai", presetId: "openai", endpoint: "https://api.openai.com/v1", apiKey: "test-key", model: "gpt-4o-mini" } satisfies ProviderSetup,
  },
])("lets $provider users type an endpoint and model, then normalizes on save", async ({ firstValue, url, model: name, initial }) => {
  const save = vi.fn(async () => {});
  function Harness() {
    const [setup, setSetup] = useState(initial);
    return <ProviderSetupStep setup={setup} onChange={setSetup} onSave={async () => {
      await saveProviderSetup({ active_provider: "", providers: [], presets: [] }, setup, { saveLlmConfig: save });
    }} />;
  }

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const edit = async (field: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(field.value).toBe(value);
  };
  try {
    await act(async () => root.render(<Harness />));
    const endpoint = host.querySelector<HTMLInputElement>("#onboarding-provider-endpoint")!;
    const model = host.querySelector<HTMLInputElement>("#onboarding-provider-model")!;
    await edit(endpoint, firstValue);
    for (const ch of url.slice(firstValue.length)) await edit(endpoint, endpoint.value + ch);
    await edit(model, "");
    for (const ch of name) await edit(model, model.value + ch);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-onboarding-action="save-provider"]')!.click());
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      providers: [expect.objectContaining({
        provider_type: initial.providerType,
        base_url: url.slice(0, -1),
        model: name,
      })],
    }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
