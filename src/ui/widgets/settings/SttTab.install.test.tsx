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

function Settings({ modelPath }: { modelPath?: string } = {}) {
    const [cfg, setCfg] = useState<SttConfig>({
        active_provider: "sensevoice_local", auto_send: false, continuous_listening: false, wake_word_enabled: false,
        providers: [{ id: "sensevoice_local", provider_type: "sensevoice_local", enabled: true, model_path: modelPath }],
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
    expect(download()).toBeUndefined();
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
    expect(container.textContent).not.toContain("settings.stt.info.sensevoice_local");
    expect(download()).toBeUndefined();
});

it("reports an installation failure and allows an explicit retry", async () => {
    install.mockRejectedValueOnce({ code: "Stt", message: "Download interrupted" });
    await mount();
    await act(async () => download()!.click());
    expect(container.querySelector('[role="alert"]')?.textContent ?? "").toContain("Download interrupted");
    await act(async () => download()!.click());
    expect(install).toHaveBeenCalledTimes(2);
    expect(download()).toBeUndefined();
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
    expect(download()).toBeUndefined();
});

it("does not offer another download when the model is already installed", async () => {
    status.mockResolvedValueOnce(installed);
    await mount();
    expect(download()).toBeUndefined();
    expect(install).not.toHaveBeenCalled();
});

it("collapses SenseVoice expert settings and paths separately without changing values", async () => {
    status.mockResolvedValueOnce(installed);
    await act(async () => root.render(<Settings modelPath="custom.onnx" />));
    expect(container.querySelector('[role="status"]')?.textContent).toContain("settings.stt.sensevoice_local.installed");
    const advanced = container.querySelector<HTMLDetailsElement>("[data-stt-advanced]")!;
    const paths = advanced.querySelector<HTMLDetailsElement>("[data-stt-custom-paths]")!;
    const threads = advanced.querySelector<HTMLInputElement>('input[type="number"]')!;
    const format = advanced.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(advanced.open).toBe(false);
    expect(paths.open).toBe(false);
    expect(threads.value).toBe("2");
    expect(format.getAttribute("aria-checked")).toBe("true");
    await act(async () => advanced.querySelector("summary")!.click());
    expect(advanced.open).toBe(true);
    expect(paths.open).toBe(false);
    expect(threads.labels?.[0]?.textContent).toContain("settings.stt.sensevoice_local.cpu_threads");
    expect(format.getAttribute("aria-describedby")).not.toBeNull();
    await act(async () => format.click());
    expect(format.getAttribute("aria-checked")).toBe("false");
    await act(async () => paths.querySelector("summary")!.click());
    expect(paths.open).toBe(true);
    const fields = [...paths.querySelectorAll<HTMLInputElement>("input")];
    expect(fields.map(field => [field.value, field.placeholder])).toEqual([
        ["custom.onnx", "model.onnx"], ["", "tokens.txt"],
    ]);
    expect(fields[0].labels?.[0]?.textContent).toBe("settings.stt.fields.model_path");
    expect(fields[1].labels?.[0]?.textContent).toBe("settings.stt.fields.tokens_path");
    await act(async () => advanced.querySelector("summary")!.click());
    expect(advanced.open).toBe(false);
    await act(async () => advanced.querySelector("summary")!.click());
    expect(format.getAttribute("aria-checked")).toBe("false");
    expect(fields[0].value).toBe("custom.onnx");
    expect(install).not.toHaveBeenCalled();
});

it("keeps wake word focus and its draft while the phrase field is hidden", async () => {
    await mount();
    const wake = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="settings.stt.wake_word.title"]')!;
    const row = wake.closest(".settings-row")!;
    expect(row.parentElement?.tagName).toBe("SECTION");
    expect(wake.getAttribute("aria-controls")).toBeNull();
    expect(row.querySelector("input")).toBeNull();

    wake.focus();
    await act(async () => wake.click());
    const group = document.getElementById(wake.getAttribute("aria-controls")!);
    const input = group?.querySelector("input")!;
    expect(row.contains(group)).toBe(true);
    expect(input.labels?.[0]?.textContent).toBe("settings.stt.wake_word.phrase");
    expect(document.activeElement).toBe(wake);
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "a new phrase");
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => wake.click());
    expect(row.querySelector("input")).toBeNull();
    await act(async () => wake.click());
    expect(row.querySelector("input")?.value).toBe("a new phrase");
    expect(document.activeElement).toBe(wake);
    expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).toEqual(["get_sensevoice_local_status"]);
});

it("shows the explicit file-transcription preset's model, endpoint and key without replacing custom values", async () => {
    const draw = (model?: string) => act(async () => root.render(
        <SttTab sttConfig={{
            active_provider: "instance-a", providers: [{ id: "instance-a", provider_type: "openai_transcribe",
                enabled: true, model, base_url: "http://localhost:7500/test" }],
            wake_word_enabled: false, continuous_listening: false, auto_send: false,
        }} onSttConfigChange={vi.fn()} voiceInterrupt={false} onVoiceInterruptChange={vi.fn()} />,
    ));
    await draw();
    expect(container.querySelector<HTMLInputElement>('input[placeholder="gpt-transcribe"]')?.value).toBe("");
    expect(container.querySelector<HTMLInputElement>('input[placeholder="https://api.openai.com/v1"]')?.value)
        .toBe("http://localhost:7500/test");
    expect(container.querySelector('input[type="password"]')).not.toBeNull();
    await draw("my-deployment-name");
    expect(container.querySelector<HTMLInputElement>('input[placeholder="gpt-transcribe"]')?.value)
        .toBe("my-deployment-name");
});
