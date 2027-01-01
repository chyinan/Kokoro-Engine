// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createOnboardingDraft, serializeOnboardingDraft } from "@/features/onboarding/onboarding-flow";
import { providerToSetup } from "@/features/onboarding/provider-setup-core";
import { chatApplication } from "@/lib/chat/application";
import { deferred } from "@/lib/chat/__tests__/harness";
import { getLlmConfig, saveLlmConfig, testLlmConnection, listOllamaModels, type LlmConfig } from "@/lib/kokoro-bridge";
import { useOnboarding } from "./useOnboarding";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/lib/kokoro-bridge", async original => ({
  ...await original<typeof import("@/lib/kokoro-bridge")>(),
  getLlmConfig: vi.fn(), saveLlmConfig: vi.fn(), testLlmConnection: vi.fn(), listOllamaModels: vi.fn(),
}));
vi.mock("@/lib/chat/application", () => ({
  chatApplication: { send: vi.fn(async () => ({ status: "completed", text: "hello" })), cancel: vi.fn(async () => {}) },
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { localStorage.clear(); vi.clearAllMocks(); });

const config = (model: string): LlmConfig => ({
  active_provider: "ollama", providers: [{
    id: "ollama", provider_type: "ollama", enabled: true,
    base_url: "http://localhost:11434", model, supports_native_tools: false,
  }], presets: [],
});

async function harness(initial = config("model-a")) {
  let persisted = initial;
  const old = persisted;
  vi.mocked(getLlmConfig).mockImplementation(async () => persisted);
  vi.mocked(saveLlmConfig).mockImplementation(async next => { persisted = next; });
  vi.mocked(testLlmConnection).mockResolvedValue({ tested_targets: [] });
  localStorage.setItem("kokoro_onboarding_draft", serializeOnboardingDraft({
    ...createOnboardingDraft(), language: "en", characterId: "p1", providerId: "ollama", step: "connection-test",
  }));
  let hook!: ReturnType<typeof useOnboarding>;
  let updateLive!: (next: LlmConfig) => void;
  const host = document.createElement("div");
  const root = createRoot(host);
  function Parent() {
    const [llmConfig, setLlmConfig] = useState<LlmConfig>(old);
    updateLive = setLlmConfig;
    hook = useOnboarding({ llmConfig, setLlmConfig, activateCharacter: async () => {}, applyLanguage: () => {} });
    return null;
  }
  await act(async () => root.render(<Parent />));
  return {
    get overlay() { return hook.overlay; },
    externalSave: (next: LlmConfig, notifyParent = true) => act(async () => {
      persisted = next;
      if (notifyParent) updateLive(next);
    }),
    get persisted() { return persisted; },
    close: () => act(async () => root.unmount()),
  };
}

it("tests the currently persisted connection rather than reconstructing from stale form values", async () => {
  const h = await harness();
  try {
    await h.externalSave(config("model-b"), false);
    await act(async () => h.overlay.onTestConnection());
    expect(testLlmConnection).toHaveBeenCalledExactlyOnceWith(h.persisted);
    expect(h.overlay.providerSetup.model).toBe("model-b");
    expect(h.overlay.draft.step).toBe("chat");
  } finally { await h.close(); }
});

it("resumes unsaved edits in the provider form, saving before the next test and reply", async () => {
  const h = await harness();
  try {
    vi.mocked(testLlmConnection).mockRejectedValueOnce(new Error("unavailable"));
    await act(async () => h.overlay.onTestConnection());
    await act(async () => h.overlay.onEvent({ type: "edit-provider" }));
    await act(async () => h.overlay.onProviderChange(providerToSetup(config("model-b").providers[0])));
    await act(async () => h.overlay.onDismiss());
    await act(async () => h.overlay.onEvent({ type: "resume" }));
    expect(h.overlay.draft.step).toBe("provider");
    expect(h.overlay.providerSetup.model).toBe("model-b");
    expect(h.persisted.providers[0].model).toBe("model-a");
    await act(async () => h.overlay.onProviderSave?.());
    expect(h.persisted.providers[0].model).toBe("model-b");
    await act(async () => h.overlay.onTestConnection());
    expect(testLlmConnection).toHaveBeenLastCalledWith(h.persisted);
    await act(async () => h.overlay.onChatSubmit("hey"));
    expect(chatApplication.send).toHaveBeenCalledOnce();
  } finally { await h.close(); }
});

it("requires a fresh connection test before sending when another Settings save changed a verified config", async () => {
  const h = await harness();
  try {
    await act(async () => h.overlay.onTestConnection());
    expect(h.overlay.draft.step).toBe("chat");
    await h.externalSave(config("model-b"), false);
    await act(async () => h.overlay.onChatSubmit("hey"));
    expect(chatApplication.send).not.toHaveBeenCalled();
    expect(h.overlay.draft.step).toBe("connection-test");
    expect(h.overlay.providerSetup.model).toBe("model-b");
    await act(async () => h.overlay.onTestConnection());
    await act(async () => h.overlay.onChatSubmit("hey"));
    expect(chatApplication.send).toHaveBeenCalledOnce();
  } finally { await h.close(); }
});

it("invalidates an already tested draft when Settings saves while setup is paused", async () => {
  const h = await harness();
  try {
    await act(async () => h.overlay.onTestConnection());
    expect(h.overlay.draft.step).toBe("chat");
    await act(async () => h.overlay.onDismiss());
    await h.externalSave(config("model-c"));
    await act(async () => h.overlay.onEvent({ type: "resume" }));
    expect(h.overlay.draft).toMatchObject({ step: "connection-test", connectionTest: { status: "idle" } });
    expect(h.overlay.providerSetup.model).toBe("model-c");
  } finally { await h.close(); }
});

it("does not start a reply if setup is dismissed while the persisted-config read is pending", async () => {
  const h = await harness();
  try {
    await act(async () => h.overlay.onTestConnection());
    const read = deferred<LlmConfig>();
    vi.mocked(getLlmConfig).mockReturnValueOnce(read.promise);
    let reply!: Promise<string>;
    await act(async () => { reply = h.overlay.onChatSubmit("hey"); });
    await act(async () => h.overlay.onDismiss());
    await act(async () => { read.resolve(h.persisted); await reply; });
    expect(chatApplication.send).not.toHaveBeenCalled();
  } finally { await h.close(); }
});

it("does not prefill or discover from a restored ambiguous provider list", async () => {
  const first = config("not-a-safe-choice");
  const malformed = { ...first, providers: [...first.providers, { ...first.providers[0], model: "different", base_url: "http://127.0.0.1:18889" }] };
  vi.mocked(listOllamaModels).mockResolvedValue([]);
  const h = await harness(malformed);
  try {
    expect(h.overlay.providerSetup.model).toBe("");
    await expect(h.overlay.onDiscoverModels!()).rejects.toThrow("settings.api.duplicate_provider_ids");
    await expect(h.overlay.onProviderSave!()).rejects.toThrow("settings.api.duplicate_provider_ids");
    await act(async () => h.overlay.onTestConnection());
    expect(listOllamaModels).not.toHaveBeenCalled();
    expect(saveLlmConfig).not.toHaveBeenCalled();
    expect(testLlmConnection).not.toHaveBeenCalled();
  } finally { await h.close(); }
});
