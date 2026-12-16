// pattern: Imperative Shell

import { events } from "@/lib/generated/ipc";
import { useState, useEffect, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { clsx } from "clsx";
import { X, Key, User, Volume2, Package, Image, PersonStanding, Save, Check, Sparkles, Brain, Mic, Eye, Server, Bot, Shield, HardDrive, Ghost, Info } from "lucide-react";
import { ModList } from "../mods/ModList";
import ContentLibrary from "./ContentLibrary";
import { Select } from "@/components/ui/select";
import CharacterManager, { type CharacterManagerRef, type CharacterSaveResult } from "./CharacterManager";
import type { CharacterRuntimeOverrides } from "../../features/characters/character-runtime-overrides";
import ImageGenSettings from "./ImageGenSettings";
import MemoryPanel from "./MemoryPanel";
import ApiTab from "./settings/ApiTab";
import TtsTab from "./settings/TtsTab";
import SttTab from "./settings/SttTab";
import ModelTab from "./settings/ModelTab";
import BackgroundTab from "./settings/BackgroundTab";
import VisionTab from "./settings/VisionTab";
import McpTab from "./settings/McpTab";
import BotTab from "./settings/BotTab";
import { JailbreakTab } from "./settings/JailbreakTab";
import { BackupTab } from "./settings/BackupTab";
import PetTab from "./settings/PetTab";
import AboutTab from "./settings/AboutTab";
import { normalizeTtsVoice } from "./settings/tts-voice";
import { rebaseBotConfig, type BotConfigConflictReview } from "./settings/bot-config-draft";
import { useTranslation } from "react-i18next";
import {
    setUserLanguage,
    listTtsProviders,
    listTtsVoices,
    getTtsConfig,
    saveTtsConfig,
    saveImageGenConfig,
    getSttConfig,
    saveSttConfig,
    getBotConfig,
    saveBotConfig,
    saveLlmConfig,
    saveVisionConfig,
    getJailbreakPrompt,
    setJailbreakPrompt,
    getAutoBackupConfig,
    saveAutoBackupConfig,
    getKokoroErrorMessage,
    isKokoroErrorCode,
} from "../../lib/kokoro-bridge";
import {
    isAutoBackupConfigDirty,
    isBackgroundConfigDirty,
    isBotConfigDirty,
    isImageGenConfigDirty,
    isJailbreakPromptDirty,
    isLlmConfigDirty,
    isRuntimeDirty,
    isSttConfigDirty,
    isTtsConfigDirty,
    isTtsParamsDirty,
    isVisionConfigDirty,
    type TtsParamSnapshot,
} from "./settings-dirty-check";
import type {
    ProviderStatus,
    VoiceProfile,
    TtsSystemConfig,
    ImageGenSystemConfig,
    SttConfig,
    BotConfig,
    BotStatus,
    AutoBackupConfig,
    TelegramConfig,
    TelegramStatus,
    Live2dModelInfo,
    LlmConfig,
    VisionConfig,
    McpServerStatus,
    ModManifest,
    GptSovitsModels,
    MemoryRecord,
    CharacterRecord,
    CommittedCharacterRuntime,
} from "../../lib/kokoro-bridge";
import { normalizeBackgroundConfigForImageCount, type BackgroundConfig } from "../hooks/useBackgroundSlideshow";
import type { Live2DDisplayMode } from "../../features/live2d/Live2DViewer";
import {
    APP_SETTING_KEYS,
    dispatchRuntimeSettingsChanged,
    readBooleanSetting,
    readStringSetting,
    writeBooleanSetting,
    writeStringSetting,
} from "../../lib/app-settings";
import {
    SETTINGS_GROUPS,
    SETTINGS_TAB_IDS,
    getSettingsGroupForTab,
    type SettingsTabId,
} from "./settings/settings-groups";
export type { SettingsTabId } from "./settings/settings-groups";

const SETTINGS_TAB_ID_SET = new Set<string>(SETTINGS_TAB_IDS);

export function normalizeSettingsTabId(tab: string | null | undefined): SettingsTabId {
    if (tab === "telegram") {
        return "bot";
    }
    return tab && SETTINGS_TAB_ID_SET.has(tab) ? (tab as SettingsTabId) : "bg";
}

export interface BackgroundControls {
    config: BackgroundConfig;
    setConfig: (update: Partial<BackgroundConfig>) => void;
    images: string[];
    importFiles: (files: FileList) => Promise<number>;
    removeImage: (index: number) => Promise<void>;
    clearImages: () => Promise<void>;
    imageCount: number;
}

interface SettingsPanelProps {
    isOpen: boolean;
    onClose: () => void;
    activeTab?: SettingsTabId;
    onActiveTabChange?: (tab: SettingsTabId) => void;
    backgroundControls: BackgroundControls;
    displayMode: Live2DDisplayMode;
    onDisplayModeChange: (mode: Live2DDisplayMode) => void;
    customModelPath: string | null;
    onCustomModelChange: (path: string | null) => void;
    gazeTracking?: boolean;
    onGazeTrackingChange?: (enabled: boolean) => void;
    renderFps: number;
    onRenderFpsChange: (fps: number) => void;
    // Optional props for external state management (Mod support)
    availableModels?: Live2dModelInfo[];
    responseLanguage?: string;
    ttsConfig?: TtsSystemConfig;
    llmConfig?: LlmConfig;
    onLlmConfigSaved?: (cfg: LlmConfig) => void;
    sttConfig?: SttConfig;
    visionConfig?: VisionConfig;
    onVisionConfigChange?: (cfg: VisionConfig) => void;
    imageGenConfig?: ImageGenSystemConfig;
    telegramConfig?: TelegramConfig;
    botConfig?: BotConfig;
    botStatus?: BotStatus;
    autoBackupConfig?: AutoBackupConfig;
    backupStatus?: unknown;
    mcpServers?: McpServerStatus[];
    modList?: ModManifest[];
    ttsProviders?: ProviderStatus[];
    ttsVoices?: VoiceProfile[];
    // Dynamic State
    voiceInterrupt?: boolean;
    onVoiceInterruptChange?: (v: boolean) => void;
    fetchedLlmModels?: string[];
    scannedTtsModels?: Record<string, GptSovitsModels>;
    // New: Full Parity Props
    memoryList?: MemoryRecord[];
    memoryTotal?: number;
    sdModels?: string[];
    capturedScreenUrl?: string | null;
    userLanguage?: string;
    activeCharacterId?: string;
    characterToEditId?: string | null;
    onActivateCharacter: (characterId: string) => Promise<void>;
    onCharacterRuntimeChange: (overrides: Readonly<CharacterRuntimeOverrides>) => Promise<void>;
    onCharactersChanged?: (characters: ReadonlyArray<CharacterRecord>) => void;
    onCharacterCatalogChanged?: () => Promise<void> | void;
    characters?: CharacterRecord[];
    resolveAvatarUrl?: (path: string) => string;
    // User Profile
    userName?: string;
    userPersona?: string;
    proactiveEnabled?: boolean;
    initialTelegramStatus?: TelegramStatus | null;
}

const tabs: { id: SettingsTabId; label: string; icon: typeof Key }[] = [
    // 核心体验
    { id: "persona", label: "settings.tabs.persona", icon: User },
    { id: "model", label: "settings.tabs.model", icon: PersonStanding },
    { id: "tts", label: "settings.tabs.tts", icon: Volume2 },
    { id: "stt", label: "settings.tabs.stt", icon: Mic },
    { id: "bg", label: "settings.tabs.bg", icon: Image },
    { id: "imagegen", label: "settings.tabs.imagegen", icon: Sparkles },
    // AI 能力扩展
    { id: "vision", label: "settings.tabs.vision", icon: Eye },
    { id: "memory", label: "settings.tabs.memory", icon: Brain },
    { id: "mcp", label: "settings.tabs.mcp", icon: Server },
    // 外部集成
    { id: "mods", label: "settings.tabs.mods", icon: Package },
    { id: "bot", label: "settings.tabs.bot", icon: Bot },
    // 系统 / 高级
    { id: "api", label: "settings.tabs.api", icon: Key },
    { id: "jailbreak", label: "settings.tabs.jailbreak", icon: Shield },
    { id: "pet", label: "settings.tabs.pet", icon: Ghost },
    { id: "backup", label: "settings.tabs.backup", icon: HardDrive },
    { id: "about", label: "settings.tabs.about", icon: Info },
];

const APP_LANGUAGE_OPTIONS = [
    { value: "en", label: "English" },
    { value: "zh", label: "简体中文" },
    { value: "zh-TW", label: "繁體中文" },
    { value: "ja", label: "日本語" },
    { value: "ko", label: "한국어" },
    { value: "ru", label: "Русский" },
];

function getAppLanguageSelectValue(language: string | undefined) {
    const normalized = language?.trim().toLowerCase() ?? "";
    if (
        normalized.startsWith("zh-tw") ||
        normalized.startsWith("zh-hant") ||
        normalized.startsWith("zh-hk") ||
        normalized.startsWith("zh-mo")
    ) {
        return "zh-TW";
    }

    const base = normalized.split("-")[0];
    return APP_LANGUAGE_OPTIONS.some(option => option.value === base) ? base : "en";
}

export default function SettingsPanel({ isOpen, onClose, activeTab: activeTabProp, onActiveTabChange, backgroundControls, displayMode, onDisplayModeChange, customModelPath, onCustomModelChange: _onCustomModelChange, gazeTracking: gazeTrackingProp, onGazeTrackingChange, renderFps, onRenderFpsChange, sttConfig: sttConfigProp, voiceInterrupt: _voiceInterruptProp, imageGenConfig: imageGenConfigProp, llmConfig: llmConfigProp, onLlmConfigSaved, visionConfig: visionConfigProp, mcpServers: mcpServersProp, characters: charactersProp, resolveAvatarUrl, initialTelegramStatus, onVisionConfigChange, onActivateCharacter, onCharacterRuntimeChange, onCharactersChanged, onCharacterCatalogChanged, characterToEditId, activeCharacterId }: SettingsPanelProps) {
    const { t, i18n } = useTranslation();
    const [internalActiveTab, setInternalActiveTab] = useState<SettingsTabId>(() => {
        const saved = readStringSetting(APP_SETTING_KEYS.settingsActiveTab, "");
        return normalizeSettingsTabId(saved);
    });
    const activeTab = activeTabProp ?? internalActiveTab;
    const handleActiveTabChange = (tab: SettingsTabId) => {
        if (activeTabProp === undefined) {
            setInternalActiveTab(tab);
        }
        onActiveTabChange?.(tab);
    };
    const bg = backgroundControls;
    const overlayRef = useRef<HTMLDivElement>(null);
    const latestLlmConfigRef = useRef<LlmConfig | null>(llmConfigProp ?? null);
    const bgConfigDirtyRef = useRef(false);
    const characterManagerRef = useRef<CharacterManagerRef | null>(null);

    // ── Local Buffer State ───────────────────────────────
    // We hold changes locally until "Save" is clicked.

    // Display & Model
    const [localDisplayMode, setLocalDisplayMode] = useState(displayMode);
    const [localCustomModelPath, setLocalCustomModelPath] = useState(customModelPath);
    const [localGazeTracking, setLocalGazeTracking] = useState(gazeTrackingProp ?? true);

    // Background Config
    const [localBgConfig, setLocalBgConfig] = useState<BackgroundConfig>(() => ({
        ...normalizeBackgroundConfigForImageCount(bg.config, bg.imageCount),
    }));

    // Vision Config
    const [localVisionConfig, setLocalVisionConfig] = useState<VisionConfig | null>(visionConfigProp ?? null);

    // Jailbreak Prompt
    const [localJailbreakPrompt, setLocalJailbreakPrompt] = useState("");
    const [isJailbreakLoading, setIsJailbreakLoading] = useState(true);

    // Save error feedback
    const [saveError, setSaveError] = useState<string | null>(null);
    const [settingsWritePending, setSettingsWritePending] = useState(false);
    const settingsWritePendingRef = useRef(false);

    // Render FPS
    const [localRenderFps, setLocalRenderFps] = useState(renderFps);

    // Auto Backup Config
    const [autoBackupSettings, setAutoBackupSettings] = useState<{
        baseline: AutoBackupConfig | null;
        draft: AutoBackupConfig | null;
    }>({ baseline: null, draft: null });
    const localAutoBackupConfig = autoBackupSettings.draft;
    const recordAutoBackupSave = (config: AutoBackupConfig) =>
        setAutoBackupSettings(current => ({ ...current, baseline: config }));
    const [isAutoBackupLoading, setIsAutoBackupLoading] = useState(true);
    const openRevisionRef = useRef(0);
    const activeCharacterIdRef = useRef(activeCharacterId);
    activeCharacterIdRef.current = activeCharacterId;
    // Initial loads belong to the panel. Save and conflict-review callbacks
    // also expire on a character change, even for an A → B → A switch.
    const writeRevisionRef = useRef(0);
    const previousActiveCharacterIdRef = useRef(activeCharacterId);
    const ttsRefreshRevisionRef = useRef(0);
    const sttCommitRevisionRef = useRef(0);
    const botRefreshRevisionRef = useRef(0);
    const pendingRuntimePersonaRef = useRef<{ characterId: string; persona: string } | null>(null);

    // Baseline snapshots (recorded when opening Settings to support dirty checking and cancel reset)
    const baselineDisplayModeRef = useRef(displayMode);
    const baselineCustomModelPathRef = useRef(customModelPath);
    const baselineGazeTrackingRef = useRef(gazeTrackingProp ?? true);
    const baselineRenderFpsRef = useRef(renderFps);
    const baselineBgConfigRef = useRef(localBgConfig);
    const baselineTtsParamsRef = useRef<TtsParamSnapshot>({
        enabled: false,
        providerId: "browser",
        voice: "",
        speed: "1.0",
        pitch: "1.0",
    });
    const baselineTtsConfigRef = useRef<TtsSystemConfig | null>(null);
    const baselineSttConfigRef = useRef<SttConfig | null>(null);
    const baselineVoiceInterruptRef = useRef(false);
    const baselineImageGenConfigRef = useRef<ImageGenSystemConfig | null>(imageGenConfigProp ?? null);
    const baselineLlmConfigRef = useRef<LlmConfig | null>(null);
    const baselineVisionConfigRef = useRef<VisionConfig | null>(null);
    const baselineVisionEnabledRef = useRef(false);
    const baselineUserLangRef = useRef("");
    const baselineJailbreakPromptRef = useRef("");
    const [botSettings, setBotSettings] = useState<{
        baseline: BotConfig | null;
        draft: BotConfig | null;
        conflict?: { kind: "stale" } | ({ kind: "overlap" } & BotConfigConflictReview);
    }>({ baseline: null, draft: null });
    const localBotConfig = botSettings.draft;
    const botConflictReview = botSettings.conflict?.kind === "overlap" ? botSettings.conflict : undefined;

    // Sync local state only when the panel opens; while editing, keep local form state authoritative.
    useEffect(() => {
        writeRevisionRef.current++;
        if (isOpen) {
            setLocalDisplayMode(displayMode);
            setLocalCustomModelPath(customModelPath);
            latestLlmConfigRef.current = llmConfigProp ?? null;
            setLocalGazeTracking(gazeTrackingProp ?? true);
            setLocalRenderFps(renderFps);
            bgConfigDirtyRef.current = false;
            const currentBg = { ...normalizeBackgroundConfigForImageCount(bg.config, bg.imageCount) };
            setLocalBgConfig(currentBg);

            const voice = readStringSetting(APP_SETTING_KEYS.ttsVoice, "");
            const speed = readStringSetting(APP_SETTING_KEYS.ttsSpeed, "1.0");
            const pitch = readStringSetting(APP_SETTING_KEYS.ttsPitch, "1.0");
            const provider = readStringSetting(APP_SETTING_KEYS.ttsProvider, "browser");
            const enabled = readBooleanSetting(APP_SETTING_KEYS.ttsEnabled, false);
            const vision = readBooleanSetting(APP_SETTING_KEYS.visionEnabled, false);
            const voiceInt = readBooleanSetting(APP_SETTING_KEYS.voiceInterrupt, false);
            const respLang = readStringSetting(APP_SETTING_KEYS.responseLanguage, "");
            const uLang = readStringSetting(APP_SETTING_KEYS.userLanguage, "");

            setTtsVoice(voice);
            setTtsSpeed(speed);
            setTtsPitch(pitch);
            setTtsProviderId(provider);
            setTtsEnabled(enabled);
            setVisionEnabled(vision);
            setVoiceInterrupt(voiceInt);
            setResponseLanguageDraft({ characterId: activeCharacterId, baseline: respLang, value: respLang });
            setUserLang(uLang);
            setBotSettings({ baseline: null, draft: null });
            setLocalVisionConfig(visionConfigProp ?? null);

            // Record baseline snapshots
            baselineDisplayModeRef.current = displayMode;
            baselineCustomModelPathRef.current = customModelPath;
            baselineGazeTrackingRef.current = gazeTrackingProp ?? true;
            baselineRenderFpsRef.current = renderFps;
            baselineBgConfigRef.current = currentBg;
            baselineTtsParamsRef.current = {
                enabled,
                providerId: provider,
                voice,
                speed,
                pitch,
            };
            baselineVisionEnabledRef.current = vision;
            baselineVoiceInterruptRef.current = voiceInt;
            baselineUserLangRef.current = uLang;
            setLocalImageGenConfig(baselineImageGenConfigRef.current);
            baselineLlmConfigRef.current = llmConfigProp ?? null;
            baselineVisionConfigRef.current = visionConfigProp ?? null;

            const currentRevision = ++openRevisionRef.current;
            setIsJailbreakLoading(true);
            setIsAutoBackupLoading(true);
            setSaveError(null);
            pendingRuntimePersonaRef.current = null;
            getJailbreakPrompt()
                .then((loaded) => {
                    if (openRevisionRef.current !== currentRevision) return;
                    setLocalJailbreakPrompt(loaded);
                    baselineJailbreakPromptRef.current = loaded;
                })
                .catch((e) => console.error("[SettingsPanel] Failed to fetch jailbreak prompt:", e))
                .finally(() => {
                    if (openRevisionRef.current === currentRevision) {
                        setIsJailbreakLoading(false);
                    }
                });

            getAutoBackupConfig()
                .then((cfg) => {
                    if (openRevisionRef.current !== currentRevision) return;
                    setAutoBackupSettings({ baseline: cfg, draft: cfg });
                })
                .catch((e) => console.error("[SettingsPanel] Failed to fetch auto backup config:", e))
                .finally(() => {
                    if (openRevisionRef.current === currentRevision) {
                        setIsAutoBackupLoading(false);
                    }
                });

            fetchData(currentRevision);
            fetchBotConfig(currentRevision);
        } else {
            openRevisionRef.current++;
        }
        return () => {
            openRevisionRef.current++;
            writeRevisionRef.current++;
        };
    }, [isOpen]);

    useEffect(() => {
        if (!isOpen) return;
        if (!bgConfigDirtyRef.current) {
            setLocalBgConfig({ ...normalizeBackgroundConfigForImageCount(bg.config, bg.imageCount) });
        } else if (bg.imageCount === 0) {
            setLocalBgConfig(prev => normalizeBackgroundConfigForImageCount(prev, 0));
        }
    }, [isOpen, bg.config, bg.imageCount]);

    const [modCatalogRevision, setModCatalogRevision] = useState(0);
    const [modVersions, setModVersions] = useState<ReadonlyMap<string, string>>();
    const refreshModCatalog = (id: string, version?: string) => {
        // Keep local imports visible while rescanning the changed package.
        setModVersions(current => {
            if (!current) return current;
            const next = new Map(current);
            if (version) next.set(id, version);
            else next.delete(id);
            return next;
        });
        setModCatalogRevision(current => current + 1);
    };
    const [mountedTabs, setMountedTabs] = useState<Set<SettingsTabId>>(() => new Set([activeTab]));

    // Persist active tab selection
    useEffect(() => {
        writeStringSetting(APP_SETTING_KEYS.settingsActiveTab, activeTab);
    }, [activeTab]);

    // Keep visited tabs mounted to avoid remount flicker/reload on tab switch
    useEffect(() => {
        setMountedTabs(prev => {
            if (prev.has(activeTab)) return prev;
            const next = new Set(prev);
            next.add(activeTab);
            return next;
        });
    }, [activeTab]);

    // Update local BG config helper
    const updateBgConfig = (update: Partial<BackgroundConfig>) => {
        bgConfigDirtyRef.current = true;
        setLocalBgConfig(prev => {
            const merged = { ...prev, ...update };
            return normalizeBackgroundConfigForImageCount(merged, bg.imageCount);
        });
    };

    useEffect(() => {
        if (previousActiveCharacterIdRef.current !== activeCharacterId) {
            previousActiveCharacterIdRef.current = activeCharacterId;
            writeRevisionRef.current += 1;
            pendingRuntimePersonaRef.current = null;
        }
        if (
            pendingRuntimePersonaRef.current &&
            pendingRuntimePersonaRef.current.characterId !== activeCharacterId
        ) {
            pendingRuntimePersonaRef.current = null;
        }
    }, [activeCharacterId]);


    // TTS state
    const [ttsVoice, setTtsVoice] = useState(() => readStringSetting(APP_SETTING_KEYS.ttsVoice, ""));
    const [ttsSpeed, setTtsSpeed] = useState(() => readStringSetting(APP_SETTING_KEYS.ttsSpeed, "1.0"));
    const [ttsPitch, setTtsPitch] = useState(() => readStringSetting(APP_SETTING_KEYS.ttsPitch, "1.0"));
    const [ttsProviderId, setTtsProviderId] = useState(() =>
        readStringSetting(APP_SETTING_KEYS.ttsProvider, "browser")
    );
    const [ttsEnabled, setTtsEnabled] = useState(() =>
        readBooleanSetting(APP_SETTING_KEYS.ttsEnabled, false)
    );

    useEffect(() => {
        const syncCharacterRuntime = (event: Event) => {
            setTtsVoice(readStringSetting(APP_SETTING_KEYS.ttsVoice, ""));
            setTtsSpeed(readStringSetting(APP_SETTING_KEYS.ttsSpeed, "1.0"));
            setTtsPitch(readStringSetting(APP_SETTING_KEYS.ttsPitch, "1.0"));
            setTtsProviderId(readStringSetting(APP_SETTING_KEYS.ttsProvider, "browser"));
            setTtsEnabled(readBooleanSetting(APP_SETTING_KEYS.ttsEnabled, false));
            const runtime = (event as CustomEvent<CommittedCharacterRuntime>).detail?.runtime;
            if (runtime) {
                const language = runtime.response_language;
                setResponseLanguageDraft(current => ({
                    characterId: runtime.character_id,
                    baseline: language,
                    value: current.characterId === runtime.character_id && current.value !== current.baseline
                        ? current.value : language,
                }));
            }
        };
        window.addEventListener("kokoro-character-runtime-changed", syncCharacterRuntime);
        return () => window.removeEventListener("kokoro-character-runtime-changed", syncCharacterRuntime);
    }, []);
    const [ttsProviders, setTtsProviders] = useState<ProviderStatus[]>([]);
    const [ttsVoices, setTtsVoices] = useState<VoiceProfile[]>([]);
    const [isTtsLoading, setIsTtsLoading] = useState(false);
    const [localTtsConfig, setLocalTtsConfig] = useState<TtsSystemConfig | null>(null);

    // Image Gen State — initialize from prop to avoid IPC fetch on every open
    const [localImageGenConfig, setLocalImageGenConfig] = useState<ImageGenSystemConfig | null>(imageGenConfigProp ?? null);

    // The App preload seeds both values. Reopening must use the last successful save.
    useEffect(() => {
        if (imageGenConfigProp === undefined) return;
        baselineImageGenConfigRef.current = imageGenConfigProp;
        setLocalImageGenConfig(imageGenConfigProp);
    }, [imageGenConfigProp]);

    // Vision Mode
    const [visionEnabled, setVisionEnabled] = useState(() =>
        readBooleanSetting(APP_SETTING_KEYS.visionEnabled, false)
    );

    // Save feedback
    const [saved, setSaved] = useState(false);
    const savedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    // STT state
    const [localSttConfig, setLocalSttConfig] = useState<SttConfig | null>(sttConfigProp ?? null);
    const [voiceInterrupt, setVoiceInterrupt] = useState(() =>
        readBooleanSetting(APP_SETTING_KEYS.voiceInterrupt, false)
    );

    useEffect(() => {
        if (!isOpen) return;
        const sessionRevision = openRevisionRef.current;
        let aborted = false;
        let cleanup: (() => void) | null = null;
        void events.qqAuthorizationApproved.listen(event => {
            if (aborted) return;
            // A QQ notification can skip revisions that changed other platforms.
            void getBotConfig().then(config => {
                if (aborted || openRevisionRef.current !== sessionRevision || config.revision < event.payload.revision) return;
                setBotSettings(current => {
                    if (config.revision <= (current.baseline?.revision ?? -1)
                        || isBotConfigDirty(current.baseline, current.draft)) {
                        return current;
                    }
                    return { baseline: config, draft: config };
                });
            }).catch(e => console.error("[SettingsPanel] Failed to refresh approved Bot config:", e));
        }).then(unlisten => {
            if (aborted) {
                unlisten();
                return;
            }
            cleanup = unlisten;
        });
        return () => {
            aborted = true;
            cleanup?.();
        };
    }, [isOpen]);

    // Response Language
    const [responseLanguageDraft, setResponseLanguageDraft] = useState(() => {
        const value = readStringSetting(APP_SETTING_KEYS.responseLanguage, "");
        return { characterId: activeCharacterId, baseline: value, value };
    });
    const responseLang = responseLanguageDraft.value;
    const setResponseLang = (value: string) => setResponseLanguageDraft(current =>
        current.characterId === activeCharacterId ? { ...current, value } : current
    );

    // User Language (for translation)
    const [userLang, setUserLang] = useState(() =>
        readStringSetting(APP_SETTING_KEYS.userLanguage, "")
    );

    // Click outside to close
    useEffect(() => {
        const handleClick = (e: MouseEvent) => {
            if (overlayRef.current && e.target === overlayRef.current) {
                handleCancel();
            }
        };
        if (isOpen) {
            document.addEventListener("mousedown", handleClick);
        }
        return () => document.removeEventListener("mousedown", handleClick);
    }, [isOpen]);

    // Escape to close
    useEffect(() => {
        const handleKey = (e: KeyboardEvent) => {
            if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing && !e.repeat) handleCancel();
        };
        if (isOpen) {
            document.addEventListener("keydown", handleKey);
        }
        return () => document.removeEventListener("keydown", handleKey);
    }, [isOpen]);

    const fetchData = async (explicitRevision?: number | unknown) => {
        const sessionRevision = typeof explicitRevision === "number" ? explicitRevision : openRevisionRef.current;
        const refreshRevision = ++ttsRefreshRevisionRef.current;
        const sttRevision = sttCommitRevisionRef.current;
        setIsTtsLoading(true);
        try {
            const [providers, voices, ttsConfig, sttConfig] = await Promise.all([
                listTtsProviders(),
                listTtsVoices(),
                getTtsConfig(),
                getSttConfig(),
            ]);
            if (openRevisionRef.current !== sessionRevision || ttsRefreshRevisionRef.current !== refreshRevision) return;
            setTtsProviders(providers);
            setTtsVoices(voices);
            setLocalTtsConfig(ttsConfig);
            baselineTtsConfigRef.current = ttsConfig;
            if (sttCommitRevisionRef.current === sttRevision) {
                setLocalSttConfig(sttConfig);
                baselineSttConfigRef.current = sttConfig;
            }
        } catch (e) {
            console.error("[SettingsPanel] Failed to fetch data:", e);
        } finally {
            if (openRevisionRef.current === sessionRevision && ttsRefreshRevisionRef.current === refreshRevision) {
                setIsTtsLoading(false);
            }
        }
    };

    const fetchBotConfig = async (explicitRevision?: number | unknown) => {
        const sessionRevision = typeof explicitRevision === "number" ? explicitRevision : openRevisionRef.current;
        const refreshRevision = ++botRefreshRevisionRef.current;
        try {
            const botConfig = await getBotConfig();
            if (openRevisionRef.current !== sessionRevision || botRefreshRevisionRef.current !== refreshRevision) return;
            setBotSettings(current => current.baseline && current.baseline.revision > botConfig.revision
                ? current
                : { baseline: botConfig, draft: botConfig });
        } catch (e) {
            console.error("[SettingsPanel] Failed to fetch bot config:", e);
        }
    };

    const refreshBotDraft = async (review?: BotConfigConflictReview) => {
        const sessionRevision = writeRevisionRef.current;
        const refreshRevision = ++botRefreshRevisionRef.current;
        try {
            const latest = await getBotConfig();
            if (writeRevisionRef.current !== sessionRevision || botRefreshRevisionRef.current !== refreshRevision) return;
            setBotSettings(current => {
                if (!current.conflict || !current.baseline || !current.draft || latest.revision < current.baseline.revision) {
                    return current;
                }
                const rebased = rebaseBotConfig(
                    current.baseline, current.draft, latest, current.conflict === review ? review : undefined,
                );
                if (rebased.hasOverlap) {
                    return {
                        ...current,
                        conflict: { kind: "overlap", baseline: current.baseline, draft: current.draft, saved: latest },
                    };
                }
                return { baseline: latest, draft: rebased.draft };
            });
        } catch (e) {
            if (writeRevisionRef.current === sessionRevision && botRefreshRevisionRef.current === refreshRevision) {
                setSaveError(getKokoroErrorMessage(e));
            }
        }
    };

    const saveBotDraft = async (submitted: BotConfig, sessionRevision: number) => {
        setSaved(false);
        try {
            const savedBot = await saveBotConfig(submitted);
            if (writeRevisionRef.current !== sessionRevision) return;
            setBotSettings(current => {
                if (!current.draft || (current.baseline?.revision ?? -1) > savedBot.revision) return current;
                const rebased = rebaseBotConfig(submitted, current.draft, savedBot);
                return rebased.hasOverlap
                    ? { ...current, conflict: { kind: "stale" } }
                    : { baseline: savedBot, draft: rebased.draft };
            });
        } catch (e) {
            if (writeRevisionRef.current === sessionRevision) {
                if (isKokoroErrorCode(e, "BotConfigConflict")) {
                    setBotSettings(current => current.draft?.revision === submitted.revision
                        ? { ...current, conflict: current.conflict ?? { kind: "stale" } }
                        : current);
                } else {
                    setSaveError(getKokoroErrorMessage(e));
                }
            }
            throw e;
        }
    };

    useEffect(() => {
        if (ttsVoices.length === 0) return;
        setTtsVoice(prev => normalizeTtsVoice(ttsProviderId, prev, ttsVoices, localTtsConfig));
    }, [ttsProviderId, ttsVoices, localTtsConfig]);

    useEffect(() => {
        return () => {
            if (savedTimeoutRef.current) {
                clearTimeout(savedTimeoutRef.current);
            }
        };
    }, []);

    const showSaveFeedback = () => {
        if (savedTimeoutRef.current) {
            clearTimeout(savedTimeoutRef.current);
        }
        setSaved(true);
        savedTimeoutRef.current = setTimeout(() => {
            setSaved(false);
            savedTimeoutRef.current = null;
        }, 2000);
    };

    const runSettingsWrite = async (write: () => Promise<void>) => {
        if (settingsWritePendingRef.current) return;
        settingsWritePendingRef.current = true;
        setSettingsWritePending(true);
        try {
            await write();
        } finally {
            settingsWritePendingRef.current = false;
            setSettingsWritePending(false);
        }
    };

    const startBotWithSavedConfig = (start: () => Promise<void>) => runSettingsWrite(async () => {
        const sessionRevision = writeRevisionRef.current;
        if (localBotConfig && isBotConfigDirty(botSettings.baseline, localBotConfig)) {
            setSaveError(null);
            await saveBotDraft(localBotConfig, sessionRevision);
        }
        if (writeRevisionRef.current === sessionRevision) await start();
    });

    const saveSettings = async () => {
        setSaveError(null);
        setSaved(false);
        const saveErrors: string[] = [];
        let botSaveFailed = false;
        const saveRevision = writeRevisionRef.current;
        const saveOpenRevision = openRevisionRef.current;
        const saveRefreshRevision = ttsRefreshRevisionRef.current;
        const saveCharacterId = activeCharacterIdRef.current;
        const isSaveSessionCurrent = () =>
            writeRevisionRef.current === saveRevision
            && activeCharacterIdRef.current === saveCharacterId;

        // 1. Commit Persona Draft
        let personaSaveResult: CharacterSaveResult | undefined;
        try {
            personaSaveResult = await characterManagerRef.current?.saveDraft();
            if (personaSaveResult?.errors && personaSaveResult.errors.length > 0) {
                saveErrors.push(...personaSaveResult.errors);
            }
        } catch (e) {
            console.error("[SettingsPanel] Failed to save character draft:", e);
            saveErrors.push(getKokoroErrorMessage(e));
        }
        const isCurrentActiveCharacter = isSaveSessionCurrent()
            && personaSaveResult?.changedCharacter?.id === saveCharacterId;
        const personaDirty = Boolean(personaSaveResult?.characterDirty && isCurrentActiveCharacter);
        if (
            personaDirty &&
            personaSaveResult?.changedCharacter?.persona &&
            personaSaveResult?.changedCharacter?.id
        ) {
            pendingRuntimePersonaRef.current = {
                characterId: personaSaveResult.changedCharacter.id,
                persona: personaSaveResult.changedCharacter.persona,
            };
        }

        // 2. Commit Vision Settings & Config
        const visionEnabledDirty = visionEnabled !== baselineVisionEnabledRef.current;
        const visionConfigDirty = isVisionConfigDirty(baselineVisionConfigRef.current, localVisionConfig);
        let visionSaveFailed = false;
        if (visionConfigDirty && localVisionConfig) {
            try {
                await saveVisionConfig(localVisionConfig);
            } catch (e) {
                console.error("[SettingsPanel] Failed to save Vision config:", e);
                saveErrors.push(getKokoroErrorMessage(e));
                visionSaveFailed = true;
            }
        }
        if (!visionSaveFailed) {
            if (visionConfigDirty && localVisionConfig) {
                localStorage.setItem("kokoro_vision_config", JSON.stringify(localVisionConfig));
                baselineVisionConfigRef.current = { ...localVisionConfig };
                onVisionConfigChange?.(localVisionConfig);
                window.dispatchEvent(new Event("kokoro-vision-settings-changed"));
            }
            if (visionEnabledDirty) {
                writeBooleanSetting(APP_SETTING_KEYS.visionEnabled, visionEnabled);
                baselineVisionEnabledRef.current = visionEnabled;
            }
            if (visionEnabledDirty || visionConfigDirty) {
                dispatchRuntimeSettingsChanged("vision");
            }
        }

        // 3. Commit STT Settings & Config
        const voiceInterruptDirty = voiceInterrupt !== baselineVoiceInterruptRef.current;
        const sttConfigDirty = isSttConfigDirty(
            baselineSttConfigRef.current,
            localSttConfig,
            baselineVoiceInterruptRef.current,
            baselineVoiceInterruptRef.current,
        );
        let sttSaveFailed = false;
        if (sttConfigDirty && localSttConfig) {
            try {
                await saveSttConfig(localSttConfig);
            } catch (e) {
                console.error("[SettingsPanel] Failed to save STT config:", e);
                saveErrors.push(getKokoroErrorMessage(e));
                sttSaveFailed = true;
            }
        }
        if (!sttSaveFailed) {
            if (sttConfigDirty && localSttConfig) {
                const activeSttProvider = localSttConfig.providers?.find(p => p.id === localSttConfig.active_provider);
                writeBooleanSetting(APP_SETTING_KEYS.sttEnabled, activeSttProvider?.enabled === true);
                writeBooleanSetting(APP_SETTING_KEYS.sttAutoSend, localSttConfig.auto_send);
                writeStringSetting(APP_SETTING_KEYS.sttLanguage, localSttConfig.language || "");
                writeBooleanSetting(APP_SETTING_KEYS.sttContinuousListening, localSttConfig.continuous_listening);
                writeBooleanSetting(APP_SETTING_KEYS.wakeWordEnabled, localSttConfig.wake_word_enabled);
                writeStringSetting(APP_SETTING_KEYS.wakeWord, localSttConfig.wake_word || "");
                const previousBaseline = baselineSttConfigRef.current;
                baselineSttConfigRef.current = { ...localSttConfig };
                sttCommitRevisionRef.current += 1;
                if (saveOpenRevision !== openRevisionRef.current || saveRefreshRevision !== ttsRefreshRevisionRef.current) {
                    // Rebase only actual edits from a newer panel over this
                    // successful save, not the rest of its old snapshot.
                    setLocalSttConfig(current => {
                        if (!current || !previousBaseline) return localSttConfig;
                        const fields = Object.keys({ ...previousBaseline, ...current }) as (keyof SttConfig)[];
                        const edits = Object.fromEntries(fields
                            .filter(key => JSON.stringify(previousBaseline[key]) !== JSON.stringify(current[key]))
                            .map(key => [key, current[key]]));
                        return { ...localSttConfig, ...edits };
                    });
                }
            }
            if (voiceInterruptDirty) {
                writeBooleanSetting(APP_SETTING_KEYS.voiceInterrupt, voiceInterrupt);
                baselineVoiceInterruptRef.current = voiceInterrupt;
            }
            if (sttConfigDirty || voiceInterruptDirty) {
                dispatchRuntimeSettingsChanged("stt");
            }
        }

        // 4. Commit Core Display & Gaze Tracking
        const displayModeDirty = localDisplayMode !== baselineDisplayModeRef.current;
        if (displayModeDirty) {
            onDisplayModeChange(localDisplayMode);
            baselineDisplayModeRef.current = localDisplayMode;
        }
        const gazeTrackingDirty = localGazeTracking !== baselineGazeTrackingRef.current;
        if (gazeTrackingDirty) {
            onGazeTrackingChange?.(localGazeTracking);
            baselineGazeTrackingRef.current = localGazeTracking;
        }

        // 5. Commit Background Config
        const finalBgConfig = normalizeBackgroundConfigForImageCount(localBgConfig, bg.imageCount);
        const bgDirty = bgConfigDirtyRef.current || isBackgroundConfigDirty(baselineBgConfigRef.current, finalBgConfig);
        if (bgDirty) {
            bg.setConfig(finalBgConfig);
            baselineBgConfigRef.current = { ...finalBgConfig };
            bgConfigDirtyRef.current = false;
        }

        // 6. Commit User Language (Translation)
        const userLangDirty = userLang !== baselineUserLangRef.current;
        if (userLangDirty) {
            try {
                await setUserLanguage(userLang);
                writeStringSetting(APP_SETTING_KEYS.userLanguage, userLang);
                baselineUserLangRef.current = userLang;
            } catch (e) {
                console.error("[SettingsPanel] Failed to set user language:", e);
                saveErrors.push(getKokoroErrorMessage(e));
            }
        }

        // 7. Commit TTS System Config
        const currentTtsParams: TtsParamSnapshot = {
            enabled: ttsEnabled,
            providerId: ttsProviderId,
            voice: ttsVoice,
            speed: ttsSpeed,
            pitch: ttsPitch,
        };
        const ttsParamsDirty = isTtsParamsDirty(baselineTtsParamsRef.current, currentTtsParams);
        const ttsConfigDirty = isTtsConfigDirty(baselineTtsConfigRef.current, localTtsConfig);
        if (ttsConfigDirty && localTtsConfig) {
            const ttsConfigToSave: TtsSystemConfig = {
                ...localTtsConfig,
                providers: localTtsConfig.providers.map((provider) => {
                    if (
                        provider.id === ttsProviderId
                        && (provider.provider_type === "openai" || provider.provider_type === "openai_realtime" || provider.provider_type === "edge_tts")
                    ) {
                        return {
                            ...provider,
                            default_voice: ttsVoice || null,
                        };
                    }
                    return provider;
                }),
            };

            try {
                await saveTtsConfig(ttsConfigToSave);
                setLocalTtsConfig(ttsConfigToSave);
                baselineTtsConfigRef.current = ttsConfigToSave;
                // Refresh provider status after saving config
                const [providers, voices] = await Promise.all([
                    listTtsProviders(),
                    listTtsVoices(),
                ]);
                setTtsProviders(providers);
                setTtsVoices(voices);
            } catch (e) {
                console.error("[SettingsPanel] Failed to save TTS config:", e);
                saveErrors.push(getKokoroErrorMessage(e));
            }
        }
        // 8. Track Live2D Model & Response Language changes
        const modelDirty = localCustomModelPath !== baselineCustomModelPathRef.current;
        const responseLangDirty = responseLanguageDraft.characterId === saveCharacterId
            && responseLang !== responseLanguageDraft.baseline;

        // 9. CONDITIONAL RUNTIME RELOAD:
        // Only trigger onCharacterRuntimeChange if one of the runtime-sensitive fields changed!
        const pendingRuntime = pendingRuntimePersonaRef.current;
        const pendingForActive = (pendingRuntime && pendingRuntime.characterId === saveCharacterId)
            ? pendingRuntime.persona
            : null;
        const personaToApply = personaDirty
            ? (personaSaveResult?.changedCharacter?.persona ?? null)
            : pendingForActive;
        const runtimeDirty = isRuntimeDirty({
            personaDirty: Boolean(personaToApply),
            ttsDirty: ttsParamsDirty,
            modelDirty,
            responseLangDirty,
        });

        if (isSaveSessionCurrent() && runtimeDirty) {
            const selectedTtsProvider = localTtsConfig?.providers?.find(
                (provider) => provider.id === ttsProviderId,
            ) ?? null;
            try {
                await onCharacterRuntimeChange({
                    ...(responseLangDirty ? { responseLanguage: responseLang } : {}),
                    ...(modelDirty ? { live2dModel: localCustomModelPath } : {}),
                    ...(personaToApply ? { persona: personaToApply } : {}),
                    ...(ttsParamsDirty ? {
                        tts: {
                            enabled: ttsEnabled,
                            providerId: ttsProviderId || null,
                            providerType: selectedTtsProvider?.provider_type ?? null,
                            voice: ttsVoice || null,
                            speed: Number.parseFloat(ttsSpeed) || 1,
                            pitch: Number.parseFloat(ttsPitch) || 1,
                        },
                    } : {}),
                });
                pendingRuntimePersonaRef.current = null;
                if (responseLangDirty) {
                    setResponseLanguageDraft(current => current.characterId === saveCharacterId
                        ? { ...current, baseline: responseLang } : current
                    );
                }
                if (modelDirty) {
                    baselineCustomModelPathRef.current = localCustomModelPath;
                }
                if (ttsParamsDirty) {
                    baselineTtsParamsRef.current = currentTtsParams;
                }
            } catch (e) {
                console.error("[SettingsPanel] Failed to apply character runtime:", e);
                saveErrors.push(getKokoroErrorMessage(e));
            }
        } else if (isSaveSessionCurrent()) {
            if (modelDirty) {
                baselineCustomModelPathRef.current = localCustomModelPath;
            }
            if (ttsParamsDirty) {
                baselineTtsParamsRef.current = currentTtsParams;
            }
        }

        // 10. Commit Image Gen Config
        const previousImageConfig = baselineImageGenConfigRef.current;
        const imageGenDirty = isImageGenConfigDirty(previousImageConfig, localImageGenConfig);
        if (imageGenDirty && localImageGenConfig) {
            try {
                await saveImageGenConfig(localImageGenConfig);
                if (baselineImageGenConfigRef.current === previousImageConfig) {
                    // A panel reopened during this write may still show the old baseline.
                    // Only advance that exact draft; preserve edits made after reopening.
                    const committed = { ...localImageGenConfig };
                    baselineImageGenConfigRef.current = committed;
                    setLocalImageGenConfig(current => current === previousImageConfig ? committed : current);
                }
            } catch (e) {
                console.error("[SettingsPanel] Failed to save Image Gen config:", e);
                saveErrors.push(getKokoroErrorMessage(e));
            }
        }

        // 11. Commit Bot Config
        const botDirty = isBotConfigDirty(botSettings.baseline, localBotConfig);
        if (botDirty && localBotConfig && writeRevisionRef.current === saveRevision) {
            try {
                await saveBotDraft(localBotConfig, saveRevision);
            } catch (e) {
                console.error("[SettingsPanel] Failed to save Bot config:", e);
                botSaveFailed = true;
                if (!isKokoroErrorCode(e, "BotConfigConflict")) {
                    saveErrors.push(getKokoroErrorMessage(e));
                }
            }
        }

        // 12. Commit LLM Config (if ApiTab has unsaved changes)
        const llmDirty = isLlmConfigDirty(baselineLlmConfigRef.current, latestLlmConfigRef.current);
        if (llmDirty && latestLlmConfigRef.current) {
            try {
                await saveLlmConfig(latestLlmConfigRef.current);
                baselineLlmConfigRef.current = latestLlmConfigRef.current;
                onLlmConfigSaved?.(latestLlmConfigRef.current);
            } catch (e) {
                console.error("[SettingsPanel] Failed to save LLM config:", e);
                saveErrors.push(getKokoroErrorMessage(e));
            }
        }

        // 13. Commit Jailbreak Prompt
        const jailbreakDirty = isJailbreakPromptDirty(baselineJailbreakPromptRef.current, localJailbreakPrompt);
        if (jailbreakDirty) {
            try {
                await setJailbreakPrompt(localJailbreakPrompt);
                baselineJailbreakPromptRef.current = localJailbreakPrompt;
            } catch (e) {
                console.error("[SettingsPanel] Failed to save Jailbreak prompt:", e);
                saveErrors.push(getKokoroErrorMessage(e));
            }
        }

        // 14. Commit Render FPS
        const renderFpsDirty = localRenderFps !== baselineRenderFpsRef.current;
        if (renderFpsDirty) {
            onRenderFpsChange(localRenderFps);
            baselineRenderFpsRef.current = localRenderFps;
        }

        // 15. Commit Auto Backup Config
        const autoBackupDirty = isAutoBackupConfigDirty(autoBackupSettings.baseline, localAutoBackupConfig);
        if (autoBackupDirty && localAutoBackupConfig) {
            try {
                await saveAutoBackupConfig(localAutoBackupConfig);
                recordAutoBackupSave(localAutoBackupConfig);
            } catch (e) {
                console.error("[SettingsPanel] Failed to save Auto Backup config:", e);
                saveErrors.push(getKokoroErrorMessage(e));
            }
        }

        if (writeRevisionRef.current !== saveRevision) return;
        if (botSaveFailed || saveErrors.length > 0) {
            setSaveError(saveErrors.length > 0 ? saveErrors.join("; ") : null);
            return;
        }

        setSaveError(null);
        showSaveFeedback();
    };

    const handleCancel = () => {
        openRevisionRef.current++;
        writeRevisionRef.current++;
        setSaveError(null);
        pendingRuntimePersonaRef.current = null;
        characterManagerRef.current?.resetDraft();
        setLocalDisplayMode(baselineDisplayModeRef.current);
        setLocalCustomModelPath(baselineCustomModelPathRef.current);
        setLocalGazeTracking(baselineGazeTrackingRef.current);
        setLocalRenderFps(baselineRenderFpsRef.current);
        const restoredBg = normalizeBackgroundConfigForImageCount(baselineBgConfigRef.current, bg.imageCount);
        setLocalBgConfig(restoredBg);
        bg.setConfig(restoredBg);
        bgConfigDirtyRef.current = false;
        setUserLang(baselineUserLangRef.current);
        setResponseLanguageDraft(current => ({ ...current, value: current.baseline }));
        setTtsVoice(baselineTtsParamsRef.current.voice);
        setTtsSpeed(baselineTtsParamsRef.current.speed);
        setTtsPitch(baselineTtsParamsRef.current.pitch);
        setTtsProviderId(baselineTtsParamsRef.current.providerId);
        setTtsEnabled(baselineTtsParamsRef.current.enabled);
        setLocalTtsConfig(baselineTtsConfigRef.current);
        setLocalSttConfig(baselineSttConfigRef.current);
        setVoiceInterrupt(baselineVoiceInterruptRef.current);
        setLocalImageGenConfig(baselineImageGenConfigRef.current);
        setBotSettings(current => ({ baseline: current.baseline, draft: current.baseline }));
        latestLlmConfigRef.current = baselineLlmConfigRef.current;
        setVisionEnabled(baselineVisionEnabledRef.current);
        setLocalVisionConfig(baselineVisionConfigRef.current);
        if (baselineVisionConfigRef.current) {
            onVisionConfigChange?.(baselineVisionConfigRef.current);
        }
        setLocalJailbreakPrompt(baselineJailbreakPromptRef.current);
        setAutoBackupSettings(current => ({ ...current, draft: current.baseline }));
        onClose();
    };

    return (
        <AnimatePresence>
            {isOpen && (
                <motion.div
                    ref={overlayRef}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.2 }}
                    className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 backdrop-blur-sm"
                    style={{ pointerEvents: "auto" }}
                >
                    <motion.div
                        initial={{ opacity: 0, scale: 0.95, y: 20 }}
                        animate={{ opacity: 1, scale: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.95, y: 20 }}
                        transition={{ type: "spring", stiffness: 300, damping: 30 }}
                        className={clsx(
                            "w-[min(640px,90vw)] h-[min(80vh,700px)]",
                            "flex flex-col",
                            "bg-[var(--color-bg-elevated)] backdrop-blur-2xl",
                            "border border-[var(--color-border)] rounded-xl shadow-lg overflow-hidden"
                        )}
                    >
                        {/* Header */}
                        <div className="flex items-center justify-between p-5 border-b border-[var(--color-border)]">
                            <h2 className="font-heading text-lg font-bold tracking-widest uppercase text-[var(--color-accent)] drop-shadow-[var(--glow-accent)]">
                                {t("settings.title")}
                            </h2>
                            <div className="flex items-center gap-2">
                                <motion.button
                                    initial={false}
                                    whileHover="hover"
                                    whileTap={{ scale: 0.97 }}
                                    transition={{ type: "spring", stiffness: 380, damping: 26 }}
                                    onClick={handleCancel}
                                    data-onboarding-id="settings-close-button"
                                    className="inline-flex h-9 w-9 items-center justify-center rounded-md text-[var(--color-text-secondary)] transition-[color,border-color,box-shadow,background-color] duration-200 ease-out hover:bg-[var(--color-accent)]/8 hover:text-[var(--color-accent)]"
                                    aria-label="Close settings"
                                >
                                    <motion.span
                                        variants={{ hover: { rotate: 10, scale: 1.03 } }}
                                        transition={{ type: "spring", stiffness: 420, damping: 24 }}
                                        className="flex items-center justify-center"
                                    >
                                        <X size={18} strokeWidth={1.5} />
                                    </motion.span>
                                </motion.button>
                            </div>
                        </div>

                        {/* Tabs */}
                        <div className="border-b border-[var(--color-border)] bg-[var(--color-bg-surface-soft)]/50">
                            <div className="space-y-2 p-2">
                                {Object.values(SETTINGS_GROUPS).map((group) => (
                                    <div key={group.id} data-settings-group={group.id}>
                                        <div className="flex flex-wrap gap-1">
                                            {group.tabs.map((id) => {
                                                const tab = tabs.find((candidate) => candidate.id === id);
                                                if (!tab) return null;
                                                const Icon = tab.icon;
                                                return (
                                                    <button
                                                        key={id}
                                                        onClick={() => handleActiveTabChange(id)}
                                                        data-settings-group-tab={getSettingsGroupForTab(id)}
                                                        data-onboarding-id={
                                                            id === "api"
                                                                ? "settings-tab-api"
                                                                : id === "persona"
                                                                    ? "settings-tab-persona"
                                                                    : undefined
                                                        }
                                                        className={clsx(
                                                            "flex items-center gap-2 px-3 py-2 text-[11px] font-heading font-semibold tracking-wider uppercase transition-all rounded-md flex-grow justify-center",
                                                            activeTab === id
                                                                ? "bg-[var(--color-bg-elevated)] text-[var(--color-accent)] shadow-sm border border-[var(--color-border)]"
                                                                : "text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-surface-soft)] border border-transparent"
                                                        )}
                                                    >
                                                        <Icon size={14} strokeWidth={1.5} />
                                                        <span className="relative top-[2px]">{t(tab.label)}</span>
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>

                        {/* Content */}
                        <div className="flex-1 overflow-y-auto p-5 space-y-5 scrollable">
                            {mountedTabs.has("api") && (
                                <div className={activeTab === "api" ? "block" : "hidden"}>
                                    <ApiTab
                                        visionEnabled={visionEnabled}
                                        onVisionEnabledChange={setVisionEnabled}
                                        initialConfig={llmConfigProp ?? null}
                                        onConfigSaved={(cfg) => {
                                            latestLlmConfigRef.current = cfg;
                                            onLlmConfigSaved?.(cfg);
                                        }}
                                        onConfigChange={(cfg) => { latestLlmConfigRef.current = cfg; }}
                                    />
                                </div>
                            )}

                            {mountedTabs.has("persona") && (
                                <div className={activeTab === "persona" ? "block" : "hidden"}>
                                    <CharacterManager
                                        ref={characterManagerRef}
                                        onActivateCharacter={onActivateCharacter}
                                        onCharacterRuntimeChange={onCharacterRuntimeChange}
                                        onCharactersChanged={onCharactersChanged}
                                        characters={charactersProp}
                                        resolveAvatarUrl={resolveAvatarUrl}
                                        characterToEditId={characterToEditId}
                                        activeCharacterId={activeCharacterId}
                                        responseLanguage={responseLang}
                                        onResponseLanguageChange={setResponseLang}
                                        userLanguage={userLang}
                                        onUserLanguageChange={setUserLang}
                                    />
                                </div>
                            )}

                            {mountedTabs.has("memory") && (
                                <div className={activeTab === "memory" ? "block" : "hidden"}>
                                    <MemoryPanel
                                        characterId={readStringSetting(APP_SETTING_KEYS.activeCharacterId, "default") || "default"}
                                    />
                                </div>
                            )}

                            {mountedTabs.has("tts") && (
                                <div className={activeTab === "tts" ? "block" : "hidden"}>
                                    <TtsTab
                                        ttsConfig={localTtsConfig}
                                        onTtsConfigChange={setLocalTtsConfig}
                                        providers={ttsProviders}
                                        voices={ttsVoices}
                                        isTtsLoading={isTtsLoading}
                                        onRefresh={fetchData}
                                        ttsEnabled={ttsEnabled}
                                        onTtsEnabledChange={setTtsEnabled}
                                        ttsProviderId={ttsProviderId}
                                        onTtsProviderIdChange={setTtsProviderId}
                                        ttsVoice={ttsVoice}
                                        onTtsVoiceChange={setTtsVoice}
                                        ttsSpeed={ttsSpeed}
                                        onTtsSpeedChange={setTtsSpeed}
                                        ttsPitch={ttsPitch}
                                        onTtsPitchChange={setTtsPitch}
                                    />
                                </div>
                            )}

                            {mountedTabs.has("stt") && localSttConfig && (
                                <div className={activeTab === "stt" ? "block" : "hidden"}>
                                    <SttTab
                                        sttConfig={localSttConfig}
                                        onSttConfigChange={setLocalSttConfig}
                                        voiceInterrupt={voiceInterrupt}
                                        onVoiceInterruptChange={setVoiceInterrupt}
                                    />
                                </div>
                            )}

                            {mountedTabs.has("model") && (
                                <div className={activeTab === "model" ? "block" : "hidden"}>
                                    <ModelTab
                                        displayMode={localDisplayMode}
                                        onDisplayModeChange={setLocalDisplayMode}
                                        customModelPath={localCustomModelPath}
                                        onCustomModelPathChange={setLocalCustomModelPath}
                                        gazeTracking={localGazeTracking}
                                        onGazeTrackingChange={setLocalGazeTracking}
                                        renderFps={localRenderFps}
                                        onRenderFpsChange={setLocalRenderFps}
                                    />
                                </div>
                            )}

                            {mountedTabs.has("imagegen") && localImageGenConfig && (
                                <div className={activeTab === "imagegen" ? "block" : "hidden"}>
                                    <ImageGenSettings
                                        config={localImageGenConfig}
                                        onChange={setLocalImageGenConfig}
                                    />
                                </div>
                            )}

                            {mountedTabs.has("mods") && (
                                <div className={clsx(activeTab === "mods" ? "block" : "hidden", "min-h-[812px]")}>
                                    <div className="flex min-h-[812px] flex-col gap-3">
                                        <div className="h-[400px] shrink-0">
                                            <ContentLibrary
                                                onCharacterCatalogChanged={onCharacterCatalogChanged}
                                                modVersions={modVersions}
                                                onModCatalogChanged={refreshModCatalog}
                                            />
                                        </div>
                                        <div className="h-[400px] shrink-0">
                                            <ModList modCatalogRevision={modCatalogRevision} onModsRefreshed={setModVersions} />
                                        </div>
                                    </div>
                                </div>
                            )}

                            {mountedTabs.has("bg") && (
                                <div className={activeTab === "bg" ? "block" : "hidden"}>
                                    <BackgroundTab
                                        bgConfig={localBgConfig}
                                        onBgConfigChange={updateBgConfig}
                                        backgroundControls={bg}
                                    />
                                </div>
                            )}

                            {mountedTabs.has("vision") && (
                                <div className={activeTab === "vision" ? "block" : "hidden"}>
                                    <VisionTab
                                        isActive={activeTab === "vision"}
                                        initialConfig={localVisionConfig}
                                        committedConfig={baselineVisionConfigRef.current}
                                        onConfigChange={(cfg) => {
                                            setLocalVisionConfig(cfg);
                                        }}
                                    />
                                </div>
                            )}
                            {mountedTabs.has("mcp") && (
                                <div className={activeTab === "mcp" ? "block" : "hidden"}>
                                    <McpTab
                                        initialServers={mcpServersProp}
                                        visionEnabled={visionConfigProp?.vlm_enabled}
                                        isActive={activeTab === "mcp"}
                                    />
                                </div>
                            )}
                            {mountedTabs.has("bot") && (
                                <div className={activeTab === "bot" ? "block" : "hidden"}>
                                    <BotTab
                                        botConfig={localBotConfig}
                                        initialStatus={initialTelegramStatus}
                                        initialCharacters={charactersProp}
                                        startDisabled={settingsWritePending}
                                        onStartWithBotConfig={startBotWithSavedConfig}
                                        onBotConfigChange={config => setBotSettings(current => {
                                            return current.draft?.revision === config.revision
                                                ? { ...current, draft: config }
                                                : current;
                                        })}
                                    />
                                </div>
                            )}
                            {mountedTabs.has("jailbreak") && (
                                <div className={activeTab === "jailbreak" ? "block" : "hidden"}>
                                    <JailbreakTab
                                        value={localJailbreakPrompt}
                                        loading={isJailbreakLoading}
                                        onChange={setLocalJailbreakPrompt}
                                        onSaveSuccess={(prompt) => {
                                            baselineJailbreakPromptRef.current = prompt;
                                        }}
                                    />
                                </div>
                            )}
                            {mountedTabs.has("backup") && (
                                <div className={activeTab === "backup" ? "block" : "hidden"}>
                                    <BackupTab
                                        autoBackupConfig={localAutoBackupConfig}
                                        loading={isAutoBackupLoading}
                                        onAutoBackupConfigChange={draft => setAutoBackupSettings(current => ({ ...current, draft }))}
                                        savedAutoBackupConfig={autoBackupSettings.baseline}
                                        onAutoBackupSaved={recordAutoBackupSave}
                                        settingsWritePending={settingsWritePending}
                                        runSettingsWrite={runSettingsWrite}
                                    />
                                </div>
                            )}
                            {mountedTabs.has("pet") && (
                                <div className={activeTab === "pet" ? "block" : "hidden"}>
                                    <PetTab isActive={activeTab === "pet"} />
                                </div>
                            )}
                            {mountedTabs.has("about") && (
                                <div className={activeTab === "about" ? "block" : "hidden"}>
                                    <AboutTab />
                                </div>
                            )}
                        </div>

                        {botSettings.conflict && (
                            <div role="alert" className="flex items-center justify-between gap-4 border-t border-[var(--color-border)] px-5 py-3 text-sm">
                                <span>{t(botConflictReview ? "bot.config_conflict.overlap" : "bot.config_conflict.stale")}</span>
                                <button
                                    type="button"
                                    className="shrink-0 rounded-md border border-[var(--color-border)] px-3 py-2 text-[var(--color-accent)]"
                                    onClick={() => void refreshBotDraft(botConflictReview)}
                                >
                                    {t(botConflictReview ? "bot.config_conflict.keep_saved" : "bot.config_conflict.refresh")}
                                </button>
                            </div>
                        )}

                        {/* General Settings (Language) & Footer */}
                        <div className="flex items-center justify-between p-5 border-t border-[var(--color-border)]">
                            <div className="flex items-center gap-3">
                                <div className="text-xs text-[var(--color-text-secondary)] uppercase tracking-wider font-heading font-semibold">
                                    {t("settings.app_language.label")}
                                </div>
                                <Select
                                    value={getAppLanguageSelectValue(i18n.resolvedLanguage || i18n.language)}
                                    onChange={(v) => {
                                        i18n.changeLanguage(v);
                                        writeStringSetting(APP_SETTING_KEYS.appLanguage, v);
                                    }}
                                    options={APP_LANGUAGE_OPTIONS}
                                    className="min-w-[120px]"
                                />
                            </div>

                            <div className="flex items-center gap-3">
                                {saveError && (
                                    <span className="text-xs text-red-400 font-medium mr-2 max-w-xs truncate" title={saveError}>
                                        {saveError}
                                    </span>
                                )}
                                <motion.button
                                    whileHover={{ scale: 1.02 }}
                                    whileTap={{ scale: 0.98 }}
                                    onClick={handleCancel}
                                    data-onboarding-id="settings-cancel-button"
                                    className={clsx(
                                        "px-4 py-2 rounded-lg text-sm font-heading font-semibold tracking-wider uppercase",
                                        "border border-[var(--color-border)] text-[var(--color-text-secondary)]",
                                        "hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] transition-colors"
                                    )}
                                >
                                    <span className="block leading-none translate-y-px">
                                        {t("common.actions.cancel")}
                                    </span>
                                </motion.button>
                                <motion.button
                                    whileHover={{ scale: 1.05 }}
                                    whileTap={{ scale: 0.95 }}
                                    onClick={() => void runSettingsWrite(saveSettings)}
                                    disabled={settingsWritePending}
                                    data-onboarding-id="settings-save-button"
                                    className={clsx(
                                        "inline-flex items-center gap-2 px-5 py-2 rounded-lg text-sm font-heading font-semibold tracking-wider uppercase",
                                        "bg-[var(--color-accent)] text-black",
                                        "enabled:hover:bg-white transition-colors disabled:opacity-50"
                                    )}
                                >
                                    {saved ? <Check size={16} strokeWidth={2} className="shrink-0" /> : <Save size={16} strokeWidth={1.5} className="shrink-0" />}
                                    <span className="leading-none translate-y-px">
                                        {saved ? t("common.actions.saved") : t("common.actions.save")}
                                    </span>
                                </motion.button>
                            </div>
                        </div>
                    </motion.div>
                </motion.div>
            )}
        </AnimatePresence>
    );
}
