// pattern: Imperative Shell

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
    APP_SETTING_KEYS,
    dispatchRuntimeSettingsChanged,
    readBooleanSetting,
    readJsonSetting,
    readStringSetting,
    writeBooleanSetting,
    writeStringSetting,
} from "@/lib/app-settings";
import {
    getSttConfig, getTtsConfig, listTtsProviders, listTtsVoices, saveSttConfig, saveTtsConfig,
    type CommittedCharacterRuntime, type ProviderStatus, type SttConfig, type TtsSystemConfig, type VoiceProfile,
} from "@/lib/kokoro-bridge";
import type { CharacterRuntimeOverrides } from "@/features/characters/character-runtime-overrides";
import { isSttConfigDirty, isTtsConfigDirty, isTtsParamsDirty, type TtsParamSnapshot } from "../settings-dirty-check";
import type { TtsTabProps } from "./TtsTab";
import { normalizeTtsVoice } from "./tts-voice";

// A provider refresh can finish while the user edits the preloaded draft.
// Keep those edits, taking untouched fields from the newly committed snapshot.
function retainEdits<T extends SttConfig | TtsSystemConfig | TtsParamSnapshot>(
    previous: T | null, current: T | null, saved: T,
): T {
    if (!current || !previous || previous === current) return saved;
    const next = { ...saved };
    const fields = Object.keys({ ...previous, ...current }) as (keyof T)[];
    for (const key of fields) {
        if (JSON.stringify(previous[key]) !== JSON.stringify(current[key])) next[key] = current[key];
    }
    return next;
}

function readPlayback(): TtsParamSnapshot {
    return {
        voice: readStringSetting(APP_SETTING_KEYS.ttsVoice, ""),
        speed: readStringSetting(APP_SETTING_KEYS.ttsSpeed, "1.0"),
        pitch: readStringSetting(APP_SETTING_KEYS.ttsPitch, "1.0"),
        providerId: readStringSetting(APP_SETTING_KEYS.ttsProvider, "browser"),
        enabled: readBooleanSetting(APP_SETTING_KEYS.ttsEnabled, false),
    };
}

function readPlaybackDraft(activeCharacterId?: string) {
    // The active selection can update before the new role's runtime commits.
    const committed = readJsonSetting<CommittedCharacterRuntime | null>(APP_SETTING_KEYS.characterRuntimeCache, null);
    const baseline = readPlayback();
    return { characterId: committed?.runtime?.character_id ?? activeCharacterId, baseline, value: baseline };
}

