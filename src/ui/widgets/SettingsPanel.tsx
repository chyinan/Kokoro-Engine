// pattern: Imperative Shell

import { AppLanguageSelect } from "./settings/AppLanguageSelect";
import { previewArt } from "@/features/avatar/preview-art";
import { DEFAULT_VRM_MODEL_ID } from "@/lib/generated/ipc";
import PrivacyTab from "./settings/PrivacyTab";
import { useState, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { clsx } from "clsx";
import { distribution } from "@/lib/distribution";
import { ModList } from "../mods/ModList";
import ContentLibrary from "./ContentLibrary";
import CharacterManager, { type CharacterManagerRef, type CharacterSaveResult } from "./CharacterManager";
import type { CharacterRuntimeOverrides } from "../../features/characters/character-runtime-overrides";
import ImageGenSettings from "./ImageGenSettings";
import MemoryPanel from "./MemoryPanel";
import ApiTab from "./settings/ApiTab";
import TtsTab from "./settings/TtsTab";
import SttTab from "./settings/SttTab";
import ModelTab from "./settings/ModelTab";
import type { VrmMutation } from "./settings/VrmModelPicker";
import BackgroundTab from "./settings/BackgroundTab";
import VisionTab from "./settings/VisionTab";
import McpTab from "./settings/McpTab";
import BotTab from "./settings/BotTab";
import { JailbreakTab } from "./settings/JailbreakTab";
import { BackupTab } from "./settings/BackupTab";
import PetTab from "./settings/PetTab";
import AboutTab from "./settings/AboutTab";
import { SettingsDialog } from "./settings/SettingsDialog";
import { useBotSettingsDraft } from "./settings/useBotSettingsDraft";
import { useSpeechSettingsDraft } from "./settings/useSpeechSettingsDraft";
import { useProviderSettingsDraft, type ProviderSettingsProps } from "./settings/useProviderSettingsDraft";
import { useTranslation } from "react-i18next";
import { moderationMessage } from "@/lib/moderation";
import {
    BUILTIN_LIVE2D_MODEL_PATH,
    setUserLanguage,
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
    isJailbreakPromptDirty,
    isRuntimeDirty,
} from "./settings-dirty-check";
import type {
    TtsSystemConfig,
    SttConfig,
    BotConfig,
    BotStatus,
    AutoBackupConfig,
    TelegramConfig,
    TelegramStatus,
    Live2dModelInfo,
    McpServerStatus,
    ModManifest,
    GptSovitsModels,
    MemoryRecord,
    CharacterRecord,
    CommittedCharacterRuntime,
} from "../../lib/kokoro-bridge";
import { normalizeBackgroundConfigForImageCount, type BackgroundConfig } from "../hooks/useBackgroundSlideshow";
import type { AvatarDisplayMode } from "@/features/avatar/AvatarStage";
import { readVrmQuality, saveVrmQuality, type VrmQuality } from "@/features/vrm/vrm-quality";
import {
    APP_SETTING_KEYS,
    readStringSetting,
    writeStringSetting,
} from "../../lib/app-settings";
import { normalizeSettingsTabId, type SettingsTabId } from "./settings/settings-groups";
export { normalizeSettingsTabId, type SettingsTabId } from "./settings/settings-groups";

export interface BackgroundControls {
    config: BackgroundConfig;
    setConfig: (update: Partial<BackgroundConfig>) => void;
    images: string[];
    importFiles: (files: FileList) => Promise<number>;
    removeImage: (index: number) => Promise<void>;
    clearImages: () => Promise<void>;
    imageCount: number;
    imagesLoaded?: boolean;
}

interface SettingsPanelProps extends ProviderSettingsProps {
    onClose: () => void;
    activeTab?: SettingsTabId;
    onActiveTabChange?: (tab: SettingsTabId) => void;
    backgroundControls: BackgroundControls;
    displayMode: AvatarDisplayMode;
    onDisplayModeChange: (mode: AvatarDisplayMode) => void;
    customModelPath: string | null;
    vrmModel?: string | null;
    onCustomModelChange: (path: string | null) => void;
    gazeTracking?: boolean;
    onGazeTrackingChange?: (enabled: boolean) => void;
    renderFps: number;
    onRenderFpsChange: (fps: number) => void | Promise<void>;
    // Optional props for external state management (Mod support)
    availableModels?: Live2dModelInfo[];
    responseLanguage?: string;
    ttsConfig?: TtsSystemConfig;
    sttConfig?: SttConfig;
    telegramConfig?: TelegramConfig;
    botConfig?: BotConfig;
    botStatus?: BotStatus;
    autoBackupConfig?: AutoBackupConfig;
    backupStatus?: unknown;
    mcpServers?: McpServerStatus[];
    modList?: ModManifest[];
    // Dynamic State
    voiceInterrupt?: boolean;
    onVoiceInterruptChange?: (v: boolean) => void;
    fetchedLlmModels?: string[];
    scannedTtsModels?: Record<string, GptSovitsModels>;
    // New: Full Parity Props
    onInstallMemoryModel?: () => void;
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

export default function SettingsPanel(props: SettingsPanelProps) {
    const {
        isOpen, onClose, activeTab: activeTabProp, onActiveTabChange, backgroundControls: bg,
        displayMode, onDisplayModeChange, customModelPath, vrmModel = null, gazeTracking: gazeTrackingProp,
        onGazeTrackingChange, renderFps, onRenderFpsChange, sttConfig: sttConfigProp,
        mcpServers: mcpServersProp, characters: charactersProp, resolveAvatarUrl, initialTelegramStatus,
        onActivateCharacter, onCharacterRuntimeChange, onCharactersChanged,
        onCharacterCatalogChanged, characterToEditId, activeCharacterId,
    } = props;
    const { t } = useTranslation();
    const [internalActiveTab, setInternalActiveTab] = useState<SettingsTabId>(() => {
        const saved = readStringSetting(APP_SETTING_KEYS.settingsActiveTab, "");
        return normalizeSettingsTabId(saved);
    });
    const activeTab = normalizeSettingsTabId(activeTabProp ?? internalActiveTab);
    const scrollRef = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
    }, [activeTab, isOpen]);
    const handleActiveTabChange = (tab: SettingsTabId) => {
        if (activeTabProp === undefined) {
            setInternalActiveTab(tab);
        }
        onActiveTabChange?.(tab);
    };
    const bgConfigDirtyRef = useRef(false);
    const characterManagerRef = useRef<CharacterManagerRef | null>(null);

    // ── Local Buffer State ───────────────────────────────
    // We hold changes locally until "Save" is clicked.

    // Display & Model
    const [localDisplayMode, setLocalDisplayMode] = useState(displayMode);
    const [localCustomModelPath, setLocalCustomModelPath] = useState(customModelPath);
    const [localVrmModel, setLocalVrmModel] = useState(vrmModel);
    const [localVrmQuality, setLocalVrmQuality] = useState<VrmQuality>(readVrmQuality);
    const [vrmMutation, setVrmMutation] = useState<VrmMutation | null>(null);
    const [localGazeTracking, setLocalGazeTracking] = useState(gazeTrackingProp ?? true);

    // Background Config
    const knownImageCount = bg.imagesLoaded === false ? null : bg.imageCount;
    const [localBgConfig, setLocalBgConfig] = useState<BackgroundConfig>(() => ({
        ...normalizeBackgroundConfigForImageCount(bg.config, knownImageCount),
    }));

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
    const pendingRuntimePersonaRef = useRef<{ characterId: string; persona: string } | null>(null);

    // Baseline snapshots (recorded when opening Settings to support dirty checking and cancel reset)
    const baselineDisplayModeRef = useRef(displayMode);
    const baselineCustomModelPathRef = useRef(customModelPath);
    const baselineVrmModelRef = useRef(vrmModel);
    const baselineVrmQualityRef = useRef(localVrmQuality);
    const baselineGazeTrackingRef = useRef(gazeTrackingProp ?? true);
    const baselineRenderFpsRef = useRef(renderFps);
    const baselineBgConfigRef = useRef(localBgConfig);
    const baselineUserLangRef = useRef("");
    const baselineJailbreakPromptRef = useRef("");

    // Sync local state only when the panel opens; while editing, keep local form state authoritative.
    useEffect(() => {
        writeRevisionRef.current++;
        if (isOpen) {
            setLocalDisplayMode(displayMode);
            setLocalGazeTracking(gazeTrackingProp ?? true);
            setLocalRenderFps(renderFps);
            baselineVrmQualityRef.current = readVrmQuality();
            setLocalVrmQuality(baselineVrmQualityRef.current);
            bgConfigDirtyRef.current = false;
            const currentBg = { ...normalizeBackgroundConfigForImageCount(bg.config, knownImageCount) };
            setLocalBgConfig(currentBg);

            const respLang = readStringSetting(APP_SETTING_KEYS.responseLanguage, "");
            const uLang = readStringSetting(APP_SETTING_KEYS.userLanguage, "");

            setResponseLanguageDraft({ characterId: activeCharacterId, baseline: respLang, value: respLang });
            setUserLang(uLang);

            // Record baseline snapshots
            baselineDisplayModeRef.current = displayMode;
            baselineGazeTrackingRef.current = gazeTrackingProp ?? true;
            baselineRenderFpsRef.current = renderFps;
            baselineBgConfigRef.current = currentBg;
            baselineUserLangRef.current = uLang;

            const currentRevision = ++openRevisionRef.current;
            setIsAutoBackupLoading(true);
            setSaveError(null);
            pendingRuntimePersonaRef.current = null;
            if (distribution.allowJailbreak) {
                setIsJailbreakLoading(true);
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
            }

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
        } else {
            openRevisionRef.current++;
        }
        return () => {
            openRevisionRef.current++;
            writeRevisionRef.current++;
        };
    }, [isOpen]);

    // The persisted FPS can arrive after the panel has opened.
    useLayoutEffect(() => {
        if (!isOpen || renderFps === baselineRenderFpsRef.current) return;
        const previous = baselineRenderFpsRef.current;
        baselineRenderFpsRef.current = renderFps;
        setLocalRenderFps(current => current === previous ? renderFps : current);
    }, [isOpen, renderFps]);

    // The model belongs to a character. Keep edits during a same-character
    // refresh, but never carry a selection across a role change or reopen.
    useLayoutEffect(() => {
        if (!isOpen) return;
        setLocalCustomModelPath(customModelPath);
        baselineCustomModelPathRef.current = customModelPath;
        setLocalVrmModel(vrmModel);
        baselineVrmModelRef.current = vrmModel;
    }, [isOpen, activeCharacterId]);

    const providers = useProviderSettingsDraft(props);
    const speech = useSpeechSettingsDraft(isOpen, openRevisionRef, sttConfigProp, activeCharacterId);
    const bot = useBotSettingsDraft(isOpen, openRevisionRef, writeRevisionRef, setSaveError);

    useEffect(() => {
        if (!isOpen) return;
        if (!bgConfigDirtyRef.current) {
            setLocalBgConfig({ ...normalizeBackgroundConfigForImageCount(bg.config, knownImageCount) });
        } else if (knownImageCount === 0) {
            setLocalBgConfig(prev => normalizeBackgroundConfigForImageCount(prev, 0));
        }
    }, [isOpen, bg.config, knownImageCount]);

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
            return normalizeBackgroundConfigForImageCount(merged, knownImageCount);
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

    useEffect(() => {
        const syncCharacterRuntime = (event: Event) => {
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

    // Save feedback
    const [saved, setSaved] = useState(false);
    const savedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
        if (bot.isDirty()) {
            setSaveError(null);
            setSaved(false);
            await bot.save();
        }
        if (writeRevisionRef.current === sessionRevision) await start();
    });

    const saveSettings = async () => {
        setSaveError(null);
        setSaved(false);
        const saveErrors: string[] = [];
        let botSaveFailed = false;
        const saveRevision = writeRevisionRef.current;
        const openedAtSave = openRevisionRef.current;
        // Capture the submitted edit before earlier sections await asynchronous work.
        const renderFpsToSave = localRenderFps === baselineRenderFpsRef.current ? null : localRenderFps;
        const speechRead = speech.captureRead();
        const saveCharacterId = activeCharacterIdRef.current;
        const isSaveSessionCurrent = () =>
            writeRevisionRef.current === saveRevision
            && activeCharacterIdRef.current === saveCharacterId;

        // Independent sections still save after a failure. Each owns its own
        // baseline so only failed or subsequently edited sections need retrying.
        const saveSection = async (name: string, save: () => Promise<void>) => {
            try {
                await save();
            } catch (error) {
                console.error(`[SettingsPanel] Failed to save ${name}:`, error);
                saveErrors.push(getKokoroErrorMessage(error));
            }
        };

        // Quality is shared by both windows and independent of character activation.
        if (localVrmQuality !== baselineVrmQualityRef.current) {
            await saveSection("VRM quality", async () => {
                saveVrmQuality(localVrmQuality);
                baselineVrmQualityRef.current = localVrmQuality;
            });
        }

        // Commit Persona Draft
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
        const changed = personaSaveResult?.changedCharacter;
        if (isSaveSessionCurrent() && personaSaveResult?.characterDirty && changed && changed.id === saveCharacterId) {
            pendingRuntimePersonaRef.current = {
                characterId: changed.id,
                persona: changed.persona,
            };
        }

        await saveSection("Vision config", providers.saveVision);
        await saveSection("STT config", () => speech.saveStt(speechRead));

        // Commit Core Display & Gaze Tracking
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

        // Commit Background Config
        const finalBgConfig = normalizeBackgroundConfigForImageCount(localBgConfig, knownImageCount);
        const bgDirty = bgConfigDirtyRef.current || isBackgroundConfigDirty(baselineBgConfigRef.current, finalBgConfig);
        if (bgDirty) {
            bg.setConfig(finalBgConfig);
            baselineBgConfigRef.current = { ...finalBgConfig };
            bgConfigDirtyRef.current = false;
        }

        if (userLang !== baselineUserLangRef.current) {
            await saveSection("user language", async () => {
                await setUserLanguage(userLang);
                writeStringSetting(APP_SETTING_KEYS.userLanguage, userLang);
                baselineUserLangRef.current = userLang;
            });
        }

        const tts = speech.runtimeChange();
        await saveSection("TTS config", () => speech.saveTts(speechRead));

        const live2dDirty = !localVrmModel && distribution.allowCustomLive2d
            && localCustomModelPath !== baselineCustomModelPathRef.current;
        const vrmDirty = localVrmModel !== baselineVrmModelRef.current;
        const responseLangDirty = responseLanguageDraft.characterId === saveCharacterId
            && responseLang !== responseLanguageDraft.baseline;

        // An empty persona clears the previous text. Only null means no update.
        const pendingRuntime = pendingRuntimePersonaRef.current;
        const personaToApply = (pendingRuntime && pendingRuntime.characterId === saveCharacterId)
            ? pendingRuntime.persona
            : null;
        const runtimeDirty = isRuntimeDirty({
            personaDirty: personaToApply !== null,
            ttsDirty: Boolean(tts),
            modelDirty: live2dDirty || vrmDirty,
            responseLangDirty,
        });

        if (isSaveSessionCurrent() && runtimeDirty) {
            try {
                await onCharacterRuntimeChange({
                    ...(responseLangDirty ? { responseLanguage: responseLang } : {}),
                    ...(live2dDirty ? { live2dModel: localCustomModelPath } : {}),
                    ...(vrmDirty ? { vrmModel: localVrmModel } : {}),
                    ...(personaToApply !== null ? { persona: personaToApply } : {}),
                    ...(tts ? { tts } : {}),
                });
                if (isSaveSessionCurrent()) {
                    pendingRuntimePersonaRef.current = null;
                    if (responseLangDirty) {
                        setResponseLanguageDraft(current => current.characterId === saveCharacterId
                            ? { ...current, baseline: responseLang } : current
                        );
                    }
                    if (live2dDirty) baselineCustomModelPathRef.current = localCustomModelPath;
                    if (vrmDirty) baselineVrmModelRef.current = localVrmModel;
                    if (tts) speech.commitPlayback();
                }
            } catch (e) {
                console.error("[SettingsPanel] Failed to apply character runtime:", e);
                saveErrors.push(getKokoroErrorMessage(e));
            }
        }

        await saveSection("Image Gen config", providers.saveImageGen);

        // Commit Bot Config
        if (writeRevisionRef.current === saveRevision && bot.isDirty()) {
            try {
                await bot.save();
            } catch (e) {
                console.error("[SettingsPanel] Failed to save Bot config:", e);
                botSaveFailed = true;
                if (!isKokoroErrorCode(e, "BotConfigConflict")) {
                    saveErrors.push(getKokoroErrorMessage(e));
                }
            }
        }

        await saveSection("LLM config", providers.saveLlm);
        if (distribution.allowJailbreak && isJailbreakPromptDirty(baselineJailbreakPromptRef.current, localJailbreakPrompt)) {
            await saveSection("Jailbreak prompt", async () => {
                await setJailbreakPrompt(localJailbreakPrompt);
                baselineJailbreakPromptRef.current = localJailbreakPrompt;
            });
        }

        // Commit Render FPS
        if (renderFpsToSave !== null && renderFpsToSave !== baselineRenderFpsRef.current) {
            await saveSection("render FPS", async () => {
                await onRenderFpsChange(renderFpsToSave);
                // A panel reopened mid-save can still display the previous FPS.
                if (openedAtSave !== openRevisionRef.current) {
                    const previous = baselineRenderFpsRef.current;
                    setLocalRenderFps(current => current === previous ? renderFpsToSave : current);
                }
                baselineRenderFpsRef.current = renderFpsToSave;
            });
        }

        // Commit Auto Backup Config
        const autoBackupDirty = isAutoBackupConfigDirty(autoBackupSettings.baseline, localAutoBackupConfig);
        if (autoBackupDirty && localAutoBackupConfig) {
            await saveSection("Auto Backup config", async () => {
                await saveAutoBackupConfig(localAutoBackupConfig);
                recordAutoBackupSave(localAutoBackupConfig);
            });
        }

        if (writeRevisionRef.current !== saveRevision) return;
        if (botSaveFailed || saveErrors.length > 0) {
            const messages = saveErrors.map(error => moderationMessage(error, t) ?? error);
            setSaveError(messages.length > 0 ? messages.join("; ") : null);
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
        setLocalVrmModel(baselineVrmModelRef.current);
        setLocalVrmQuality(baselineVrmQualityRef.current);
        setLocalGazeTracking(baselineGazeTrackingRef.current);
        setLocalRenderFps(baselineRenderFpsRef.current);
        const restoredBg = normalizeBackgroundConfigForImageCount(baselineBgConfigRef.current, knownImageCount);
        setLocalBgConfig(restoredBg);
        bg.setConfig(restoredBg);
        bgConfigDirtyRef.current = false;
        setUserLang(baselineUserLangRef.current);
        setResponseLanguageDraft(current => ({ ...current, value: current.baseline }));
        speech.reset();
        bot.reset();
        providers.reset();
        setLocalJailbreakPrompt(baselineJailbreakPromptRef.current);
        setAutoBackupSettings(current => ({ ...current, draft: current.baseline }));
        onClose();
    };

    const renderTab = (id: SettingsTabId, render: (active: boolean) => ReactNode) => {
        if (!isOpen || !mountedTabs.has(id)) return null;
        const active = activeTab === id;
        const content = render(active);
        return content && (
            <div key={id} data-settings-panel={id} className={clsx(active ? "block" : "hidden", id === "mods" && "min-h-[812px]")}>
                {content}
            </div>
        );
    };

    const character = charactersProp?.find(item => item.id === activeCharacterId);
    let portrait: string | undefined;
    if (character?.avatar_path && resolveAvatarUrl) {
        portrait = resolveAvatarUrl(character.avatar_path);
    } else if (localVrmModel === DEFAULT_VRM_MODEL_ID || (!localVrmModel && !import.meta.env.KOKORO_HAS_HIYORI)) {
        portrait = previewArt.vrm?.portrait;
    } else if (!localVrmModel && (!distribution.allowCustomLive2d || !localCustomModelPath
        || localCustomModelPath === BUILTIN_LIVE2D_MODEL_PATH)) {
        portrait = previewArt.live?.portrait;
    }
    const displayDirty = localDisplayMode !== baselineDisplayModeRef.current
        || localVrmQuality !== baselineVrmQualityRef.current
        || localGazeTracking !== baselineGazeTrackingRef.current
        || localRenderFps !== baselineRenderFpsRef.current
        || localCustomModelPath !== baselineCustomModelPathRef.current
        || localVrmModel !== baselineVrmModelRef.current;

    return (
        <SettingsDialog
            isOpen={isOpen}
            activeTab={activeTab}
            onTabChange={handleActiveTabChange}
            onCancel={handleCancel}
            onSave={() => void runSettingsWrite(saveSettings)}
            settingsWritePending={settingsWritePending || vrmMutation !== null}
            saveError={saveError}
            saved={saved}
            characterName={character?.name}
            portrait={portrait}
            displayDirty={displayDirty}
            resetDisplay={() => {
                setLocalDisplayMode("full");
                setLocalGazeTracking(true);
                if (localVrmModel || !import.meta.env.KOKORO_HAS_HIYORI
                    || localVrmQuality !== baselineVrmQualityRef.current) {
                    setLocalVrmQuality("standard");
                }
                setLocalRenderFps(60);
            }}
        >
            <div ref={scrollRef} className="settings-scroll scrollable">
                {renderTab("api", () => <ApiTab {...providers.apiProps} />)}
                {renderTab("persona", () => (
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
                ))}
                {renderTab("memory", () => (
                    <>
                    {props.onInstallMemoryModel && <button type="button" onClick={props.onInstallMemoryModel}
                        className="mb-3 text-xs text-[var(--color-accent)] hover:underline">{t("connectionHelp.memory")}</button>}
                    <MemoryPanel
                        characterId={readStringSetting(APP_SETTING_KEYS.activeCharacterId, "default") || "default"}
                    />
                    </>
                ))}
                {renderTab("tts", () => <TtsTab {...speech.ttsProps} />)}
                {renderTab("stt", () => speech.sttProps && <SttTab {...speech.sttProps} />)}
                {renderTab("model", active => (
                    <ModelTab
                        isActive={active}
                        key={activeCharacterId}
                        displayMode={localDisplayMode}
                        onDisplayModeChange={setLocalDisplayMode}
                        customModelPath={localCustomModelPath}
                        onCustomModelPathChange={setLocalCustomModelPath}
                        vrmModel={localVrmModel}
                        vrmQuality={localVrmQuality}
                        onVrmQualityChange={setLocalVrmQuality}
                        savedVrmModel={baselineVrmModelRef.current}
                        onVrmModelChange={setLocalVrmModel}
                        onVrmMutationChange={setVrmMutation}
                        vrmDeletePending={vrmMutation === "delete"}
                        settingsWritePending={settingsWritePending}
                        gazeTracking={localGazeTracking}
                        onGazeTrackingChange={setLocalGazeTracking}
                        renderFps={localRenderFps}
                        onRenderFpsChange={setLocalRenderFps}
                    />
                ))}
                {renderTab("imagegen", () => providers.imageGenProps && <ImageGenSettings {...providers.imageGenProps} />)}
                {renderTab("mods", () => (
                    <div className="flex min-h-[812px] flex-col gap-3">
                        <div className="h-[400px] shrink-0">
                            <ContentLibrary
                                onCharacterCatalogChanged={onCharacterCatalogChanged}
                                modVersions={modVersions}
                                onModCatalogChanged={refreshModCatalog}
                            />
                        </div>
                        <div className="h-[400px] shrink-0">
                            {distribution.channel === "steam" && <p className="text-sm text-[var(--color-text-muted)]">{t("settings.privacy.mods")}</p>}
                            <ModList modCatalogRevision={modCatalogRevision} onModsRefreshed={setModVersions} />
                        </div>
                    </div>
                ))}
                {renderTab("bg", () => (
                    <>
                    <AppLanguageSelect />
                    <BackgroundTab
                        bgConfig={localBgConfig}
                        onBgConfigChange={updateBgConfig}
                        backgroundControls={bg}
                    />
                    </>
                ))}
                {distribution.channel === "steam" && renderTab("privacy", () => (
                    <PrivacyTab vision={providers.visionProps} speech={speech.sttProps} navigate={handleActiveTabChange} />
                ))}
                {renderTab("vision", active => <VisionTab isActive={active} {...providers.visionProps} />)}
                {renderTab("mcp", active => (
                    <McpTab
                        initialServers={mcpServersProp}
                        visionEnabled={props.visionConfig?.vlm_enabled}
                        isActive={active}
                    />
                ))}
                {renderTab("bot", () => (
                    <BotTab
                        botConfig={bot.draft}
                        initialStatus={initialTelegramStatus}
                        initialCharacters={charactersProp}
                        startDisabled={settingsWritePending}
                        onStartWithBotConfig={startBotWithSavedConfig}
                        onBotConfigChange={bot.update}
                    />
                ))}
                {distribution.allowJailbreak && renderTab("jailbreak", () => (
                    <JailbreakTab
                        value={localJailbreakPrompt}
                        loading={isJailbreakLoading}
                        onChange={setLocalJailbreakPrompt}
                        onSaveSuccess={(prompt) => {
                            baselineJailbreakPromptRef.current = prompt;
                        }}
                    />
                ))}
                {renderTab("backup", () => (
                    <BackupTab
                        autoBackupConfig={localAutoBackupConfig}
                        loading={isAutoBackupLoading}
                        onAutoBackupConfigChange={draft => setAutoBackupSettings(current => ({ ...current, draft }))}
                        savedAutoBackupConfig={autoBackupSettings.baseline}
                        onAutoBackupSaved={recordAutoBackupSave}
                        settingsWritePending={settingsWritePending}
                        runSettingsWrite={runSettingsWrite}
                    />
                ))}
                {renderTab("pet", active => <PetTab isActive={active} />)}
                {renderTab("about", () => <AboutTab />)}
            </div>

            {bot.conflict && (
                <div role="alert" className="flex items-center justify-between gap-4 border-t border-[var(--color-border)] px-5 py-3 text-sm">
                    <span>{t(bot.conflict === "overlap" ? "bot.config_conflict.overlap" : "bot.config_conflict.stale")}</span>
                    <button
                        type="button"
                        className="shrink-0 rounded-md border border-[var(--color-border)] px-3 py-2 text-[var(--color-accent)]"
                        onClick={() => void bot.refresh()}
                    >
                        {t(bot.conflict === "overlap" ? "bot.config_conflict.keep_saved" : "bot.config_conflict.refresh")}
                    </button>
                </div>
            )}
        </SettingsDialog>
    );
}
