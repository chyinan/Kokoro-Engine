// @vitest-environment jsdom
// pattern: Imperative Shell
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { deferred } from "@/lib/chat/__tests__/harness";
import { getLatestTtsRequestId, type TtsSystemConfig } from "@/lib/kokoro-bridge";
import TtsTab from "./TtsTab";
import { TtsProviderCard } from "./TtsProviderCard";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@/lib/kokoro-bridge", async importOriginal => ({
    ...await importOriginal<typeof import("@/lib/kokoro-bridge")>(),
    getAlignmentStatus: async () => "missing",
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Test Voice feedback", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(async () => {
        vi.clearAllMocks();
        vi.mocked(invoke).mockResolvedValue(undefined);
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
        await renderProvider("browser");
    });

    async function renderProvider(ttsProviderId: string) {
        await act(async () => root.render(createElement(TtsTab, {
            ttsConfig: null, onTtsConfigChange: vi.fn(), providers: [], voices: [],
            isTtsLoading: false, onRefresh: vi.fn(), ttsEnabled: true, onTtsEnabledChange: vi.fn(),
            ttsProviderId, onTtsProviderIdChange: vi.fn(), ttsVoice: "", onTtsVoiceChange: vi.fn(),
            ttsSpeed: "1", onTtsSpeedChange: vi.fn(), ttsPitch: "1", onTtsPitchChange: vi.fn(),
        })));
    }

    it("shows the localized empty label until a provider is selected", async () => {
        const provider = () => container.querySelector("[data-select-trigger]")?.textContent;
        await renderProvider("");
        expect(provider()).toBe("settings.tts.active_settings.none");
        await renderProvider("browser");
        expect(provider()).toBe("settings.tts.active_settings.browser");
    });

    it.each([true, false])("uses the shared provider switch when enabled is %s", async enabled => {
        const onUpdate = vi.fn();
        const onToggle = vi.fn();
        await act(async () => root.render(createElement(TtsProviderCard, {
            provider: { id: "browser", provider_type: "browser", enabled, extra: {} },
            expanded: false, onToggle, onRemove: vi.fn(), onUpdate, voices: [],
        })));
        const toggle = container.querySelector<HTMLButtonElement>('.settings-switch[aria-label="browser"]')!;
        expect(toggle.parentElement?.textContent?.trim()).toBe("browser");
        expect(toggle.getAttribute("aria-checked")).toBe(String(enabled));
        act(() => toggle.click());
        expect(onUpdate).toHaveBeenCalledWith({ enabled: !enabled });
        expect(onToggle).not.toHaveBeenCalled();
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
        vi.unstubAllGlobals();
    });

    async function click(action: "test" | "stop_test") {
        const button = Array.from(container.querySelectorAll("button"))
            .find(candidate => candidate.textContent === "settings.tts.active_settings." + action);
        await act(async () => { button!.click(); });
    }

    function playbackError(requestId: string) {
        const event = "tts:playback-error";
        const callback = vi.mocked(listen).mock.calls.find(([name]) => name === event)![1];
        act(() => { callback({ event, id: 1, payload: { request_id: requestId, error: "Playback failed" } }); });
    }

    it("does not request a stop before listening, then stops only its own preview", async () => {
        const requests = vi.fn();
        window.addEventListener("kokoro-tts-stop", requests);
        try {
            await click("stop_test");
            expect(requests).not.toHaveBeenCalled();
            await click("test");
            const ownPreview = getLatestTtsRequestId();
            await click("stop_test");
            expect(requests).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
                detail: { request_id: ownPreview },
            }));
            await click("stop_test");
            expect(requests).toHaveBeenCalledOnce();
        } finally {
            window.removeEventListener("kokoro-tts-stop", requests);
        }
    });

    it("cancels just the pending preview when the panel closes", async () => {
        const requests = vi.fn();
        window.addEventListener("kokoro-tts-stop", requests);
        try {
            await click("test");
            const preview = getLatestTtsRequestId();
            await act(async () => root.render(null));
            expect(requests).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
                detail: { request_id: preview },
            }));
        } finally {
            window.removeEventListener("kokoro-tts-stop", requests);
        }
    });

    it("only displays playback failures for its current preview", async () => {
        playbackError("chat_turn");
        expect(container.querySelector('[role="alert"]')).toBeNull();
        await click("test");
        const first = getLatestTtsRequestId()!;
        await click("test");
        playbackError(first);
        expect(container.querySelector('[role="alert"]')).toBeNull();
        playbackError(getLatestTtsRequestId()!);
        expect(container.querySelector('[role="alert"]')?.textContent).toBe("Playback failed");
    });

    it.each(["test", "stop_test"] as const)("ignores a late synthesis failure after %s", async action => {
        const first = deferred<void>();
        vi.mocked(invoke).mockReturnValueOnce(first.promise);
        await click("test");
        expect(invoke).toHaveBeenCalledWith("synthesize", expect.anything(), undefined);
        await click(action);
        await act(async () => { first.reject(new Error("Older preview failed")); });
        expect(container.querySelector('[role="alert"]')).toBeNull();
    });

    it("still displays a current synthesis failure", async () => {
        vi.mocked(invoke).mockRejectedValueOnce(new Error("Current preview failed"));
        await click("test");
        expect(container.querySelector('[role="alert"]')?.textContent).toContain("Current preview failed");
    });
    const models = (id: string) => ({
        gpt_models: [`GPT_weights/${id}.ckpt`], sovits_models: [`SoVITS_weights/${id}.pth`],
    });

    async function openProvider(provider: TtsSystemConfig["providers"][number], activeId: string, voice = "") {
        vi.stubGlobal("scrollTo", vi.fn()); // Framer Motion measures the expanded form in jsdom.
        const onVoiceChange = vi.fn();
        const onChange = vi.fn<(config: TtsSystemConfig) => void>();
        function Settings() {
            const [config, setConfig] = useState<TtsSystemConfig>({
                cache: { enabled: false, max_entries: 1, ttl_secs: 60 }, queue: { max_concurrent: 1 },
                providers: [provider],
            });
            return <TtsTab ttsConfig={config} onTtsConfigChange={next => { onChange(next); setConfig(next); }} providers={[]} voices={[]}
                isTtsLoading={false} onRefresh={vi.fn()} ttsEnabled onTtsEnabledChange={vi.fn()}
                ttsProviderId={activeId} onTtsProviderIdChange={vi.fn()} ttsVoice={voice} onTtsVoiceChange={onVoiceChange}
                ttsSpeed="1" onTtsSpeedChange={vi.fn()} ttsPitch="1" onTtsPitchChange={vi.fn()} />;
        }
        await act(async () => root.render(<Settings />));
        const edit = Array.from(container.querySelectorAll("button"))
            .find(button => button.textContent === "settings.tts.manage_providers.edit")!;
        await act(async () => edit.click());
        return { onVoiceChange, provider: () => onChange.mock.lastCall![0].providers[0] };
    }

    function editInput(input: HTMLInputElement, value: string) {
        return act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
            input.dispatchEvent(new Event("input", { bubbles: true }));
        });
    }

    it("keeps optional OmniVoice settings typed and preserves unrelated fields", async () => {
        const ui = await openProvider({
            id: "voice", enabled: true, provider_type: "omnivoice",
            extra: { speed: "1.1", denoise: "off", retained: true },
        }, "voice");
        const speed = container.querySelector<HTMLInputElement>('input[placeholder="1.0"]')!;
        const denoise = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
        expect(speed.value).toBe("1.1");
        expect(denoise.checked).toBe(false);
        await act(async () => denoise.click());
        await editInput(speed, "1.2");
        expect(ui.provider().extra).toEqual({ speed: 1.2, denoise: true, retained: true });
        await editInput(speed, "");
        await editInput(container.querySelector('input[placeholder="D:/path/to/reference.wav"]')!, "C:/voice.wav");
        expect(ui.provider().extra).toEqual({ denoise: true, retained: true, ref_audio_path: "C:/voice.wav" });
    });

    it.each([true, false])("applies legacy speech model fallback to the correct voice (active: %s)", async active => {
        const ui = await openProvider({
            id: "voice", enabled: true, provider_type: "openai",
            model: "gpt-4o-mini-tts", default_voice: "voice_marin", extra: {},
        }, active ? "voice" : "browser", "marin");
        await editInput(container.querySelector('[list="tts-models-voice"]')!, "tts-1");
        expect(ui.provider().model).toBe("tts-1");
        if (active) expect(ui.onVoiceChange).toHaveBeenCalledExactlyOnceWith("alloy");
        else expect(ui.onVoiceChange).not.toHaveBeenCalled();
        expect(ui.provider().default_voice).toBe(active ? "voice_marin" : "alloy");
    });

    const retirementHint = "settings.tts.fields.openai_speech_retirement";
    const official = { id: "speech", provider_type: "openai", enabled: true, extra: {} };
    it.each([
        [undefined, undefined, true], // Rust defaults to official Speech and tts-1.
        ["https://api.openai.com/v1", "tts-1-hd", true],
        ["https://API.OPENAI.COM:443/v1", "gpt-4o-mini-tts", true],
        ["https://api.openai.com/v1", "gpt-4o-mini-tts-2025-03-20", true],
        ["https://api.openai.com/v1", "gpt-4o-mini-tts-2025-12-15", true],
        ["https://api.openai.com/v1", "gpt-4o-mini-tts-future", false],
        ["https://compatible.example/v1", "tts-1", false],
        ["https://api.openai.com.example/v1", "tts-1", false],
        ["https://api.openai.com:8880/v1", "tts-1", false],
        ["blob:https://api.openai.com/resource", "tts-1", false],
        ["https://api.openai.com@compatible.example/v1", "tts-1", false],
        ["http://localhost:8880/v1", "tts-1", false],
        ["", "tts-1", false], // An explicit empty Speech base URL does not default.
    ] as const)("scopes the Speech retirement notice to the synthesis target (%s, %s)",
        async (base_url, model, shouldWarn) => {
            const onUpdate = vi.fn();
            await act(async () => root.render(<TtsProviderCard
                provider={{ ...official, base_url, model }} expanded={false}
                activeVoice={{ value: "nova", onChange: vi.fn() }}
                onUpdate={onUpdate} voices={[]} onRemove={vi.fn()} onToggle={vi.fn()}
            />));
            expect(container.textContent?.includes(retirementHint)).toBe(shouldWarn);
            expect(onUpdate).not.toHaveBeenCalled();
            expect(invoke).not.toHaveBeenCalled();
        });

    it("shows the notice when editing an inactive Speech provider, not for Realtime", async () => {
        for (const [provider_type, warn] of [["openai", true], ["openai_realtime", false]] as const) {
            await openProvider({ ...official, provider_type, enabled: false, model: "tts-1" }, "browser");
            expect(container.textContent?.includes(retirementHint)).toBe(warn);
        }
    });

    async function openModelSettings() {
        await openProvider({ id: "local", enabled: true, provider_type: "gpt_sovits",
            extra: { install_path: "D:/A", gpt_weights: "manual.ckpt" } }, "local");
        const scan = container.querySelector<HTMLButtonElement>('button[title="Scan for models"]')!;
        const input = scan.parentElement!.querySelector("input")!;
        return {
            change: (path: string) => editInput(input, path),
            scan: () => act(async () => scan.click()),
            options: () => Array.from(container.querySelectorAll<HTMLOptionElement>("datalist option"), option => option.value),
        };
    }

    it("drops a removed provider's scan even when the replacement reuses the same ID and path", async () => {
        const old = deferred<ReturnType<typeof models>>();
        vi.mocked(invoke).mockReturnValueOnce(old.promise);
        const ui = await openProvider({
            id: "gpt_sovits", enabled: true, provider_type: "gpt_sovits", extra: { install_path: "D:/A" },
        }, "browser");
        const buttons = Array.from(container.querySelectorAll("button"));
        const done = buttons.find(button => button.textContent === "settings.tts.manage_providers.done")!;
        const add = buttons.find(button => button.textContent === "settings.tts.manage_providers.add gpt sovits")!;
        await act(async () => (done.nextElementSibling as HTMLButtonElement).click());
        await act(async () => add.click());
        await editInput(container.querySelector('input[placeholder="D:/Software/GPT-SoVITS-1007-cu124"]')!, "D:/A");
        expect(ui.provider().id).toBe("gpt_sovits");
        expect(invoke).toHaveBeenCalledExactlyOnceWith("list_gpt_sovits_models", { installPath: "D:/A" }, undefined);
        await act(async () => old.resolve(models("old")));
        expect(container.querySelector("datalist option")).toBeNull();
    });

    it("clears model suggestions on a directory edit without clearing manual weights", async () => {
        vi.mocked(invoke).mockResolvedValueOnce(models("a"));
        const ui = await openModelSettings();
        expect(ui.options()).toEqual(["GPT_weights/a.ckpt", "SoVITS_weights/a.pth"]);
        await ui.change("D:/B");
        expect(ui.options()).toEqual([]);
        expect(container.querySelector<HTMLInputElement>('[list="gpt-models-local"]')!.value).toBe("manual.ckpt");
        expect(invoke).toHaveBeenCalledTimes(1);
    });

    it("does not restore results after clearing a pending scan's directory", async () => {
        const first = deferred<ReturnType<typeof models>>();
        vi.mocked(invoke).mockReturnValueOnce(first.promise);
        const ui = await openModelSettings();
        await ui.change("");
        await act(async () => first.resolve(models("a")));
        expect(ui.options()).toEqual([]);
        expect(invoke).toHaveBeenCalledTimes(1);
    });

    it.each(["success", "failure"])("ignores an older scan's late %s", async outcome => {
        const first = deferred<ReturnType<typeof models>>();
        vi.mocked(invoke).mockReturnValueOnce(first.promise).mockResolvedValueOnce(models("b"));
        const ui = await openModelSettings();
        await ui.change("D:/B");
        await ui.scan();
        expect(invoke).toHaveBeenLastCalledWith("list_gpt_sovits_models", { installPath: "D:/B" }, undefined);
        expect(ui.options()).toEqual(["GPT_weights/b.ckpt", "SoVITS_weights/b.pth"]);
        await act(async () => {
            if (outcome === "success") first.resolve(models("a"));
            else first.reject(new Error("old scan failed"));
        });
        expect(ui.options()).toEqual(["GPT_weights/b.ckpt", "SoVITS_weights/b.pth"]);
    });

    async function openSpeechModels(type: "openai" | "openai_realtime") {
        await openProvider({ id: "voice", enabled: true, provider_type: type, extra: {},
            base_url: "https://a.example/v1", model: "manual-model" }, "browser");
        const button = container.querySelector<HTMLButtonElement>('[aria-label="settings.tts.fields.fetch_models"]')!;
        const input = container.querySelector<HTMLInputElement>('[placeholder="https://api.openai.com/v1"]')!;
        return {
            change: () => editInput(input, "https://b.example/v1"),
            button,
            fetch: () => act(async () => button.click()),
            options: () => Array.from(container.querySelectorAll<HTMLOptionElement>("#tts-models-voice option"), o => o.value),
        };
    }

    it.each(["openai", "openai_realtime"] as const)("scopes %s suggestions to the current service", async type => {
        const ui = await openSpeechModels(type);
        vi.mocked(invoke).mockResolvedValueOnce(["model-a"]);
        await ui.fetch();
        expect(ui.options()).toEqual(["model-a"]);
        await ui.change();
        expect(ui.options()).toEqual([]);
        expect(container.querySelector<HTMLInputElement>('[list="tts-models-voice"]')!.value).toBe("manual-model");
    });

    it("retries a failed model lookup and clears the prior endpoint error", async () => {
        const ui = await openSpeechModels("openai");
        vi.mocked(invoke).mockRejectedValueOnce(new Error("Endpoint A unavailable"));
        await ui.fetch();
        expect(container.querySelector('[role="alert"]')?.textContent).toContain("Endpoint A unavailable");
        expect(ui.button.disabled).toBe(false);
        vi.mocked(invoke).mockResolvedValueOnce(["recovered"]);
        await ui.fetch();
        expect(ui.options()).toEqual(["recovered"]);
        expect(container.querySelector('[role="alert"]')).toBeNull();

        vi.mocked(invoke).mockRejectedValueOnce(new Error("Endpoint A offline"));
        await ui.fetch();
        expect(container.querySelector('[role="alert"]')?.textContent).toContain("Endpoint A offline");
        await ui.change();
        expect(container.querySelector('[role="alert"]')).toBeNull();
        expect(ui.options()).toEqual([]);
    });

    it.each(["success", "failure"])("allows a fresh speech model lookup and ignores the stale %s", async outcome => {
        const ui = await openSpeechModels("openai");
        const old = deferred<string[]>();
        vi.mocked(invoke).mockReturnValueOnce(old.promise).mockResolvedValueOnce(["model-b"]);
        await ui.fetch();
        expect(ui.button.disabled).toBe(true);
        await ui.change();
        expect(ui.button.disabled).toBe(false);
        await ui.fetch();
        expect(invoke).toHaveBeenLastCalledWith("list_openai_tts_models",
            { config: expect.objectContaining({ base_url: "https://b.example/v1" }) }, undefined);
        expect(ui.options()).toEqual(["model-b"]);
        await act(async () => {
            if (outcome === "success") old.resolve(["model-a"]);
            else old.reject(new Error("Previous endpoint failed"));
        });
        expect(ui.options()).toEqual(["model-b"]);
        expect(container.querySelector('[role="alert"]')).toBeNull();
    });
});
