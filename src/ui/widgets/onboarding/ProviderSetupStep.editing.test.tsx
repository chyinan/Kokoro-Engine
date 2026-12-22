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

test("keeps manual input available, deduplicates discovery, and resets credentials on preset changes", async () => {
  const discover = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([" llama3 ", "qwen", "qwen"]);
  function Harness() {
    const [setup, change] = useState<ProviderSetup>({ ...initial, providerType: "openai", presetId: "openai",
      endpoint: "https://api.openai.com/v1", apiKey: "old-key" });
    return <ProviderSetupStep setup={setup} onChange={change} onDiscoverModels={discover} onSave={vi.fn()} />;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  const click = (id: string) => act(async () => host.querySelector<HTMLButtonElement>(`[data-onboarding-action="${id}"]`)!.click());
  const choose = async (id: string, label: string) => {
    await act(async () => host.querySelector<HTMLButtonElement>("#onboarding-provider-" + id)!.click());
    const choices = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(choices.filter(option => option.textContent === label)).toHaveLength(1);
    await act(async () => choices.find(option => option.textContent === label)!.click());
  };
  try {
    await act(async () => root.render(<Harness />));
    expect(host.querySelector('[data-onboarding-action="test-connection"]')).toBeNull();
    await click("discover-models");
    expect(host.textContent).toContain("connectionHelp.empty");
    expect(host.querySelector<HTMLInputElement>("#onboarding-provider-model")!.disabled).toBe(false);
    await click("retry-provider");
    expect(host.querySelector("input#onboarding-provider-model")).toBeNull();
    await choose("model", "qwen");
    expect(host.querySelector("#onboarding-provider-model")?.textContent).toBe("qwen");
    await choose("model", "onboarding.intro.manual");
    expect(host.querySelector("input#onboarding-provider-model")).toBeTruthy();
    await choose("preset", "DeepSeek");
    expect(host.querySelector<HTMLInputElement>("#onboarding-provider-key")!.value).toBe("");
    expect(host.querySelector('button#onboarding-provider-model')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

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
