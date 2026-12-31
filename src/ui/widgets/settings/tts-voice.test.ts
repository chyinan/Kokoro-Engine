import { describe, expect, it } from "vitest";
import { getTtsVoiceOptions, normalizeTtsVoice, stripTtsProviderVoiceId, usesShortTtsVoiceId } from "./tts-voice";
import type { TtsSystemConfig, VoiceProfile } from "../../../lib/kokoro-bridge";

const realtimeConfig: TtsSystemConfig = {
    default_provider: "browser",
    cache: { enabled: true, max_entries: 500, ttl_secs: 3600 },
    queue: { max_concurrent: 3 },
    providers: [{
        id: "openai_realtime",
        provider_type: "openai_realtime",
        enabled: false,
        api_key_env: "OPENAI_API_KEY",
        model: "gpt-realtime-2.1-mini",
        default_voice: "marin",
        extra: { instructions: "Speak calmly", retained: true },
    }],
};

const realtimeVoices: Array<VoiceProfile> = ["marin", "cedar", "alloy"].map(voice => ({
    voice_id: `openai_realtime_${voice}`,
    name: voice,
    gender: "neutral",
    language: "multilingual",
    engine: "cloud",
    provider_id: "openai_realtime",
    extra_params: {},
}));

describe("OpenAI Realtime voice configuration", () => {
    it("stores and sends short preset IDs rather than internal provider-prefixed IDs", () => {
        expect(usesShortTtsVoiceId("openai_realtime", realtimeConfig)).toBe(true);
        expect(stripTtsProviderVoiceId("openai_realtime", "openai_realtime_cedar")).toBe("cedar");
        expect(normalizeTtsVoice("openai_realtime", "openai_realtime_cedar", realtimeVoices, realtimeConfig))
            .toBe("cedar");
    });

    it("uses the configured default voice after loading persisted settings", () => {
        expect(normalizeTtsVoice("openai_realtime", "", realtimeVoices, realtimeConfig)).toBe("marin");
        expect(realtimeConfig.providers[0].extra).toEqual({ instructions: "Speak calmly", retained: true });
    });
});

describe("TTS voice options", () => {
    it("groups Edge voices by language and keeps the original order within each language", () => {
        const voices = ["zh", "en", "en"].map((language, index) => ({
            ...realtimeVoices[index], provider_id: "edge", language, voice_id: `edge_${index}`,
        }));
        expect(getTtsVoiceOptions("edge_tts", voices)).toMatchObject([
            { label: "EN", options: [{ value: "1", description: "neutral · cloud" }, { value: "2" }] },
            { label: "ZH", options: [{ value: "0" }] },
        ]);
        expect(getTtsVoiceOptions("edge_tts", voices.slice(0, 1))).toMatchObject([{ label: "ZH" }]);
    });

    it("preserves full IDs for ordinary providers and uses short IDs for OpenAI", () => {
        const voices = realtimeVoices.slice(0, 1);
        expect(getTtsVoiceOptions("azure", voices)).toMatchObject([{ value: "openai_realtime_marin" }]);
        expect(getTtsVoiceOptions("openai_realtime", voices)).toEqual([
            { value: "marin", label: "marin", description: "neutral · multilingual" },
        ]);
    });
});

describe("local template voice identity", () => {
    it("keeps explicit upstream voice IDs and blank inherited defaults rather than choosing a catalog item", () => {
        const id = "template:local";
        const config: TtsSystemConfig = { ...realtimeConfig, providers: [{
            id, provider_type: "template_wav", enabled: true, default_voice: "speaker-a", extra: {},
        }] };
        const catalog = [{ ...realtimeVoices[0], provider_id: id, voice_id: id + "/speaker-a" }];
        expect(normalizeTtsVoice(id, "", catalog, config)).toBe("");
        expect(normalizeTtsVoice(id, "speaker-b", catalog, config)).toBe("speaker-b");
        expect(normalizeTtsVoice(id, "speaker-b", catalog, { ...config, providers: [] })).toBe("speaker-b");
    });

    it("preserves legacy non-template providers with a template-prefixed ID", () => {
        const id = "template:legacy";
        const config = { ...realtimeConfig, providers: [{
            ...realtimeConfig.providers[0], id, default_voice: "marin",
        }] };
        expect(normalizeTtsVoice(id, id + "_cedar", [], config)).toBe("cedar");
        expect(normalizeTtsVoice(id, "", [], config)).toBe("marin");
    });
});
