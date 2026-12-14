// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { deferred } from "@/lib/chat/__tests__/harness";
import type { SttConfig } from "@/lib/kokoro-bridge";
import SttTab from "./SttTab";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.scrollTo = vi.fn();

const missing = { installed: false, install_dir: "example", model_path: "model.onnx", tokens_path: "tokens.txt" };
const installed = { ...missing, installed: true };

function Settings() {
    const [cfg, setCfg] = useState<SttConfig>({
        active_provider: "sensevoice_local", auto_send: false, continuous_listening: false, wake_word_enabled: false,
        providers: [{ id: "sensevoice_local", provider_type: "sensevoice_local", enabled: true }],
    });
    return <SttTab sttConfig={cfg} onSttConfigChange={setCfg} voiceInterrupt={false} onVoiceInterruptChange={vi.fn()} />;
}

let root: Root;
let container: HTMLDivElement;
const status = vi.fn(async () => missing);
const install = vi.fn(async () => installed);

beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    status.mockReset();
    install.mockReset();
    vi.mocked(invoke).mockImplementation(async name => {
        if (name === "get_sensevoice_local_status") return status();
        if (name === "download_sensevoice_local_model") return install();
        throw new Error("Unexpected command: " + name);
    });
    vi.mocked(listen).mockResolvedValue(() => {});
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
});

const mount = () => act(async () => root.render(<Settings />));
const download = () => Array.from(container.querySelectorAll("button"))
    .find(button => button.textContent === "settings.stt.sensevoice_local.download");
const toggle = () => act(async () => container.querySelector("button")!.click());

it("keeps one installation when voice input is disabled and re-enabled", async () => {
    const task = deferred<typeof installed>();
    install.mockReturnValue(task.promise);
    await mount();
    await act(async () => download()!.click());
    await toggle();
    expect(container.textContent).not.toContain("settings.stt.sensevoice_local.install_title");
    await toggle();
    await act(async () => download()?.click());
    await act(async () => task.resolve(installed));
    expect(install).toHaveBeenCalledTimes(1);
    expect(download()?.disabled).toBe(true);
});

it("follows the same installation after closing and reopening settings", async () => {
    const task = deferred<typeof installed>();
    install.mockReturnValueOnce(task.promise);
    await mount();
    await act(async () => download()!.click());
    await act(async () => root.render(null));
    await mount();
    const calls = vi.mocked(listen).mock.calls;
    const [event, notify] = calls[calls.length - 1];
    expect(event).toBe("stt:sensevoice-local-progress");
    await act(async () => notify({ event, id: 1, payload: { stage: "extracting", downloaded_bytes: 75, total_bytes: 75 } }));
    const extracting = container.textContent?.includes("settings.stt.sensevoice_local.extracting");
    await act(async () => task.resolve(installed));
    expect(extracting).toBe(true);
    expect(container.textContent).toContain("settings.stt.sensevoice_local.installed");
    expect(download()?.disabled).toBe(true);
});

it("reports an installation failure and allows an explicit retry", async () => {
    install.mockRejectedValueOnce({ code: "Stt", message: "Download interrupted" });
    await mount();
    await act(async () => download()!.click());
    expect(container.querySelector('[role="alert"]')?.textContent ?? "").toContain("Download interrupted");
    await act(async () => download()!.click());
    expect(install).toHaveBeenCalledTimes(2);
    expect(download()?.disabled).toBe(true);
    expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("disposes a progress subscription that resolves after leaving the panel", async () => {
    const pending = deferred<() => void>();
    const stop = vi.fn();
    vi.mocked(listen).mockReturnValueOnce(pending.promise);
    await mount();
    await toggle();
    await act(async () => pending.resolve(stop));
    expect(stop).toHaveBeenCalledOnce();
});

it("ignores an older status read after successful installation", async () => {
    const first = deferred<typeof missing>();
    status.mockReturnValueOnce(first.promise);
    await mount();
    await act(async () => download()!.click());
    await act(async () => first.resolve(missing));
    expect(download()?.disabled).toBe(true);
});

it("does not offer another download when the model is already installed", async () => {
    status.mockResolvedValueOnce(installed);
    await mount();
    expect(download()?.disabled).toBe(true);
    await act(async () => download()!.click());
    expect(install).not.toHaveBeenCalled();
});
