import type { VoiceProfile, TtsSystemConfig } from "../../../lib/kokoro-bridge";

const NEW_OPENAI_TTS_VOICES = new Set(["ballad", "verse", "marin", "cedar"]);

function isLegacyOpenAITtsModel(model?: string | null): boolean {
    const normalizedModel = model?.trim();
    return !normalizedModel || normalizedModel === "tts-1" || normalizedModel === "tts-1-hd";
}

export function isOpenAITtsModelVoiceSupported(model: string | null | undefined, voice: string): boolean {
    return !isLegacyOpenAITtsModel(model) || !NEW_OPENAI_TTS_VOICES.has(voice);
}

function getProviderConfig(providerId: string, ttsConfig?: TtsSystemConfig | null) {
    return ttsConfig?.providers.find(provider => provider.id === providerId);
}

export function isReferenceCloneProviderType(providerType?: string): boolean {
    return providerType === "gpt_sovits" || providerType === "omnivoice";
}

export function stripTtsProviderVoiceId(providerId: string, voiceId: string): string {
    return voiceId.startsWith(`${providerId}_`) ? voiceId.slice(providerId.length + 1) : voiceId;
}

export function usesShortTtsVoiceId(providerId: string, ttsConfig?: TtsSystemConfig | null): boolean {
    return usesShortVoiceIds(getProviderConfig(providerId, ttsConfig)?.provider_type);
}

function usesShortVoiceIds(providerType?: string): boolean {
    return providerType === "edge_tts"
        || providerType === "headtts"
        || providerType === "openai"
        || providerType === "openai_realtime";
}

/** Playback and provider defaults use the same IDs and language ordering. */
export function getTtsVoiceOptions(providerType: string | undefined, voices: readonly VoiceProfile[]) {
    const languages = new Set(voices.map(v => v.language).filter(lang => lang && lang !== "unknown"));
    const grouped = providerType === "edge_tts" || languages.size > 1;
    const option = (voice: VoiceProfile) => ({
        value: usesShortVoiceIds(providerType)
            ? stripTtsProviderVoiceId(voice.provider_id, voice.voice_id)
            : voice.voice_id,
        label: voice.name,
        description: grouped
            ? `${voice.gender} · ${voice.engine}`
            : voice.language ? `${voice.gender} · ${voice.language}` : voice.gender,
    });
    if (!grouped) return voices.map(option);

    const groups = new Map<string, VoiceProfile[]>();
    for (const voice of voices) {
        const language = voice.language || "Other";
        const group = groups.get(language);
        if (group) group.push(voice);
        else groups.set(language, [voice]);
    }
    return [...groups]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([language, items]) => ({ label: language.toUpperCase(), options: items.map(option) }));
}

function getDefaultTtsVoice(
    providerId: string,
    voices: ReadonlyArray<VoiceProfile>,
    ttsConfig?: TtsSystemConfig | null,
): string {
    if (providerId === "browser") return "";

    const provider = getProviderConfig(providerId, ttsConfig);
    if (provider?.provider_type === "headtts") return provider.default_voice || "af_bella";
    if (provider?.provider_type === "openai" || provider?.provider_type === "openai_realtime") {
        const defaultVoice = provider.default_voice || (provider.provider_type === "openai_realtime" ? "marin" : "alloy");
        const normalizedVoice = stripTtsProviderVoiceId(providerId, defaultVoice);
        return provider.provider_type === "openai" && !isOpenAITtsModelVoiceSupported(provider.model, normalizedVoice)
            ? "alloy"
            : normalizedVoice;
    }
    if (!provider && providerId === "openai") return "alloy";

    return voices.find(voice => voice.provider_id === providerId)?.voice_id ?? "";
}

export function normalizeTtsVoice(
    providerId: string,
    voice: string,
    voices: ReadonlyArray<VoiceProfile>,
    ttsConfig?: TtsSystemConfig | null,
): string {
    const provider = getProviderConfig(providerId, ttsConfig);
    // A template uses an explicit upstream voice; blank inherits the connection default.
    if (provider?.provider_type === "template_wav" || (!provider && providerId.startsWith("template:"))) return voice;
    if (isReferenceCloneProviderType(provider?.provider_type)) return "";
    if (!voice) {
        if (provider?.provider_type === "openai" || provider?.provider_type === "openai_realtime") {
            return getDefaultTtsVoice(providerId, voices, ttsConfig);
        }

        if (usesShortTtsVoiceId(providerId, ttsConfig)) {
            if (provider?.default_voice) return provider.default_voice;
            const preferredChineseVoice = voices.find(
                item => item.provider_id === providerId && item.voice_id.includes("zh-CN-XiaoyiNeural"),
            );
            if (preferredChineseVoice) return stripTtsProviderVoiceId(providerId, preferredChineseVoice.voice_id);
            const providerVoice = voices.find(item => item.provider_id === providerId);
            return providerVoice ? stripTtsProviderVoiceId(providerId, providerVoice.voice_id) : "";
        }

        return getDefaultTtsVoice(providerId, voices, ttsConfig);
    }

    if (providerId === "browser") return voice === "browser_default" ? voice : "";
    if (provider?.provider_type === "openai" || provider?.provider_type === "openai_realtime") {
        const normalizedVoice = stripTtsProviderVoiceId(providerId, voice);
        return provider.provider_type === "openai" && !isOpenAITtsModelVoiceSupported(provider.model, normalizedVoice)
            ? getDefaultTtsVoice(providerId, voices, ttsConfig)
            : normalizedVoice;
    }

    const matchesProvider = voices.some(item => {
        if (item.provider_id !== providerId) return false;
        return usesShortTtsVoiceId(providerId, ttsConfig)
            ? stripTtsProviderVoiceId(providerId, item.voice_id) === voice
            : item.voice_id === voice;
    });
    if (matchesProvider) return voice;

    if (usesShortTtsVoiceId(providerId, ttsConfig)) {
        if (provider?.default_voice) return provider.default_voice;
        const preferredChineseVoice = voices.find(
            item => item.provider_id === providerId && item.voice_id.includes("zh-CN-XiaoyiNeural"),
        );
        if (preferredChineseVoice) return stripTtsProviderVoiceId(providerId, preferredChineseVoice.voice_id);
    }

    return getDefaultTtsVoice(providerId, voices, ttsConfig);
}
