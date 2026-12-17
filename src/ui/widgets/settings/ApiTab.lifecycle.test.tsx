// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deferred } from "@/lib/chat/__tests__/harness";
import * as bridge from "@/lib/kokoro-bridge";
import ApiTab, { createProvider } from "./ApiTab";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
const local = { ...createProvider("llama_cpp", []), model: "original", extra: { keep: 1 } };
const other = { ...createProvider("ollama", []), enabled: false };
const initial: bridge.LlmConfig = { active_provider: local.id, providers: [local, other] };
const server = { current_model: "detected", available_models: ["detected"], context_length: 8192 };

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.spyOn(bridge, "getContextSettings").mockResolvedValue({ strategy: "window", max_message_chars: 2000 });
  vi.spyOn(bridge, "saveLlmConfig").mockResolvedValue(undefined);
  vi.spyOn(bridge, "testLlmConnection").mockResolvedValue({ tested_targets: [] });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function render(config = initial) {
  const onConfigChange = vi.fn();
  const onConfigSaved = vi.fn();
  await act(async () => root.render(
    <ApiTab initialConfig={config} onConfigChange={onConfigChange} onConfigSaved={onConfigSaved}
      visionEnabled={false} onVisionEnabledChange={vi.fn()} />
  ));
  return { onConfigChange, onConfigSaved };
}

const click = (name: string) => act(async () => {
  const button = [...container.querySelectorAll("button")].find(node => node.textContent?.startsWith(name));
  expect(button?.disabled).toBe(false);
  button!.click();
});
const edit = (selector: string, value: string) => act(async () => {
  const field = container.querySelector<HTMLInputElement>(selector)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});

it("ignores a pending server discovery after switching providers", async () => {
  const pending = deferred<bridge.LlamaCppStatus>();
  vi.spyOn(bridge, "getLlamaCppStatus").mockReturnValueOnce(pending.promise);
  const { onConfigChange } = await render();
  await click("settings.api.fetch_models");
  await click(other.id);
  await act(async () => pending.resolve(server));
  expect(onConfigChange.mock.lastCall?.[0]).toMatchObject({
    active_provider: other.id, providers: [local, { ...other, enabled: true }],
  });
  expect(container.querySelector("#model-list option")).toBeNull();
});

it("switches presets without sending credentials to the next provider", async () => {
  const provider = { ...createProvider("openai", []), api_key: "old-key" };
  await render({ active_provider: provider.id, providers: [provider] });
  await click("DeepSeek");
  await click("settings.api.connection_test.button");
  const draft = vi.mocked(bridge.testLlmConnection).mock.calls[0][0];
  expect(draft.providers[0].api_key).toBe("old-key");
  const tested = draft.providers.find(item => item.id === draft.active_provider)!;
  expect(tested.base_url).toBe("https://api.deepseek.com/v1");
  expect(tested.api_key).toBeUndefined();
  expect(tested.api_key_env).toBeUndefined();
  expect(provider.api_key).toBe("old-key");
});

it("recovers an empty provider list and reuses a quick setup on the next visit", async () => {
  const { onConfigChange } = await render({ active_provider: "", providers: [] });
  await click("DeepSeek");
  await edit('input[list="model-list"]', "personal-model");
  await click("OpenRouter");
  await click("DeepSeek");
  const draft = onConfigChange.mock.lastCall?.[0];
  expect(draft.providers).toHaveLength(2);
  expect(draft.active_provider).toBe("deepseek");
  expect(draft.providers[0].model).toBe("personal-model");
});

