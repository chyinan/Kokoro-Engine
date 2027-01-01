// @vitest-environment jsdom
import { APP_SETTING_KEYS } from "@/lib/app-settings";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
    getSttConfig, getTtsConfig, saveSttConfig, saveTtsConfig, saveLlmConfig,
    type SttConfig, type TtsSystemConfig,
} from "@/lib/kokoro-bridge";
import { useProviderSettingsDraft } from "./useProviderSettingsDraft";
import { useSpeechSettingsDraft } from "./useSpeechSettingsDraft";

vi.mock("@/lib/kokoro-bridge", () => ({
    listTtsProviders: async () => [], listTtsVoices: async () => [],
    getTtsConfig: vi.fn(), getSttConfig: vi.fn(),
    saveTtsConfig: vi.fn(), saveSttConfig: vi.fn(), saveLlmConfig: vi.fn(),
}));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const stt: SttConfig = {
    active_provider: "browser", providers: [], auto_send: false, language: "en",
    continuous_listening: false, wake_word_enabled: false,
};
const tts: TtsSystemConfig = {
    providers: [], cache: { enabled: true, max_entries: 100, ttl_secs: 3600 }, queue: { max_concurrent: 2 },
};
const llm = { active_provider: "original", providers: [] };

let root: Root;
let speech: ReturnType<typeof useSpeechSettingsDraft>;
let providers: ReturnType<typeof useProviderSettingsDraft>;
function Panel() {
    speech = useSpeechSettingsDraft(true, useRef(1), stt);
    providers = useProviderSettingsDraft({ isOpen: true, llmConfig: llm });
    return null;
}

beforeEach(() => {
    localStorage.clear();
    root = createRoot(document.createElement("div"));
    vi.mocked(getTtsConfig).mockResolvedValue(tts);
    vi.mocked(getSttConfig).mockResolvedValue(stt);
});
afterEach(() => {
    act(() => root.unmount());
    vi.resetAllMocks();
});

it("uses the preloaded STT baseline while the first refresh is still pending", async () => {
    let finish!: (config: SttConfig) => void;
    vi.mocked(getSttConfig).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await act(async () => root.render(<Panel />));
    await act(async () => speech.saveStt(speech.captureRead()));
    expect(saveSttConfig).not.toHaveBeenCalled();

    act(() => speech.sttProps!.onSttConfigChange({ ...stt, auto_send: true }));
    await act(async () => finish({ ...stt, language: "ja" }));
    expect(speech.sttProps!.sttConfig).toMatchObject({ auto_send: true, language: "ja" });
    await act(async () => speech.saveStt(speech.captureRead()));
    await act(async () => speech.saveStt(speech.captureRead()));
    expect(saveSttConfig).toHaveBeenCalledExactlyOnceWith({ ...stt, language: "ja", auto_send: true });
});

it("a failed STT read cannot block normal TTS or persist a stale input route", async () => {
    vi.mocked(getSttConfig).mockRejectedValueOnce(new Error("invalid STT settings"));
    await act(async () => root.render(<Panel />));
    expect(speech.sttReadFailed).toBe(true);
    expect(speech.sttProps).toBeNull();
    expect(speech.ttsProps.ttsConfig).toEqual(tts);
    const edited = { ...tts, queue: { max_concurrent: 3 } };
    act(() => speech.ttsProps.onTtsConfigChange(edited));
    await act(async () => speech.saveTts(speech.captureRead()));
    await act(async () => speech.saveStt(speech.captureRead()));
    expect(saveTtsConfig).toHaveBeenCalledExactlyOnceWith(edited);
    expect(saveSttConfig).not.toHaveBeenCalled();
});

it("keeps a committed TTS edit when an earlier provider refresh returns", async () => {
    await act(async () => root.render(<Panel />));
    let finish!: (config: TtsSystemConfig) => void;
    vi.mocked(getTtsConfig).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    act(() => { speech.ttsProps.onRefresh(); });
    const edited = { ...tts, queue: { max_concurrent: 3 } };
    act(() => speech.ttsProps.onTtsConfigChange(edited));
    await act(async () => speech.saveTts(speech.captureRead()));
    await act(async () => finish(tts));
    expect(speech.ttsProps.ttsConfig).toEqual(edited);
    await act(async () => speech.saveTts(speech.captureRead()));
    expect(saveTtsConfig).toHaveBeenCalledExactlyOnceWith(edited);
});

it("advances the footer baseline after an API tab save and can save the original value again", async () => {
    await act(async () => root.render(<Panel />));
    providers.apiProps.onConfigSaved({ ...llm, active_provider: "updated" });
    await providers.saveLlm();
    expect(saveLlmConfig).not.toHaveBeenCalled();
    providers.apiProps.onConfigChange(llm);
    await providers.saveLlm();
    expect(saveLlmConfig).toHaveBeenCalledExactlyOnceWith(llm);
});

function RoleSpeechPanel({ id }: { id: string }) {
    speech = useSpeechSettingsDraft(true, useRef(1), stt, id);
    return null;
}

it("saves a global provider edit during a role switch without grafting the old role's playback voice", async () => {
    localStorage.setItem(APP_SETTING_KEYS.ttsProvider, "edge");
    localStorage.setItem(APP_SETTING_KEYS.ttsVoice, "role-a-current-voice");
    const baseline: TtsSystemConfig = {
        ...tts,
        providers: [{ id: "edge", enabled: true, provider_type: "edge_tts", default_voice: "global-voice", extra: {} }],
    };
    vi.mocked(getTtsConfig).mockResolvedValueOnce(baseline);
    await act(async () => root.render(<RoleSpeechPanel id="role-a" />));
    const edited = { ...baseline, queue: { max_concurrent: 3 } };
    await act(async () => {
        speech.ttsProps.onTtsVoiceChange("unsaved-role-a-voice");
        speech.ttsProps.onTtsConfigChange(edited);
    });
    await act(async () => root.render(<RoleSpeechPanel id="role-b" />));
    await act(async () => speech.saveTts(speech.captureRead()));
    expect(saveTtsConfig).toHaveBeenCalledExactlyOnceWith(edited);
});
