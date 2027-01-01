// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SttConfig } from "@/lib/kokoro-bridge";
import SttTab from "./SttTab";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const change = vi.fn();
const config: SttConfig = {
    active_provider: "local", auto_send: false, continuous_listening: false, wake_word_enabled: false,
    providers: [
        { id: "remote", provider_type: "openai_whisper", enabled: true },
        { id: "local", provider_type: "whisper_cpp", enabled: true },
    ],
};
const mount = (sttConfig: SttConfig) => act(async () => root.render(
    <SttTab sttConfig={sttConfig} onSttConfigChange={change} voiceInterrupt={false}
        onVoiceInterruptChange={vi.fn()} />,
));
beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    change.mockClear();
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

it("does not rewrite the settings draft on mount or after the active instance is removed", async () => {
    await mount(config);
    await mount({ ...config, providers: [config.providers[0]] });
    expect(change).not.toHaveBeenCalled();
    const trigger = container.querySelector<HTMLButtonElement>('[aria-label="settings.stt.provider.label"]')!;
    await act(async () => trigger.click());
    const option = document.querySelector<HTMLButtonElement>('[role="option"]')!;
    await act(async () => option.click());
    expect(change).toHaveBeenCalledTimes(1);
    expect(change.mock.calls[0][0].active_provider).toBe("remote");
});

it("keeps an explicitly disabled selection disabled until the user chooses otherwise", async () => {
    const disabled = { ...config, providers: config.providers.map(p => ({ ...p, enabled: false })) };
    await mount(disabled);
    expect(change).not.toHaveBeenCalled();
    const trigger = container.querySelector<HTMLButtonElement>('[aria-label="settings.stt.provider.label"]')!;
    await act(async () => trigger.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[role="option"]')!.click());
    const draft: SttConfig = change.mock.calls[0][0];
    expect(draft.active_provider).toBe("remote");
    expect(draft.providers[0].enabled).toBe(false);
    await mount(draft);
    await act(async () => container.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    expect(change.mock.calls[1][0].providers[0].enabled).toBe(true);
});

it("never presents an ambiguous or blank instance as a valid destination; only an explicit unique choice can recover", async () => {
    const corrupt: SttConfig = { ...config, active_provider: "collision", providers: [
        { id: "collision", provider_type: "whisper_cpp", enabled: false },
        { id: "collision", provider_type: "openai_whisper", enabled: true },
        { id: " ", provider_type: "faster_whisper", enabled: true },
        { id: "chosen", provider_type: "whisper_cpp", enabled: false },
    ] };
    await mount(corrupt);
    expect(change).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(true);
    const trigger = container.querySelector<HTMLButtonElement>('[aria-label="settings.stt.provider.label"]')!;
    await act(async () => trigger.click());
    const options = document.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)');
    expect(options.length).toBe(1);
    await act(async () => options[0].click());
    expect(change).toHaveBeenCalledExactlyOnceWith({ ...corrupt, active_provider: "chosen" });
});

it("distinguishes two endpoints of the same type and does not enable one by merely selecting it", async () => {
    const first = { id: "room-a", provider_type: "whisper_cpp", enabled: true };
    const second = { id: "room-b", provider_type: "whisper_cpp", enabled: false };
    const initial = { ...config, active_provider: first.id, providers: [first, second] };
    await mount(initial);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="settings.stt.provider.label"]')!.click());
    const options = document.querySelectorAll<HTMLButtonElement>('[role="option"]');
    expect(options[0].textContent).toContain(first.id);
    expect(options[1].textContent).toContain(second.id);
    await act(async () => options[1].click());
    expect(change).toHaveBeenCalledExactlyOnceWith({ ...initial, active_provider: second.id });
});