it("explains auth failures without echoing errors and clears the hint on edit", async () => {
  vi.mocked(bridge.testLlmConnection).mockRejectedValueOnce(new Error("401 private-response"));
  await render();
  await click("settings.api.connection_test.button");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("connectionHelp.auth");
  expect(container.textContent).not.toContain("private-response");
  await edit('input[type="url"]', "http://localhost:8484");
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("keeps edits made while the parent is waiting for a save to finish", async () => {
  const pending = deferred<void>();
  vi.mocked(bridge.saveLlmConfig).mockReturnValueOnce(pending.promise);
  const onConfigChange = vi.fn();
  function Harness() {
    const [saved, setSaved] = useState(initial);
    return <ApiTab initialConfig={saved} onConfigSaved={setSaved} onConfigChange={onConfigChange}
      visionEnabled={false} onVisionEnabledChange={vi.fn()} />;
  }
  await act(async () => root.render(<Harness />));
  await click("settings.api.save_config");
  await click(other.id);
  await edit('input[list="model-list"]', "newer");
  await act(async () => pending.resolve());
  expect(container.querySelector<HTMLInputElement>('input[list="model-list"]')?.value).toBe("newer");
  expect(onConfigChange.mock.lastCall?.[0].active_provider).toBe(other.id);
  await click("settings.api.save_config");
  expect(vi.mocked(bridge.saveLlmConfig).mock.calls[1][0].providers[1].model).toBe("newer");
});

it("discards pending OpenAI model and connection results after editing the endpoint", async () => {
  const pending = deferred<string[]>();
  const testing = deferred<bridge.LlmConnectionTestResult>();
  vi.mocked(bridge.testLlmConnection).mockReturnValueOnce(testing.promise);
  vi.spyOn(bridge, "fetchModels").mockReturnValueOnce(pending.promise).mockResolvedValueOnce(["current"]);
  const provider = { ...createProvider("openai_responses", []), api_key: "test-key" };
  await render({ active_provider: provider.id, providers: [provider] });
  await click("settings.api.fetch_models");
  await click("settings.api.connection_test.button");
  await edit('input[type="url"]', "https://example.test/v1");
  await click("settings.api.fetch_models");
  await act(async () => {
    pending.resolve(["stale"]);
    testing.resolve({ tested_targets: [{ role: "active", provider_id: provider.id, model: null }] });
  });
  expect(bridge.fetchModels).toHaveBeenLastCalledWith("https://example.test/v1", "test-key");
  expect(container.querySelector<HTMLOptionElement>("#model-list option")?.value).toBe("current");
  expect(container.textContent).not.toContain("settings.api.connection_test.success");
});

it("merges discovered model metadata with the latest system model edit when testing and saving", async () => {
  const pending = deferred<bridge.LlamaCppStatus>();
  vi.spyOn(bridge, "getLlamaCppStatus").mockReturnValueOnce(pending.promise);
  const { onConfigSaved } = await render();
  await click("settings.api.fetch_models");
  await edit('input[placeholder="default"]', "system-model");
  await act(async () => pending.resolve(server));
  await click("settings.api.connection_test.button");
  await click("settings.api.save_config");
  const saved = vi.mocked(bridge.saveLlmConfig).mock.calls[0][0];
  expect(saved.system_model).toBe("system-model");
  expect(saved.providers[0]).toMatchObject({
    id: local.id, model: "detected",
    extra: { keep: 1, llama_cpp_current_model: "detected", llama_cpp_context_length: 8192 },
  });
  expect(bridge.testLlmConnection).toHaveBeenCalledExactlyOnceWith(saved);
  expect(onConfigSaved).toHaveBeenCalledExactlyOnceWith(saved);
});

it("keeps the current provider's settings when loading a preset and preserves providers unique to the preset", async () => {
  const alternate = { ...createProvider("anthropic", []), enabled: false };
  const preset = {
    id: "preset", name: "Backup", active_provider: local.id, system_provider: alternate.id,
    providers: [{ ...local, model: "older" }, alternate],
  };
  await render({ ...initial, presets: [preset] });
  await click("settings.api.preset.current");
  await act(async () => {
    const option = [...document.querySelectorAll<HTMLElement>("#select-portal-root span")]
      .find(node => node.textContent === preset.name);
    option!.click();
  });
  const loaded = vi.mocked(bridge.saveLlmConfig).mock.calls[0][0];
  expect(loaded.providers).toEqual([local, other, { ...alternate, enabled: true }]);
  await edit('input[list="model-list"]', "updated");
  await click("settings.api.save_config");
  const saved = vi.mocked(bridge.saveLlmConfig).mock.calls[1][0];
  expect(saved.presets?.[0].providers[0].model).toBe("updated");
  expect(preset.providers[0].model).toBe("older");
});

it("debounces context edits and keeps the latest edit when the panel closes", async () => {
  vi.useFakeTimers();
  vi.spyOn(bridge, "setContextSettings").mockResolvedValue(undefined);
  await render();
  await click("settings.api.context.strategy_summary");
  await edit('input[max="20000"]', "8000");
  expect(bridge.setContextSettings).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  await vi.advanceTimersByTimeAsync(400);
  expect(bridge.setContextSettings).toHaveBeenCalledExactlyOnceWith({ strategy: "summary", max_message_chars: 8000 });
});