// Global provider configuration saves independently of the current character's
// playback parameters, which are committed through the panel's runtime update.
export function useSpeechSettingsDraft(
    isOpen: boolean,
    openRevisionRef: RefObject<number>,
    initialSttConfig?: SttConfig,
    activeCharacterId?: string,
) {
    const [playbackDraft, setPlaybackDraft] = useState(() => readPlaybackDraft(activeCharacterId));
    const { value: playback } = playbackDraft;
    const ownsPlayback = playbackDraft.characterId === activeCharacterId;
    const setPlayback = useCallback((update: (current: TtsParamSnapshot) => TtsParamSnapshot) => {
        setPlaybackDraft(current => current.characterId === activeCharacterId
            ? { ...current, value: update(current.value) }
            : current
        );
    }, [activeCharacterId]);
    const [voiceInterrupt, setVoiceInterrupt] = useState(() =>
        readBooleanSetting(APP_SETTING_KEYS.voiceInterrupt, false)
    );
    const baselineVoiceInterruptRef = useRef(voiceInterrupt);
    const [ttsProviders, setTtsProviders] = useState<ProviderStatus[]>([]);
    const [ttsVoices, setTtsVoices] = useState<VoiceProfile[]>([]);
    const [isTtsLoading, setIsTtsLoading] = useState(false);
    const [localTtsConfig, setLocalTtsConfig] = useState<TtsSystemConfig | null>(null);
    const [sttReadFailed, setSttReadFailed] = useState(false);
    const [localSttConfig, setLocalSttConfig] = useState<SttConfig | null>(initialSttConfig ?? null);
    const baselineTtsConfigRef = useRef<TtsSystemConfig | null>(null);
    const baselineSttConfigRef = useRef(localSttConfig);
    const ttsRefreshRevisionRef = useRef(0);

    const refresh = async () => {
        const sessionRevision = openRevisionRef.current;
        const refreshRevision = ++ttsRefreshRevisionRef.current;
        const previousTts = baselineTtsConfigRef.current;
        const previousStt = baselineSttConfigRef.current;
        setIsTtsLoading(true);
        const sttRead = getSttConfig().catch(() => null).then(sttConfig => {
            if (openRevisionRef.current !== sessionRevision || ttsRefreshRevisionRef.current !== refreshRevision
                || baselineSttConfigRef.current !== previousStt) return;
            setSttReadFailed(sttConfig === null);
            setLocalSttConfig(current => sttConfig === null ? null : retainEdits(previousStt, current, sttConfig));
            baselineSttConfigRef.current = sttConfig;
        });
        try {
            const [providers, voices, ttsConfig] = await Promise.all([
                listTtsProviders(),
                listTtsVoices(),
                getTtsConfig(),
            ]);
            if (openRevisionRef.current !== sessionRevision || ttsRefreshRevisionRef.current !== refreshRevision) return;
            // A completed save supersedes a read started before it.
            if (baselineTtsConfigRef.current === previousTts) {
                setTtsProviders(providers);
                setTtsVoices(voices);
                setLocalTtsConfig(current => retainEdits(previousTts, current, ttsConfig));
                baselineTtsConfigRef.current = ttsConfig;
            }
        } catch (e) {
            console.error("[SettingsPanel] Failed to fetch TTS settings:", e);
        } finally {
            if (openRevisionRef.current === sessionRevision && ttsRefreshRevisionRef.current === refreshRevision) {
                setIsTtsLoading(false);
            }
        }
        await sttRead;
    };

    useEffect(() => {
        if (!isOpen) return;
        setLocalTtsConfig(baselineTtsConfigRef.current);
        setLocalSttConfig(baselineSttConfigRef.current);
        setPlaybackDraft(readPlaybackDraft(activeCharacterId));
        baselineVoiceInterruptRef.current = readBooleanSetting(APP_SETTING_KEYS.voiceInterrupt, false);
        setVoiceInterrupt(baselineVoiceInterruptRef.current);
        void refresh();
    }, [isOpen]);

    useEffect(() => {
        const sync = (event: Event) => {
            const characterId = (event as CustomEvent<CommittedCharacterRuntime>).detail?.runtime?.character_id;
            if (!characterId) return;
            const baseline = readPlayback();
            setPlaybackDraft(current => ({
                characterId, baseline,
                value: current.characterId === characterId
                    ? retainEdits(current.baseline, current.value, baseline)
                    : baseline,
            }));
        };
        window.addEventListener("kokoro-character-runtime-changed", sync);
        return () => window.removeEventListener("kokoro-character-runtime-changed", sync);
    }, []);

    useEffect(() => {
        if (ttsVoices.length === 0) return;
        setPlayback(current => {
            const voice = normalizeTtsVoice(current.providerId, current.voice, ttsVoices, localTtsConfig);
            return current.voice === voice ? current : { ...current, voice };
        });
    }, [playback.providerId, ttsVoices, localTtsConfig, setPlayback]);

    const reset = () => {
        setPlaybackDraft(current => ({ ...current, value: current.baseline }));
        setLocalTtsConfig(baselineTtsConfigRef.current);
        setLocalSttConfig(baselineSttConfigRef.current);
        setVoiceInterrupt(baselineVoiceInterruptRef.current);
    };

    // Capture both revisions at the start of a panel save, before the character
    // and vision writes yield to a possible close, reopen or manual refresh.
    const captureRead = () => ({ session: openRevisionRef.current, refresh: ttsRefreshRevisionRef.current });

    const saveStt = async (read: ReturnType<typeof captureRead>) => {
        const voiceInterruptDirty = voiceInterrupt !== baselineVoiceInterruptRef.current;
        const sttConfigDirty = isSttConfigDirty(
            baselineSttConfigRef.current,
            localSttConfig,
            baselineVoiceInterruptRef.current,
            baselineVoiceInterruptRef.current,
        );
        if (sttConfigDirty && localSttConfig) {
            await saveSttConfig(localSttConfig);
            const activeSttProvider = localSttConfig.providers?.find(p => p.id === localSttConfig.active_provider);
            writeBooleanSetting(APP_SETTING_KEYS.sttEnabled, activeSttProvider?.enabled === true);
            writeBooleanSetting(APP_SETTING_KEYS.sttAutoSend, localSttConfig.auto_send);
            writeStringSetting(APP_SETTING_KEYS.sttLanguage, localSttConfig.language || "");
            writeBooleanSetting(APP_SETTING_KEYS.sttContinuousListening, localSttConfig.continuous_listening);
            writeBooleanSetting(APP_SETTING_KEYS.wakeWordEnabled, localSttConfig.wake_word_enabled);
            writeStringSetting(APP_SETTING_KEYS.wakeWord, localSttConfig.wake_word || "");
            const previousBaseline = baselineSttConfigRef.current;
            baselineSttConfigRef.current = { ...localSttConfig };
            if (read.session !== openRevisionRef.current || read.refresh !== ttsRefreshRevisionRef.current) {
                setLocalSttConfig(current => retainEdits(previousBaseline, current, localSttConfig));
            }
        }
        if (voiceInterruptDirty) {
            writeBooleanSetting(APP_SETTING_KEYS.voiceInterrupt, voiceInterrupt);
            baselineVoiceInterruptRef.current = voiceInterrupt;
        }
        if (sttConfigDirty || voiceInterruptDirty) {
            dispatchRuntimeSettingsChanged("stt");
        }
    };

    const saveTts = async (read: ReturnType<typeof captureRead>) => {
        if (!localTtsConfig || !isTtsConfigDirty(baselineTtsConfigRef.current, localTtsConfig)) return;
        const config = {
            ...localTtsConfig,
            providers: localTtsConfig.providers.map(provider => {
                if (!ownsPlayback || provider.id !== playback.providerId ||
                    !["openai", "openai_realtime", "edge_tts"].includes(provider.provider_type)) {
                    return provider;
                }
                return { ...provider, default_voice: playback.voice || null };
            }),
        };
        await saveTtsConfig(config);
        const previous = read.session !== openRevisionRef.current || read.refresh !== ttsRefreshRevisionRef.current
            ? baselineTtsConfigRef.current : localTtsConfig;
        setLocalTtsConfig(current => retainEdits(previous, current, config));
        baselineTtsConfigRef.current = config;
        const [providers, voices] = await Promise.all([listTtsProviders(), listTtsVoices()]);
        if (baselineTtsConfigRef.current !== config || read.session !== openRevisionRef.current) return;
        setTtsProviders(providers);
        setTtsVoices(voices);
    };

    const runtimeChange = (): CharacterRuntimeOverrides["tts"] => {
        if (!ownsPlayback || !isTtsParamsDirty(playbackDraft.baseline, playback)) return;
        const provider = localTtsConfig?.providers?.find(item => item.id === playback.providerId);
        return {
            enabled: playback.enabled,
            providerId: playback.providerId || null,
            providerType: provider?.provider_type ?? null,
            voice: playback.voice || null,
            speed: Number.parseFloat(playback.speed) || 1,
            pitch: Number.parseFloat(playback.pitch) || 1,
        };
    };

    const commitPlayback = () => setPlaybackDraft(current => current.characterId === activeCharacterId
        ? { ...current, baseline: playback }
        : current
    );
    const ttsProps: TtsTabProps = {
        ttsConfig: localTtsConfig,
        committedTtsConfig: baselineTtsConfigRef.current,
        onTtsConfigChange: setLocalTtsConfig,
        providers: ttsProviders,
        voices: ttsVoices,
        isTtsLoading,
        onRefresh: refresh,
        ttsEnabled: playback.enabled,
        onTtsEnabledChange: enabled => setPlayback(current => ({ ...current, enabled })),
        ttsProviderId: playback.providerId,
        onTtsProviderIdChange: providerId => setPlayback(current => ({ ...current, providerId })),
        ttsVoice: playback.voice,
        onTtsVoiceChange: voice => setPlayback(current => ({ ...current, voice })),
        ttsSpeed: playback.speed,
        onTtsSpeedChange: speed => setPlayback(current => ({ ...current, speed })),
        ttsPitch: playback.pitch,
        onTtsPitchChange: pitch => setPlayback(current => ({ ...current, pitch })),
    };
    const sttProps = localSttConfig && {
        sttConfig: localSttConfig,
        onSttConfigChange: setLocalSttConfig,
        voiceInterrupt,
        onVoiceInterruptChange: setVoiceInterrupt,
    };
    return { ttsProps, sttProps, sttReadFailed, captureRead, saveStt, saveTts, runtimeChange, commitPlayback, reset };
}
