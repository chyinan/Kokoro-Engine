import { commands, events } from "@/lib/generated/ipc";
import { useHomeLayout } from "./ui/hooks/useHomeLayout";
import { useOnboarding } from "./ui/hooks/useOnboarding";
import { useMemoryModelDownload } from "./ui/hooks/useMemoryModelDownload";
import { useQQAuthorization } from "./ui/hooks/useQQAuthorization";
import { AnniversarySync } from "./ui/widgets/memory/AnniversaryList";
import { bundledTemplateVersion, isOriginalBundledProfile, needsCharacterInstance } from "./features/characters/character-record";
import { CompanionMods } from "./ui/mods/CompanionMods";
import { FocusTimer } from "./ui/mods/FocusTimer";
import { useModEvents } from "./ui/mods/useModEvents";
import { useModBackup } from "./ui/mods/useModBackup";
import { parseMcpJson } from "./lib/mcp-server-config";
import { chatApplication, submitChat } from "./lib/chat/application";
import { createImageEventHandlers } from "./lib/chat/image-events";
import { moderationCode, moderationMessage, type ModerationCode } from "./lib/moderation";
import { createEventSubscriptions } from "./lib/event-subscriptions";
import { pickBackgroundImages } from "./lib/background-images";
import { open, save } from "@tauri-apps/plugin-dialog";
import { readTextFile, writeTextFile } from "@tauri-apps/plugin-fs";
// pattern: Imperative Shell

import { lazy, Suspense, useState, useEffect, useMemo, useSyncExternalStore, useCallback, useRef } from "react";
import { motion } from "framer-motion";
import { Settings } from "lucide-react";
import { useTranslation } from "react-i18next";
import { LayoutRenderer } from "./ui/layout/LayoutRenderer";
import { ThemeProvider } from "./ui/theme/ThemeContext";
import { useActionDialog } from "./ui/widgets/ActionDialog";
import { defaultTheme } from "./ui/theme/default";
import { registry } from "./ui/registry/ComponentRegistry";
import { registerCoreComponents } from "./core/init";
import { ttsService } from "./core/services";
import { useIdleFrameLimit } from "./ui/hooks/useIdleFrameLimit";
import SettingsPanelLoader from "./ui/widgets/SettingsPanelLoader";
import { normalizeSettingsTabId, type SettingsTabId } from "./ui/widgets/settings/settings-groups";
import BackgroundLayer from "./ui/widgets/BackgroundLayer";
import { mapBackgroundAssetUrl } from "./ui/widgets/background-asset-url";
import WindowTitleBar from "./ui/widgets/WindowTitleBar";
import {
  type OnboardingCharacter,
  type OnboardingLanguageCode,
} from "./ui/widgets/OnboardingOverlay";
import MemoryModelDownloadDialog from "./ui/widgets/MemoryModelDownloadDialog";
import { QQAuthorizationDialog } from "./ui/widgets/QQAuthorizationDialog";
import {
  CharacterCatalog,
  compareCharacterTemplateVersions,
  getLatestCharacterTemplates,
  type CharacterCatalogActionDependencies,
} from "./ui/widgets/CharacterCatalog";
import {
  CharacterRecommendationDialog,
  type CharacterCapabilityRecommendations,
} from "./ui/widgets/CharacterRecommendationDialog";
import { useBackgroundSlideshow } from "./ui/hooks/useBackgroundSlideshow";
import type { AvatarDisplayMode, BackgroundLight } from "./features/avatar/AvatarStage";
import { distribution } from "./lib/distribution";
import { migrateLegacyCharactersToSqlite } from "./lib/legacy-character-migration";
import {
  APP_SETTING_KEYS,
  type AppSettingKey,
  dispatchRuntimeSettingsChanged,
  readBooleanSetting,
  readJsonSetting,
  readNumberSetting,
  readStringSetting,
  removeSetting,
  writeBooleanSetting,
  writeJsonSetting,
  writeStringSetting,
} from "./lib/app-settings";
import {
  createCharacterActivationService,
  type CharacterActivationService,
} from "./features/characters/character-activation";
import type {
  FrontendAssetSource,
  FrontendRuntimeState,
} from "./features/characters/character-runtime-profile";
import { resolveFrontendAssetSource } from "./features/characters/character-runtime-profile";
import { parseCharacterCueProfile } from "./features/characters/character-cue-profile";
import { applyCharacterCapabilityRecommendations } from "./features/characters/character-capability-recommendations";
import { createCharacterRuntimeOverrideService } from "./features/characters/character-runtime-override-service";
import {
  selectCharacterForEditing,
  type CharacterRuntimeOverrides,
} from "./features/characters/character-runtime-overrides";
import { providerToSetup } from "./features/onboarding/provider-setup";
import {
  createModActionDispatcher,
  getModActionFromEvent,
  type ModActionEnvelope,
} from "./core/mod-actions/dispatcher";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  onImageGenDone,
  onChatImageGenError,
  unloadMod,
  loadMod,
  installMod,
  listLive2dModels,
  getTtsConfig,
  listTtsProviders,
  listTtsVoices,
  prepareCharacterActivation,
  commitCharacterActivation,
  getCommittedCharacterRuntime,
  listCharacters,
  listCharacterTemplates,
  instantiateCharacterTemplate,
  duplicateCharacter,
  restoreCharacterDefaults,
  reconcileCharacterTemplate,
  applyCharacterTemplateReconciliation,
  createCharacter,
  createCharacterWithAvatar,
  updateCharacter,
  setUserName,
  setUserPersona,
  getJailbreakPrompt,
  setJailbreakPrompt,
  getProactiveEnabled,
  getUserProfileSettings,
  setMemoryEnabled,
  // Config Getters
  getLlmConfig,
  getImageGenConfig,
  getTelegramStatus,
  getBotConfig,
  getBotStatus,
  getAutoBackupConfig,
  getVisionConfig,
  getSttConfig,
  listMcpServers,
  listMods,
  // Actions
  fetchModels,
  listAnthropicModels,
  listOllamaModels,
  getLlamaCppStatus,
  listGptSovitsModels,
  // Config Setters
  saveLlmConfig,
  saveTtsConfig,
  saveImageGenConfig,
  saveVisionConfig,
  saveSttConfig,
  saveTelegramConfig,
  saveBotConfig,
  startTelegramBot,
  stopTelegramBot,
  startBotPlatform,
  stopBotPlatform,
  // MCP Management
  addMcpServer,
  removeMcpServer,
  reconnectMcpServer,
  refreshMcpTools,
  toggleMcpServer,
  // Memory
  listMemories,
  updateMemory,
  updateMemoryTier,
  deleteMemory,
  // ImageGen
  testSdConnection,
  setWindowSize,
  onChatImageGen,
  generateImage,
  synthesize,
  // Vision
  captureScreenNow,
  // Live2D
  deleteLive2dModel,
  importLive2dZip,
  importLive2dFolder,
  exportLive2dModel,
  renameLive2dModel,
  // Context
  setUserLanguage,
  // Types
  type Live2dModelInfo,
  type TtsSystemConfig,
  type LlmConfig,
  type SttConfig,
  type VisionConfig,
  type ImageGenSystemConfig,
  type ModManifest,
  type McpServerConfig,
  type McpServerStatus,
  type GptSovitsModels,
  type MemoryRecord,
  type TelegramStatus,
  type BotConfig,
  type BotPlatformId,
  type BotStatus,
  type CharacterRecord,
  type CharacterTemplateManifest,
  type CharacterActivationToken,
  getKokoroErrorMessage,
  isKokoroErrorCode,
} from "./lib/kokoro-bridge";
import { CameraWatcher } from "./features/camera/CameraWatcher";
import { characterAvatarPath, mapCharacterAvatarUrl } from "./ui/widgets/character-avatar-url";

const OnboardingOverlay = lazy(() => import("./ui/widgets/OnboardingOverlay"));

// Register the default slots before the first render. Mods may replace them later.
registerCoreComponents();

let _regSnap = 0;
const _subscribeFn = (cb: () => void) => {
  return registry.subscribe(() => { _regSnap++; cb(); });
};
const _getSnap = () => _regSnap;

type ModActionData = Record<string, any>;
type LegacyModActionEnvelope = ModActionEnvelope & {
  data?: ModActionData;
};

const ONBOARDING_LANGUAGE_NAMES: Record<OnboardingLanguageCode, string> = {
  en: "English",
  zh: "中文",
  "zh-TW": "繁體中文",
  ja: "日本語",
  ko: "한국어",
  ru: "Русский",
};

function App({ revealApp }: { revealApp?: () => void }) {
  const { i18n, t } = useTranslation();
  const { ask: askTts, dialog: ttsDialog } = useActionDialog();
  const { ask: askBot, dialog: botDialog } = useActionDialog();
  const [tourFromWelcome, setTourFromWelcome] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [activeSettingsTab, setActiveSettingsTab] = useState<SettingsTabId>(() => {
    const saved = readStringSetting(APP_SETTING_KEYS.settingsActiveTab, "");
    return normalizeSettingsTabId(saved);
  });
  const [displayMode, setDisplayMode] = useState<AvatarDisplayMode>(
    () => readStringSetting(APP_SETTING_KEYS.displayMode, "full") as AvatarDisplayMode
  );
  const bgSlideshow = useBackgroundSlideshow();
  const [generatedImage, setGeneratedImage] = useState<string | null>(null);

  // Subscribe to registry changes so SettingsPanel slot picks up mod overrides.
  useSyncExternalStore(_subscribeFn, _getSnap);

  const [customModelPath, setCustomModelPath] = useState<string | null>(
    () => distribution.allowCustomLive2d ? readStringSetting(APP_SETTING_KEYS.customModelPath, "") || null : null
  );
  const [characterBackground, setCharacterBackground] = useState<string | null>(
    () => readStringSetting(APP_SETTING_KEYS.characterBackground, "") || null
  );
  const [activeCharacterId, setActiveCharacterIdState] = useState(
    () => readStringSetting(APP_SETTING_KEYS.activeCharacterId, ""),
  );
  const [runtimeReady, setRuntimeReady] = useState(false);
  const [vrmModel, setVrmModel] = useState<string | null>(null);
  const [backgroundLight, setBackgroundLight] = useState<BackgroundLight | null>(null);
  // Activation callbacks outlive renders. Capture the current selection for rollback.
  const activeVrmModel = useRef<string | null>(null);

  const [gazeTracking, setGazeTracking] = useState<boolean>(
    () => readBooleanSetting(APP_SETTING_KEYS.gazeTracking, true)
  );
  const [renderFps = 60, setRenderFps] = useState<number>();
  const homeFrameLimit = useIdleFrameLimit(renderFps);
  const handleGazeTrackingChange = (enabled: boolean) => {
    setGazeTracking(enabled);
    writeBooleanSetting(APP_SETTING_KEYS.gazeTracking, enabled);
  };

  // ── Global Settings State ──
  const [availableModels, setAvailableModels] = useState<Live2dModelInfo[]>([]);
  const [responseLanguage, setResponseLanguageState] = useState(() =>
    readStringSetting(APP_SETTING_KEYS.responseLanguage, "zh")
  );

  // Full Config State
  const [ttsConfig, setTtsConfig] = useState<TtsSystemConfig | undefined>(undefined);
  const [llmConfig, setLlmConfig] = useState<LlmConfig | undefined>(undefined);
  const [sttConfig, setSttConfig] = useState<SttConfig | undefined>(undefined);
  const [visionConfig, setVisionConfig] = useState<VisionConfig | undefined>(undefined);
  const [imageGenConfig, setImageGenConfig] = useState<ImageGenSystemConfig | undefined>(undefined);
  const [telegramStatus, setTelegramStatus] = useState<TelegramStatus | undefined>(undefined);
  const [botConfig, setBotConfig] = useState<BotConfig | undefined>(undefined);
  const applyBotConfig = useCallback((config: BotConfig) => {
    setBotConfig(current => current && current.revision > config.revision ? current : config);
  }, []);
  const [botStatus, setBotStatus] = useState<BotStatus | undefined>(undefined);
  const backup = useModBackup();

  // Lists
  const [mcpServers, setMcpServers] = useState<McpServerStatus[]>([]);
  const [modList, setModList] = useState<ModManifest[]>([]);

  // Character list for mod settings
  const [characters, setCharacters] = useState<CharacterRecord[]>([]);
  const [characterTemplates, setCharacterTemplates] = useState<Array<CharacterTemplateManifest>>([]);
  const [characterCatalogError, setCharacterCatalogError] = useState<string | null>(null);
  const [characterImportError, setCharacterImportError] = useState<string | null>(null);
  const [isCharacterCatalogRetrying, setIsCharacterCatalogRetrying] = useState(false);
  const [recommendedCapabilities, setRecommendedCapabilities] = useState<{
    readonly characterName: string;
    readonly recommendations: CharacterCapabilityRecommendations;
  } | null>(null);
  const [characterToEditId, setCharacterToEditId] = useState<string | null>(null);
  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    setTourFromWelcome(false);
    setCharacterToEditId(null);
  }, []);

  // Mod-specific state exposed via props
  const [voiceInterrupt, setVoiceInterrupt] = useState(false);
  const [fetchedLlmModels, setFetchedLlmModels] = useState<string[]>([]);
  const [scannedTtsModels, setScannedTtsModels] = useState<Record<string, GptSovitsModels>>({});
  // New: Memory, MCP, Vision, ImageGen dynamic state for mods
  const [memoryList, setMemoryList] = useState<MemoryRecord[]>([]);
  const [memoryTotal, setMemoryTotal] = useState(0);
  const [sdModels, setSdModels] = useState<string[]>([]);
  const [capturedScreenUrl, setCapturedScreenUrl] = useState<string | null>(null);
  const [userLanguage, setUserLanguageState] = useState(() =>
    readStringSetting(APP_SETTING_KEYS.userLanguage, "zh")
  );
  const [proactiveEnabled, setProactiveEnabledState] = useState(() => {
    return readBooleanSetting(APP_SETTING_KEYS.proactiveEnabled, true);
  });
  function readCharacterFrontendRuntime(): FrontendRuntimeState {
    const providerId = readStringSetting(APP_SETTING_KEYS.ttsProvider, "") || null;
    const isTtsEnabled = readBooleanSetting(APP_SETTING_KEYS.ttsEnabled, false);
    const readAssetSource = (key: AppSettingKey, value: string | null): FrontendAssetSource =>
      resolveFrontendAssetSource(readStringSetting(key, "") || undefined, value);
    const live2dModel = readStringSetting(APP_SETTING_KEYS.customModelPath, "") || null;
    const background = readStringSetting(APP_SETTING_KEYS.characterBackground, "") || null;
    const cueProfile = readStringSetting(APP_SETTING_KEYS.characterCueProfile, "") || null;
    return {
      activeCharacterId: readStringSetting(APP_SETTING_KEYS.activeCharacterId, "") || null,
      live2dModel,
      vrmModel: activeVrmModel.current,
      live2dModelSource: readAssetSource(APP_SETTING_KEYS.characterLive2dSource, live2dModel),
      background,
      backgroundSource: readAssetSource(APP_SETTING_KEYS.characterBackgroundSource, background),
      tts: {
        enabled: isTtsEnabled,
        mode: !isTtsEnabled
          ? "text_only"
          : providerId === "browser"
            ? "browser"
            : "configured_provider",
        providerId,
        voice: readStringSetting(APP_SETTING_KEYS.ttsVoice, "") || null,
        speed: readNumberSetting(APP_SETTING_KEYS.ttsSpeed, 1),
        pitch: readNumberSetting(APP_SETTING_KEYS.ttsPitch, 1),
      },
      cueProfile,
      cueProfileSource: readAssetSource(APP_SETTING_KEYS.characterCueProfileSource, cueProfile),
    };
  }

  async function applyCharacterFrontendRuntime(
    runtime: Readonly<FrontendRuntimeState>,
  ): Promise<void> {
    if (runtime.activeCharacterId !== null) {
      writeStringSetting(APP_SETTING_KEYS.activeCharacterId, runtime.activeCharacterId);
      setActiveCharacterIdState(runtime.activeCharacterId);
    }
    activeVrmModel.current = runtime.vrmModel ?? null;
    setVrmModel(activeVrmModel.current);
    if (distribution.allowCustomLive2d) {
      if (runtime.live2dModel === null) {
        removeSetting(APP_SETTING_KEYS.customModelPath);
      } else {
        writeStringSetting(APP_SETTING_KEYS.customModelPath, runtime.live2dModel);
      }
      writeStringSetting(
        APP_SETTING_KEYS.characterLive2dSource,
        runtime.live2dModelSource ?? (runtime.live2dModel === null ? "none" : "user"),
      );
      setCustomModelPath(runtime.live2dModel);
    }
    if (runtime.background === null) {
      removeSetting(APP_SETTING_KEYS.characterBackground);
    } else {
      writeStringSetting(APP_SETTING_KEYS.characterBackground, runtime.background);
    }
    writeStringSetting(
      APP_SETTING_KEYS.characterBackgroundSource,
      runtime.backgroundSource ?? (runtime.background === null ? "none" : "user"),
    );
    if (runtime.cueProfile === null) {
      removeSetting(APP_SETTING_KEYS.characterCueProfile);
      removeSetting(APP_SETTING_KEYS.characterCueProfileCache);
      window.dispatchEvent(new CustomEvent("kokoro-character-cue-profile-changed", {
        detail: { cueMap: {}, semanticCueMap: {} },
      }));
    } else {
      writeStringSetting(APP_SETTING_KEYS.characterCueProfile, runtime.cueProfile);
      try {
        const response = await fetch(convertFileSrc(runtime.cueProfile));
        if (!response.ok) throw new Error(`cue profile returned ${response.status}`);
        const applied = parseCharacterCueProfile(await response.json());
        writeJsonSetting(APP_SETTING_KEYS.characterCueProfileCache, applied);
        window.dispatchEvent(new CustomEvent("kokoro-character-cue-profile-changed", {
          detail: applied,
        }));
      } catch (error) {
        console.warn("[CharacterActivation] failed to apply optional cue profile", error);
        removeSetting(APP_SETTING_KEYS.characterCueProfileCache);
        window.dispatchEvent(new CustomEvent("kokoro-character-cue-profile-changed", {
          detail: { cueMap: {}, semanticCueMap: {} },
        }));
      }
    }
    writeStringSetting(
      APP_SETTING_KEYS.characterCueProfileSource,
      runtime.cueProfileSource ?? (runtime.cueProfile === null ? "none" : "user"),
    );
    writeBooleanSetting(APP_SETTING_KEYS.ttsEnabled, runtime.tts.enabled);
    writeStringSetting(APP_SETTING_KEYS.ttsProvider, runtime.tts.providerId ?? "");
    writeStringSetting(APP_SETTING_KEYS.ttsVoice, runtime.tts.voice ?? "");
    writeStringSetting(APP_SETTING_KEYS.ttsSpeed, String(runtime.tts.speed));
    writeStringSetting(APP_SETTING_KEYS.ttsPitch, String(runtime.tts.pitch));
    setCharacterBackground(runtime.background);
  }

  const activationServiceRef = useRef<CharacterActivationService | null>(null);
  if (activationServiceRef.current === null) {
    activationServiceRef.current = createCharacterActivationService({
      beforeCharacterActivation: characterId => chatApplication.prepareCharacterSwitch(characterId),
      prepareCharacterActivation,
      commitCharacterActivation,
      getCommittedCharacterRuntime,
      readFrontendRuntime: readCharacterFrontendRuntime,
      applyFrontendRuntime: applyCharacterFrontendRuntime,
      restoreFrontendRuntime: applyCharacterFrontendRuntime,
      writeRuntimeCache: (runtime) => {
        writeJsonSetting(APP_SETTING_KEYS.characterRuntimeCache, runtime);
      },
      dispatchRuntimeChanged: (runtime) => {
        writeStringSetting(APP_SETTING_KEYS.responseLanguage, runtime.runtime.response_language);
        writeBooleanSetting(APP_SETTING_KEYS.proactiveEnabled, runtime.runtime.proactive_enabled);
        setResponseLanguageState(runtime.runtime.response_language);
        setProactiveEnabledState(runtime.runtime.proactive_enabled);
        window.dispatchEvent(new CustomEvent("kokoro-character-runtime-changed", {
          detail: runtime,
        }));
        void events.characterRuntimeCommitted.emit(runtime).catch((error) => {
          console.warn("[CharacterActivation] failed to notify auxiliary windows", error);
        });
      },
      probeLocalTtsPreset: async (endpoint) => {
        try {
          const response = await fetch(endpoint, { method: "GET" });
          return response.ok;
        } catch {
          return false;
        }
      },
      presentLocalTtsPresetProbe: async ({ endpoint, available }) => {
        await askTts({
          title: i18n.t("settings.tabs.tts"),
          description: i18n.t(available
            ? "characterCatalog.ttsProbe.available"
            : "characterCatalog.ttsProbe.unavailable", { endpoint }),
          confirmLabel: i18n.t("common.actions.done"),
        });
      },
      confirmLocalTtsPresetSave: async ({ endpoint, available }) => {
        if (!available) return false;
        return await askTts({
          title: i18n.t("settings.tabs.tts"),
          description: i18n.t("characterCatalog.ttsProbe.confirm", { endpoint }),
          confirmLabel: i18n.t("common.actions.save"),
          cancelLabel: i18n.t("common.actions.cancel"),
        }) !== null;
      },
      saveConfirmedLocalTtsPreset: async (token: Readonly<CharacterActivationToken>) => {
        const resolved = token.resolved_runtime.tts;
        const id = resolved.local_preset;
        const providerType = resolved.provider_type;
        const endpoint = resolved.endpoint;
        if (id == null || providerType == null || endpoint == null) return;
        const config = await getTtsConfig();
        const existing = config.providers.find((provider) => provider.id === id);
        const nextConfig: TtsSystemConfig = {
          ...config,
          default_provider: id,
          providers: existing
            ? config.providers.map((provider) => provider.id === id
              ? {
                ...provider,
                provider_type: providerType,
                enabled: true,
                // The allowlisted preset owns its conventional loopback
                // endpoint; never retain a stale custom/remote endpoint.
                endpoint,
                base_url: endpoint,
                default_voice: provider.default_voice ?? resolved.voice,
              }
              : provider)
            : [
              ...config.providers,
              {
                id,
                provider_type: providerType,
                enabled: true,
                endpoint,
                base_url: endpoint,
                default_voice: resolved.voice,
                extra: {},
              },
            ],
        };
        await saveTtsConfig(nextConfig);
        setTtsConfig(nextConfig);
      },
    });
  }
  const characterActivation = activationServiceRef.current;
  const characterRuntimeOverrides = createCharacterRuntimeOverrideService({
    getCharacter: async (characterId) => {
      const all = await listCharacters();
      return selectCharacterForEditing(all, characterId);
    },
    updateCharacter: async (character) => {
      const { created_at: _createdAt, ...request } = character;
      await updateCharacter(request);
    },
    activateCharacter: (characterId) => characterActivation.activateCharacter(characterId),
    now: Date.now,
  });

  async function provisionMissingCharacterTemplates(
    existingCharacters: ReadonlyArray<CharacterRecord>,
    templates: ReadonlyArray<CharacterTemplateManifest>,
    requestedId?: string,
  ): Promise<Array<CharacterRecord>> {
    const provisionedIds = new Set(
      readJsonSetting<Array<string>>(APP_SETTING_KEYS.provisionedCharacterTemplateIds, []),
    );
    let allCharacters = Array.from(existingCharacters);
    let changed = false;
    for (const template of getLatestCharacterTemplates(templates)) {
      if (needsCharacterInstance(template.id, allCharacters, provisionedIds, requestedId)) {
        const instanceId = allCharacters.some((character) => character.id === template.id)
          ? `${template.id}-${crypto.randomUUID()}`
          : template.id;
        const now = Date.now();
        await instantiateCharacterTemplate({
          language: i18n.resolvedLanguage ?? i18n.language,
          template_id: template.id,
          template_version: template.version,
          instance_id: instanceId,
          user_nickname: readStringSetting(APP_SETTING_KEYS.userName, "") || "User",
          created_at: now,
          updated_at: now,
        });
        allCharacters = await listCharacters();
      }
      if (provisionedIds.has(template.id)) continue;
      provisionedIds.add(template.id);
      changed = true;
    }
    if (changed) {
      writeJsonSetting(APP_SETTING_KEYS.provisionedCharacterTemplateIds, Array.from(provisionedIds));
    }
    return allCharacters;
  }

  async function loadCharacterCatalog(requestedId?: string): Promise<{ all: Array<CharacterRecord>; templates: Array<CharacterTemplateManifest> }> {
    try {
      const [loadedCharacters, templates] = await Promise.all([listCharacters(), listCharacterTemplates()]);
      const all = await provisionMissingCharacterTemplates(loadedCharacters, templates, requestedId);
      setCharacters(all);
      setCharacterTemplates(templates);
      setCharacterCatalogError(null);
      return { all, templates };
    } catch (error) {
      const message = getKokoroErrorMessage(error);
      setCharacterCatalogError(message);
      throw error;
    }
  }

  async function restoreCharacterCatalog() {
    try {
      const { all, templates } = await loadCharacterCatalog();
      const refreshed = new Set<string>();
      for (const record of all.filter(isOriginalBundledProfile)) {
        const target = templates.find(item => item.id === record.template_id
          && item.author === "Kokoro Engine" && item.version === bundledTemplateVersion(record.template_id));
        if (!target) continue;
        try {
          const preview = await reconcileCharacterTemplate({ instance_id: record.id, template_version: target.version });
          if (preview.current_template_version !== record.template_version || preview.template_id !== record.template_id) continue;
          // The three-way merge keeps user text on conflicts. Preserve the entire live model/voice profile.
          await applyCharacterTemplateReconciliation({
            instance_id: record.id,
            expected_current_template_version: preview.current_template_version,
            expected_new_template_version: preview.available_template_version,
            selected: { ...preview.merged, runtime: JSON.parse(record.runtime_profile_json) },
            updated_at: Date.now(),
          });
          refreshed.add(record.id);
        } catch (error) {
          console.warn("[App] Could not refresh bundled profile", record.id, error);
        }
      }
      if (refreshed.size) setCharacters(await listCharacters());
      const recovered = await characterActivation.recoverCommittedRuntime();
      if (recovered && refreshed.has(recovered.runtime.character_id)) {
        await characterActivation.activateCharacter(recovered.runtime.character_id);
      } else if (recovered === null) {
        const savedId = readStringSetting(APP_SETTING_KEYS.activeCharacterId, "");
        const fallback = all.find(character => character.id === (savedId || "kokoro")) ?? all[0];
        if (fallback) {
          await characterActivation.activateCharacter(fallback.id);
        }
      }
    } catch (error) {
      setCharacterCatalogError(getKokoroErrorMessage(error));
      throw error;
    }
  }

  async function retryCharacterCatalog(): Promise<void> {
    setIsCharacterCatalogRetrying(true);
    try {
      await restoreCharacterCatalog();
    } catch (error) {
      console.error("[App] Failed to reload character catalog:", error);
    } finally {
      setIsCharacterCatalogRetrying(false);
    }
  }

  async function reconcileCharacterCatalogAfterContentChange(requestedId?: string): Promise<void> {
    const { all } = await loadCharacterCatalog(requestedId);
    if (requestedId && !all.some(character => character.template_id === requestedId)) {
      throw new Error(t("contentLibrary.addFailed"));
    }
    await characterActivation.recoverCommittedRuntime();
  }

  async function updateActiveCharacterRuntime(
    overrides: Readonly<CharacterRuntimeOverrides>,
  ): Promise<void> {
    const characterId = readStringSetting(APP_SETTING_KEYS.activeCharacterId, "");
    if (!characterId) throw new Error("active character is unavailable");
    await characterRuntimeOverrides.update(characterId, overrides);
    setCharacters(await listCharacters());
  }

  function readActiveCharacterTtsRuntime(): NonNullable<CharacterRuntimeOverrides["tts"]> {
    const providerId = readStringSetting(APP_SETTING_KEYS.ttsProvider, "") || null;
    const provider = ttsConfig?.providers.find((candidate) => candidate.id === providerId);
    return {
      enabled: readBooleanSetting(APP_SETTING_KEYS.ttsEnabled, false),
      providerId,
      providerType: provider?.provider_type ?? null,
      voice: readStringSetting(APP_SETTING_KEYS.ttsVoice, "") || null,
      speed: readNumberSetting(APP_SETTING_KEYS.ttsSpeed, 1),
      pitch: readNumberSetting(APP_SETTING_KEYS.ttsPitch, 1),
    };
  }

  const modPermissions = useMemo(
    () => Object.fromEntries(
      modList.map((mod) => [mod.id, mod.permissions ?? []]),
    ),
    [modList],
  );

  useEffect(() => {
    registry.setModPermissions(modPermissions);
  }, [modPermissions]);

  const handleDisplayModeChange = (mode: AvatarDisplayMode) => {
    setDisplayMode(mode);
    writeStringSetting(APP_SETTING_KEYS.displayMode, mode);
  };

  const handleCustomModelChange = (path: string | null) => {
    if (!distribution.allowCustomLive2d) return;
    void updateActiveCharacterRuntime({ live2dModel: path, vrmModel: null }).catch((error) => {
      console.error("[App] Failed to update active character model:", error);
    });
  };

  const handleRenderFpsChange = async (fps: number) => {
    const config = await commands.getPetConfig();
    // The native save broadcasts the persisted settings to the pet window.
    await commands.savePetConfig({ ...config, render_fps: fps });
    setRenderFps(fps);
  };

  const applyOnboardingLanguage = (language: OnboardingLanguageCode) => {
    const label = ONBOARDING_LANGUAGE_NAMES[language];
    i18n.changeLanguage(language);
    writeStringSetting(APP_SETTING_KEYS.appLanguage, language);
    writeStringSetting(APP_SETTING_KEYS.userLanguage, label);
    setUserLanguageState(label);
    setUserLanguage(label).catch(console.error);
  };

  const onboarding = useOnboarding({
    llmConfig,
    setLlmConfig,
    activateCharacter: async id => {
      await characterActivation.activateCharacter(id);
      const language = readStringSetting(APP_SETTING_KEYS.userLanguage, "");
      if (language) await updateActiveCharacterRuntime({ responseLanguage: language });
    },
    applyLanguage: applyOnboardingLanguage,
  });
  useEffect(() => {
    if (!runtimeReady || !revealApp) return;
    // Onboarding is usable before a model loads. Missing models and custom
    // stages that never report readiness must not block access to settings.
    if (onboarding.open) return revealApp();
    const fallback = window.setTimeout(revealApp, 3000);
    return () => window.clearTimeout(fallback);
  }, [runtimeReady, onboarding.open, revealApp]);

  const layout = useHomeLayout({
    onModelLoaded: revealApp,
    displayMode, customModelPath, vrmModel, backgroundLight, runtimeReady, gazeTracking, renderFps: homeFrameLimit,
    idle: homeFrameLimit < renderFps, onboardingOpen: onboarding.open,
  });
  const memoryModelDialog = useMemoryModelDownload(
    (onboarding.open && onboarding.overlay.draft.step === "chat") || (settingsOpen && activeSettingsTab === "memory"),
  );
  // The built-in settings editor owns its speech lists. Only a replacement
  // settings component needs the host to supply them.
  const [modSpeech, setModSpeech] = useState<{
    ttsProviders: Awaited<ReturnType<typeof listTtsProviders>>;
    ttsVoices: Awaited<ReturnType<typeof listTtsVoices>>;
  }>({ ttsProviders: [], ttsVoices: [] });
  const modSettingsOpen = settingsOpen && registry.isModComponent("SettingsPanel");
  useEffect(() => {
    if (!modSettingsOpen) return;
    let current = true;
    void Promise.all([listTtsProviders(), listTtsVoices()])
      .then(([ttsProviders, ttsVoices]) => { if (current) setModSpeech({ ttsProviders, ttsVoices }); })
      .catch(() => console.warn("[App] Could not load Mod speech settings"));
    return () => { current = false; };
  }, [modSettingsOpen, ttsConfig]);
  const authorizationDialog = useQQAuthorization(applyBotConfig);

  useEffect(() => {
    const sync = () => {
      setWindowSize(window.innerWidth, window.innerHeight).catch(console.error);
    };
    sync();
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, []);

  // Listen for pet window requesting main window to show
  useEffect(() => {
    const subscriptions = createEventSubscriptions();
    subscriptions.listen(events.showMainWindow.listen, async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const win = getCurrentWindow();
      await win.unminimize().catch(console.error);
      await win.setFocus().catch(console.error);
    });
    return subscriptions.dispose;
  }, []);

  useEffect(() => {
    ttsService.init();

    commands.getPetConfig()
      .then(cfg => setRenderFps(current => current ?? cfg.render_fps))
      .catch(err => console.error("[App] Failed to load pet config:", err));

    // Deliver each domain independently. A slow integration must not hold up first chat.
    let active = true;
    function load<T>(domain: string, read: () => Promise<T>, apply: (value: T) => void) {
      void read().then(value => { if (active) apply(value); })
        .catch(() => console.warn("[App] Could not load", domain));
    }
    load("llm", getLlmConfig, llm => {
      setLlmConfig(llm);
      const provider = llm.providers.find(item => item.id === llm.active_provider) ?? llm.providers[0];
      if (provider) onboarding.setProviderSetup(providerToSetup(provider));
    });
    load("tts", getTtsConfig, setTtsConfig);
    load("stt", getSttConfig, setSttConfig);
    load("vision", getVisionConfig, setVisionConfig);
    load("images", getImageGenConfig, config => setImageGenConfig(current => current ?? config));
    load("mcp", listMcpServers, setMcpServers);
    load("mods", listMods, setModList);
    load("proactive", getProactiveEnabled, value => {
      setProactiveEnabledState(value);
      writeBooleanSetting(APP_SETTING_KEYS.proactiveEnabled, value);
    });
    load("telegram", getTelegramStatus, setTelegramStatus);
    load("bot config", getBotConfig, applyBotConfig);
    load("bot status", getBotStatus, setBotStatus);
    load("backup", getAutoBackupConfig, backup.setAutoBackupConfig);

    // User language is application-wide. Character response language is
    // restored by the committed activation runtime below.
    const savedUserLang = readStringSetting(APP_SETTING_KEYS.userLanguage, "");
    if (savedUserLang) setUserLanguage(savedUserLang).catch(console.error);

    const userProfileHydration = getUserProfileSettings()
      .then((profile) => {
        if (!profile) return;
        writeStringSetting(APP_SETTING_KEYS.userName, profile.user_name);
        writeStringSetting(APP_SETTING_KEYS.userPersona, profile.user_persona);
      })
      .catch(err => console.error("[App] Failed to restore user profile:", err));

    // These may be slower (file system scans, network)
    if (distribution.allowCustomLive2d) {
      listLive2dModels()
        .then(models => setAvailableModels(models))
        .catch(err => console.error("[App] Failed to list Live2D models:", err));
    }
    // Backend committed runtime is authoritative for startup and window recreation.
    userProfileHydration.finally(async () => {
      if (!active) return;
      try {
        await migrateLegacyCharactersToSqlite().catch(error => {
          console.warn("[App] Could not read legacy profiles, continuing with SQLite", error);
        });
        if (!active) return;
        await restoreCharacterCatalog();
      } catch (e) {
        console.error("[App] Failed to restore committed character runtime:", e);
      } finally {
        setRuntimeReady(true);
      }
    });

    return () => { active = false; ttsService.cleanup(); };
  }, []);

  const [contentNotice, setContentNotice] = useState<ModerationCode | null>(null);
  const reportActionFailure = useCallback((label: string, error: unknown) => {
    const code = moderationCode(error);
    if (code) setContentNotice(code);
    else console.error(label, error);
  }, []);
  useEffect(() => {
    if (!contentNotice) return;
    const timer = window.setTimeout(() => setContentNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [contentNotice]);

  useEffect(() => {
    const subscriptions = createEventSubscriptions();
    const imageEvents = createImageEventHandlers({
      getView: () => chatApplication.getSnapshot(),
      generate: generateImage,
      showImage: result => setGeneratedImage(convertFileSrc(result.image_url)),
      selectGeneratedBackground: () => bgSlideshow.setConfig({ mode: "generated" }),
      onError: error => reportActionFailure("[App] chat-imagegen generation failed:", error),
    });
    subscriptions.listen(onImageGenDone, imageEvents.onImageDone);
    if (distribution.restrictExplicitContent) subscriptions.listen(onChatImageGenError, imageEvents.onImageError);
    subscriptions.listen(onChatImageGen, imageEvents.onBackgroundRequested);

    return subscriptions.dispose;
  }, [reportActionFailure]);

  useModEvents();

  // ── MOD System: Action listener for UI components ──
  const dispatchSimpleModAction = createModActionDispatcher({
    export_backup: backup.exportBackup,
    select_import_backup: backup.selectBackup,
    run_auto_backup_now: backup.runNow,
    pick_auto_backup_dir: backup.pickDirectory,
    close_settings: () => {
      closeSettings();
    },
    set_display_mode: ({ data }) => {
      if (data && typeof data === "object") {
        const mode = (data as { mode?: unknown }).mode;
        if (mode) {
          handleDisplayModeChange(String(mode) as AvatarDisplayMode);
        }
      }
    },
    set_gaze_tracking: ({ data }) => {
      const enabled = Boolean((data as { enabled?: unknown } | undefined)?.enabled);
      handleGazeTrackingChange(enabled);
    },
    set_render_fps: ({ data }) => {
      const raw = (data as { fps?: unknown } | undefined)?.fps;
      const fps = Number.parseInt(String(raw), 10);
      if (Number.isFinite(fps)) {
        return handleRenderFpsChange(Math.max(0, fps));
      }
    },
    set_background: ({ data }) => {
      const url = (data as { url?: unknown } | undefined)?.url;
      if (typeof url === "string" && url) {
        setGeneratedImage(url);
        bgSlideshow.setConfig({ mode: "generated" });
      }
    },
    set_voice_interrupt: ({ data }) => {
      setVoiceInterrupt(Boolean((data as { enabled?: unknown } | undefined)?.enabled));
    },
    import_bg_images: async () => {
      await bgSlideshow.importFiles(await pickBackgroundImages("files"));
    },
    import_bg_folder: async () => {
      await bgSlideshow.importFiles(await pickBackgroundImages("folder"));
    },
    set_vision_enabled: ({ data }) => {
      const enabled = Boolean((data as { enabled?: unknown } | undefined)?.enabled);
      writeBooleanSetting(APP_SETTING_KEYS.visionEnabled, enabled);
      dispatchRuntimeSettingsChanged("vision");
    },
  });

  async function importCharacterFromFile(): Promise<void> {
    setCharacterImportError(null);
    await new Promise<void>((resolve, reject) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".json,.png";
      let settled = false;
      const settle = (callback: () => void) => {
        if (settled) return;
        settled = true;
        callback();
      };
      input.addEventListener("cancel", () => settle(resolve), { once: true });
      input.onchange = (event) => {
        const file = (event.target as HTMLInputElement).files?.[0];
        if (!file) {
          settle(resolve);
          return;
        }
        void (async () => {
          try {
            const { parseCharacterCard } = await import("./lib/character-card-parser");
            const profile = await parseCharacterCard(file);
            const id = crypto.randomUUID();
            const now = Date.now();
            const avatarPath = profile.avatar_bytes
              ? `character-instance-resource://${id}/avatar.png`
              : profile.avatar_path;
            const record = {
              id,
              name: profile.name,
              description: profile.description,
              persona: profile.persona,
              avatar_path: avatarPath,
              greeting: profile.greeting,
              example_dialogue: profile.example_dialogue,
              user_nickname: profile.user_nickname,
              source_format: profile.source_format,
              created_at: now,
              updated_at: now,
            };
            if (profile.avatar_bytes) {
              await createCharacterWithAvatar(record, profile.avatar_bytes);
            } else {
              await createCharacter(record);
            }
            const all = await listCharacters();
            setCharacters(all);
            setCharacterImportError(null);
            if (all.some((character) => character.id === id)) {
              await characterActivation.activateCharacter(id);
            }
            settle(resolve);
          } catch (error) {
            settle(() => reject(error));
          }
        })();
      };
      input.click();
    });
  }

  const handleModAction = (e: Event) => {
    const action = getModActionFromEvent(e);
    if (!action) return;

    void dispatchSimpleModAction(action).then((handled) => {
      if (handled) return;
      handleLegacyModAction(action as LegacyModActionEnvelope);
    }).catch((err) => {
      console.error("[App] Mod action dispatch failed:", err);
    });
  };

  const handleLegacyModAction = (detail: LegacyModActionEnvelope) => {
    if (!distribution.allowJailbreak &&
      (detail.action === "export_jailbreak_prompt" || detail.action === "import_jailbreak_prompt")) return;
    if (!distribution.allowCustomLive2d && [
      "set_model", "set_custom_model", "import_model", "export_live2d_model",
      "delete_live2d_model", "rename_live2d_model", "refresh_live2d_models", "refresh_models",
    ].includes(detail.action)) return;
    if (detail.action === 'send_message' && detail.data?.message) {
      const message = detail.data.message;
      void (async () => {
        try {
          const clientRequestId = `mod_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
            await submitChat({
              message,
              character_id: readStringSetting(APP_SETTING_KEYS.activeCharacterId, "") || undefined,
              client_request_id: clientRequestId,
            });
        } catch (err) {
          reportActionFailure("[App] Mod send_message failed:", err);
        }
      })();
    }
    // New settings actions
    if (detail.action === 'set_model' && detail.data?.model) {
      const model = detail.data.model;
      const target = availableModels.find(m => m.name === model || m.path === model);
      if (target) handleCustomModelChange(target.path);
    }
    if (detail.action === 'set_persona' && detail.data?.persona) {
      void updateActiveCharacterRuntime({ persona: detail.data.persona })
        .catch(error => reportActionFailure("[App] Persona update failed:", error));
    }
    if (detail.action === 'set_language' && detail.data?.language) {
      void updateActiveCharacterRuntime({ responseLanguage: detail.data.language }).catch(console.error);
    }
    // Full Config Save Handlers
    if (detail.action === 'save_llm_config' && detail.data?.config) {
      setLlmConfig(detail.data.config);
      saveLlmConfig(detail.data.config).catch(console.error);
    }
    if (detail.action === 'save_tts_config' && detail.data?.config) {
      const config = detail.data.config as TtsSystemConfig;
      setTtsConfig(config);
      saveTtsConfig(config).then(() => {
        const provider = config.providers.find((candidate) => candidate.id === config.default_provider) ?? null;
        return updateActiveCharacterRuntime({
          tts: {
            enabled: provider?.enabled === true,
            providerId: provider?.id ?? null,
            providerType: provider?.provider_type ?? null,
            voice: provider?.default_voice ?? null,
            speed: 1,
            pitch: 1,
          },
        });
      }).catch(console.error);
    }
    if (detail.action === 'save_stt_config' && detail.data?.config) {
      setSttConfig(detail.data.config);
      saveSttConfig(detail.data.config).catch(console.error);
    }
    if (detail.action === 'save_image_gen_config' && detail.data?.config) {
      setImageGenConfig(detail.data.config);
      saveImageGenConfig(detail.data.config).catch(console.error);
    }
    if (detail.action === 'save_vision_config' && detail.data?.config) {
      setVisionConfig(detail.data.config);
      saveVisionConfig(detail.data.config).catch(console.error);
    }
    if (detail.action === 'save_telegram_config' && detail.data?.config) {
      const revision = detail.data.revision;
      if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
        console.error("[App] Saving Telegram configuration requires the revision from the config read");
        return;
      }
      void saveTelegramConfig(revision, detail.data.config).then(savedConfig => {
        applyBotConfig(savedConfig);
        void Promise.all([
          getBotStatus().then(setBotStatus),
          getTelegramStatus().then(setTelegramStatus),
        ]).catch(error => console.error("[App] Telegram configuration saved, but refreshing Bot settings failed", error));
      })
        .catch(error => {
          console.error("[App] Failed to save Telegram configuration", error);
          if (isKokoroErrorCode(error, "BotConfigConflict")) {
            void askBot({
              title: t("settings.tabs.bot"),
              description: t("bot.config_conflict.stale"),
              confirmLabel: t("common.actions.done"),
            });
          }
        });
    }
    if (detail.action === 'save_bot_config' && detail.data?.config) {
      saveBotConfig(detail.data.config)
        .then(savedConfig => {
          applyBotConfig(savedConfig);
          return Promise.all([getBotStatus(), getTelegramStatus()]);
        })
        .then(([status, telegramStatus]) => {
          setBotStatus(status);
          setTelegramStatus(telegramStatus);
        })
        .catch(console.error);
    }
    if (detail.action === 'refresh_bot_status') {
      Promise.all([getBotConfig(), getBotStatus(), getTelegramStatus()])
        .then(([config, status, telegramStatus]) => {
          applyBotConfig(config);
          setBotStatus(status);
          setTelegramStatus(telegramStatus);
        })
        .catch(console.error);
    }
    if (detail.action === 'start_bot_platform' && detail.data?.platform) {
      const platform = detail.data.platform as BotPlatformId;
      const start = platform === "telegram"
        ? startTelegramBot()
        : startBotPlatform(platform as Exclude<BotPlatformId, "telegram">);
      start
        .then(() => Promise.all([getBotStatus(), getTelegramStatus()]))
        .then(([status, telegramStatus]) => {
          setBotStatus(status);
          setTelegramStatus(telegramStatus);
        })
        .catch(console.error);
    }
    if (detail.action === 'stop_bot_platform' && detail.data?.platform) {
      const platform = detail.data.platform as BotPlatformId;
      const stop = platform === "telegram"
        ? stopTelegramBot()
        : stopBotPlatform(platform as Exclude<BotPlatformId, "telegram">);
      stop
        .then(() => Promise.all([getBotStatus(), getTelegramStatus()]))
        .then(([status, telegramStatus]) => {
          setBotStatus(status);
          setTelegramStatus(telegramStatus);
        })
        .catch(console.error);
    }
    if (detail.action === 'confirm_import_backup') {
      void backup.importBackup(detail.data ?? {});
    }
    if (detail.action === 'save_auto_backup_config' && detail.data?.config) {
      backup.saveSchedule(detail.data.config);
    }

    // New Actions for Mod Settings
    if (detail.action === 'fetch_llm_models' && detail.data) {
      // detail.data should contain { providerType, baseUrl, apiKey }
      const { providerType, baseUrl, apiKey } = detail.data;
      if (providerType === 'ollama') {
        listOllamaModels(baseUrl || "http://localhost:11434")
          .then(models => setFetchedLlmModels(models.map(m => m.name)))
          .catch(err => console.error("[App] Failed to list Ollama models:", err));
      } else if (providerType === 'anthropic') {
        listAnthropicModels(baseUrl || "https://api.anthropic.com/v1", apiKey || "")
          .then(models => setFetchedLlmModels(models))
          .catch(err => console.error("[App] Failed to list Anthropic models:", err));
      } else if (providerType === 'llama_cpp') {
        getLlamaCppStatus(baseUrl || "http://127.0.0.1:8080")
          .then(status => setFetchedLlmModels(status.available_models))
          .catch(err => console.error("[App] Failed to inspect llama.cpp server:", err));
      } else {
        fetchModels(baseUrl || "https://api.openai.com/v1", apiKey || "")
          .then(models => setFetchedLlmModels(models))
          .catch(err => console.error("[App] Failed to fetch LLM models:", err));
      }
    }

    if (detail.action === 'scan_gpt_sovits_models' && detail.data) {
      const { providerId, installPath } = detail.data;
      if (installPath) {
        listGptSovitsModels(installPath)
          .then(models => setScannedTtsModels(prev => ({ ...prev, [providerId]: models })))
          .catch(err => console.error("[App] Failed to scan GPT-SoVITS:", err));
      }
    }

    if (detail.action === 'export_jailbreak_prompt') {
      void (async () => {
        try {
          const prompt = await getJailbreakPrompt();
          const filePath = await save({
            defaultPath: 'jailbreak_prompt.txt',
            filters: [{ name: 'Text', extensions: ['txt'] }],
          });
          if (filePath) await writeTextFile(filePath, prompt);
        } catch (err) {
          console.error('[App] Jailbreak export failed:', err);
        }
      })();
    }
    if (detail.action === 'import_jailbreak_prompt') {
      void (async () => {
        try {
          const selected = await open({
            multiple: false,
            filters: [{ name: 'Text', extensions: ['txt'] }],
          });
          if (selected && typeof selected === 'string') {
            const content = await readTextFile(selected);
            await setJailbreakPrompt(content);
          }
        } catch (err) {
          console.error('[App] Jailbreak import failed:', err);
        }
      })();
    }

    if (detail.action === 'set_proactive_enabled') {
      const enabled = !!detail.data?.enabled;
      void updateActiveCharacterRuntime({ proactiveEnabled: enabled }).catch(console.error);
    }

    // ── Background Config Actions ────────────────────
    if (detail.action === 'set_bg_config' && detail.data) {
      bgSlideshow.setConfig(detail.data);
    }
    if (detail.action === 'remove_bg_image' && detail.data?.index !== undefined) {
      bgSlideshow.removeImage(detail.data.index).catch((e) => console.error("remove_bg_image event failed:", e));
    }
    if (detail.action === 'clear_bg_images') {
      bgSlideshow.clearImages().catch((e) => console.error("clear_bg_images event failed:", e));
    }

    // ── TTS Playback Actions ────────────────────────
    if (detail.action === 'set_tts_enabled') {
      void updateActiveCharacterRuntime({
        tts: { ...readActiveCharacterTtsRuntime(), enabled: !!detail.data?.enabled },
      }).catch(console.error);
    }
    if (detail.action === 'set_tts_speed' && detail.data?.speed !== undefined) {
      void updateActiveCharacterRuntime({
        tts: { ...readActiveCharacterTtsRuntime(), speed: Number(detail.data.speed) || 1 },
      }).catch(console.error);
    }
    if (detail.action === 'set_tts_pitch' && detail.data?.pitch !== undefined) {
      void updateActiveCharacterRuntime({
        tts: { ...readActiveCharacterTtsRuntime(), pitch: Number(detail.data.pitch) || 1 },
      }).catch(console.error);
    }
    if (detail.action === 'test_tts') {
      synthesize("Hello! This is a test of the TTS system.", {
        provider_id: readStringSetting(APP_SETTING_KEYS.ttsProvider, "") || undefined,
        voice: readStringSetting(APP_SETTING_KEYS.ttsVoice, "") || undefined,
        speed: readNumberSetting(APP_SETTING_KEYS.ttsSpeed, 1.0),
        pitch: readNumberSetting(APP_SETTING_KEYS.ttsPitch, 1.0),
      }).catch(err => reportActionFailure('[App] TTS test failed:', err));
    }
    if (detail.action === 'set_tts_playback' && detail.data) {
      const { speed, pitch, voice, provider } = detail.data;
      const current = readActiveCharacterTtsRuntime();
      const providerId = provider === undefined ? current.providerId : String(provider);
      const providerConfig = ttsConfig?.providers.find((candidate) => candidate.id === providerId);
      void updateActiveCharacterRuntime({
        tts: {
          ...current,
          providerId,
          providerType: providerConfig?.provider_type ?? current.providerType,
          speed: speed === undefined ? current.speed : Number(speed) || 1,
          pitch: pitch === undefined ? current.pitch : Number(pitch) || 1,
          voice: voice === undefined ? current.voice : String(voice),
        },
      }).catch(console.error);
    }

    // ── MCP Actions ────────────────────────────────
    if (detail.action === 'list_mcp_servers') {
      listMcpServers()
        .then(servers => setMcpServers(servers))
        .catch(err => console.error('[App] MCP list failed:', err));
    }
    if (detail.action === 'add_mcp_server' && (detail.data?.config || detail.data?.json)) {
      let configs: McpServerConfig[];
      try {
        configs = detail.data?.config ? [detail.data.config as McpServerConfig] : parseMcpJson(String(detail.data.json));
      } catch (err) {
        console.error('[App] MCP JSON parse failed:', err);
        return;
      }
      Promise.all(configs.map(config => addMcpServer(config)))
        .then(() => listMcpServers())
        .then(servers => setMcpServers(servers))
        .catch(err => console.error('[App] MCP add failed:', err));
    }
    if (detail.action === 'remove_mcp_server' && detail.data?.name) {
      removeMcpServer(detail.data.name)
        .then(() => listMcpServers())
        .then(servers => setMcpServers(servers))
        .catch(err => console.error('[App] MCP remove failed:', err));
    }
    if (detail.action === 'reconnect_mcp_server' && detail.data?.name) {
      reconnectMcpServer(detail.data.name)
        .then(() => listMcpServers())
        .then(servers => setMcpServers(servers))
        .catch(err => console.error('[App] MCP reconnect failed:', err));
    }
    if (detail.action === 'toggle_mcp_server' && detail.data?.name) {
      toggleMcpServer(detail.data.name, !!detail.data.enabled)
        .then(() => listMcpServers())
        .then(servers => setMcpServers(servers))
        .catch(err => console.error('[App] MCP toggle failed:', err));
    }
    if (detail.action === 'refresh_mcp_tools') {
      refreshMcpTools()
        .then(() => listMcpServers())
        .then(servers => setMcpServers(servers))
        .catch(err => console.error('[App] MCP refresh failed:', err));
    }

    // ── Mod Unload Action ─────────────────────────────
    if (detail.action === 'unload_mod') {
      unloadMod().catch(err => console.error('[App] Mod unload failed:', err));
    }
    if (detail.action === 'refresh_mods') {
      listMods()
        .then(mods => setModList(mods))
        .catch(err => console.error('[App] Mod list failed:', err));
    }
    if (detail.action === 'load_mod' && detail.data?.id) {
      loadMod(detail.data.id)
        .then(() => listMods())
        .then(mods => setModList(mods))
        .catch(err => console.error('[App] Mod load failed:', err));
    }
    if (detail.action === 'import_mod_archive') {
      void (async () => {
        try {
          const selected = await open({
            multiple: false,
            filters: [{ name: 'Mod Archive', extensions: ['zip'] }],
          });
          if (!selected || typeof selected !== 'string') return;
          await installMod(selected);
          const mods = await listMods();
          setModList(mods);
        } catch (err) {
          console.error('[App] Mod import failed:', err);
        }
      })();
    }

    // ── Memory Actions ─────────────────────────────
    if (detail.action === 'list_memories' && detail.data?.characterId) {
      const { characterId, limit, offset } = detail.data;
      listMemories(characterId, limit || 50, offset || 0)
        .then(res => { setMemoryList(res.memories); setMemoryTotal(res.total); })
        .catch(err => console.error('[App] Memory list failed:', err));
    }
    if (detail.action === 'update_memory' && detail.data) {
      const { id, content, importance } = detail.data;
      const characterId = activeCharacterId.trim();
      if (!characterId) return;
      updateMemory(characterId, id, content, importance)
        .then(() => {
          if (detail.data?.tier) return updateMemoryTier(characterId, id, detail.data.tier);
        })
        .catch(err => reportActionFailure('[App] Memory update failed:', err));
    }
    if (detail.action === 'delete_memory' && detail.data?.id !== undefined) {
      const characterId = activeCharacterId.trim();
      if (!characterId) return;
      deleteMemory(characterId, detail.data.id)
        .catch(err => console.error('[App] Memory delete failed:', err));
    }

    // ── ImageGen Actions ───────────────────────────
    if (detail.action === 'test_sd_connection' && detail.data?.baseUrl) {
      testSdConnection(detail.data.baseUrl)
        .then(models => setSdModels(models))
        .catch(err => console.error('[App] SD connection test failed:', err));
    }
    if (detail.action === 'test_image_gen') {
      generateImage("A cute chibi anime character, white background, high quality", detail.data?.providerId)
        .then(result => console.log('[App] Image generation test completed:', result.image_url))
        .catch(err => reportActionFailure('[App] Image generation test failed:', err));
    }

    // ── Vision Actions ─────────────────────────────
    if (detail.action === 'capture_screen') {
      captureScreenNow()
        .then(url => setCapturedScreenUrl(url))
        .catch(err => console.error('[App] Screen capture failed:', err));
    }

    // ── Live2D Model Actions ──────────────────────
    if (detail.action === 'delete_live2d_model' && detail.data?.modelName) {
      deleteLive2dModel(detail.data.modelName)
        .then(() => listLive2dModels())
        .then(models => setAvailableModels(models))
        .catch(err => console.error('[App] Live2D delete failed:', err));
    }
    if (detail.action === 'refresh_live2d_models' || detail.action === 'refresh_models') {
      listLive2dModels()
        .then(models => setAvailableModels(models))
        .catch(err => console.error('[App] Live2D refresh failed:', err));
    }
    if (detail.action === 'set_custom_model') {
      const newPath = detail.data?.path ?? null;
      handleCustomModelChange(newPath);
    }
    if (detail.action === 'import_model') {
      void open({
        multiple: false,
        filters: [
          { name: 'Live2D Package (zip)', extensions: ['zip'] },
          { name: 'Live2D Model', extensions: ['model3.json'] },
        ],
      }).then(async selected => {
        if (!selected) return;
        const importModel = selected.toLowerCase().endsWith('.zip') ? importLive2dZip : importLive2dFolder;
        const modelPath = await importModel(selected);
        await updateActiveCharacterRuntime({ live2dModel: modelPath, vrmModel: null });
        setAvailableModels(await listLive2dModels());
      }).catch(error => console.error('[App] Live2D import failed:', error));
    }
    if (detail.action === 'export_live2d_model') {
      void (async () => {
        try {
          const modelPath = detail.data?.path || customModelPath;
          const selectedModel = availableModels.find(m => m.path === modelPath);
          if (!modelPath || !selectedModel) return;
          const filePath = await save({
            defaultPath: `${selectedModel.name}.zip`,
            filters: [{ name: 'Live2D Package', extensions: ['zip'] }],
          });
          if (!filePath) return;
          await exportLive2dModel(modelPath, filePath);
        } catch (err) {
          console.error('[App] Live2D export failed:', err);
        }
      })();
    }
    if (detail.action === 'rename_live2d_model' && detail.data?.path && detail.data?.newName) {
      const modelPath = detail.data.path;
      const newName = detail.data.newName;
      renameLive2dModel(modelPath, newName)
        .then(async nextPath => {
          // A renamed model only belongs to the active character when its
          // persisted selection still points at the old path. Keep unrelated
          // character selections untouched.
          if (readStringSetting(APP_SETTING_KEYS.customModelPath, "") === modelPath) {
            await updateActiveCharacterRuntime({ live2dModel: nextPath });
          }
          return listLive2dModels();
        })
        .then(models => setAvailableModels(models))
        .catch(err => console.error('[App] Live2D rename failed:', err));
    }

    // ── Language Actions ───────────────────────────
    if (detail.action === 'set_user_language' && detail.data?.language) {
      setUserLanguageState(detail.data.language);
      writeStringSetting(APP_SETTING_KEYS.userLanguage, detail.data.language);
      setUserLanguage(detail.data.language).catch(console.error);
    }

    // ── User Profile Actions ───────────────────────
    if (detail.action === 'set_user_name' && detail.data?.name) {
      const { name } = detail.data;
      setUserName(name)
        .then(() => writeStringSetting(APP_SETTING_KEYS.userName, name))
        .catch(error => reportActionFailure("[App] User name update failed:", error));
    }
    if (detail.action === 'set_user_persona' && detail.data?.persona) {
      const { persona } = detail.data;
      setUserPersona(persona)
        .then(() => writeStringSetting(APP_SETTING_KEYS.userPersona, persona))
        .catch(error => reportActionFailure("[App] User persona update failed:", error));
    }

    // ── Character Actions ─────────────────────────
    if (detail.action === 'list_characters') {
      listCharacters().then((all) => {
        setCharacters(all);
      }).catch(console.error);
    }
    if (detail.action === 'select_character' && detail.data?.id != null) {
      const characterId = String(detail.data.id);
      void (async () => {
        const all = await listCharacters();
        if (!all.some((character) => character.id === characterId)) return;
        await characterActivation.activateCharacter(characterId);
        setCharacters(all);
      })().catch(console.error);
    }
    if (detail.action === 'create_character') {
      void (async () => {
        const id = crypto.randomUUID();
        const now = Date.now();
        await createCharacter({ id, name: 'New Character', persona: '', user_nickname: 'User', source_format: 'manual', created_at: now, updated_at: now });
        const all = await listCharacters();
        setCharacters(all);
        if (all.some((character) => character.id === id)) {
          await characterActivation.activateCharacter(id);
        }
      })().catch(console.error);
    }
    if (detail.action === 'import_character') {
      void importCharacterFromFile().catch((error) => {
        setCharacterImportError(moderationMessage(error, t) ?? getKokoroErrorMessage(error));
        console.error("[App] import character failed:", error);
      });
    }
  };

  useEffect(() => {
    document.addEventListener('kokoro:mod-action', handleModAction);
    return () => document.removeEventListener('kokoro:mod-action', handleModAction);
  });

  const characterCatalogActions: CharacterCatalogActionDependencies = {
    activateCharacter: async (catalogId) => {
      let targetId = catalogId;
      let template = characterTemplates.find((candidate) => candidate.id === catalogId) ?? null;
      if (catalogId.startsWith("template:")) {
        const templateId = catalogId.slice("template:".length);
        template = characterTemplates.find((candidate) => candidate.id === templateId) ?? null;
        if (template === null) {
          throw new Error(`character template '${templateId}' is unavailable`);
        }
        const existing = characters.find((candidate) => candidate.template_id === templateId);
        if (existing) {
          targetId = existing.id;
        } else {
          targetId = characters.some((candidate) => candidate.id === templateId)
            ? `${templateId}-${crypto.randomUUID()}`
            : templateId;
          const now = Date.now();
          await instantiateCharacterTemplate({
            language: i18n.resolvedLanguage ?? i18n.language,
            template_id: template.id,
            template_version: template.version,
            instance_id: targetId,
            user_nickname: readStringSetting(APP_SETTING_KEYS.userName, "") || "User",
            created_at: now,
            updated_at: now,
          });
        }
      } else if (template === null) {
        const instance = characters.find((candidate) => candidate.id === targetId);
        template = instance?.template_id
          ? characterTemplates.find((candidate) => candidate.id === instance.template_id) ?? null
          : null;
      }

      const activation = await characterActivation.activateCharacter(targetId);
      setCharacters(await listCharacters());

      const raw = activation.recommendations;
      const recommendations: CharacterCapabilityRecommendations = {
        vision: raw.vision === true,
        memory: raw.memory === true,
        mcpServers: raw.mcp_servers,
        botPlatforms: raw.bot_platforms,
      };
      return recommendations.vision
        || recommendations.memory
        || recommendations.mcpServers.length > 0
        || recommendations.botPlatforms.length > 0
        ? recommendations
        : null;
    },
    importCharacter: async () => {
      await importCharacterFromFile();
    },
    editCharacter: async (characterId) => {
      selectCharacterForEditing(characters, characterId);
      setCharacterToEditId(characterId);
      setActiveSettingsTab("persona");
      setSettingsOpen(true);
    },
    duplicateCharacter: async (characterId) => {
      const source = characters.find((candidate) => candidate.id === characterId);
      if (!source) throw new Error(`character '${characterId}' is unavailable`);
      const now = Date.now();
      await duplicateCharacter({
        source_id: characterId,
        new_id: crypto.randomUUID(),
        new_name: `${source.name} ${t("characterCatalog.copySuffix")}`,
        created_at: now,
        updated_at: now,
      });
      setCharacters(await listCharacters());
    },
    restoreCharacterDefaults: async (characterId) => {
      await restoreCharacterDefaults({ id: characterId, updated_at: Date.now() });
      setCharacters(await listCharacters());
      if (characterId === activeCharacterId) {
        await characterActivation.activateCharacter(characterId);
      }
    },
    resolveTemplateConflict: async (characterId) => {
      const character = characters.find((candidate) => candidate.id === characterId);
      if (!character?.template_id) throw new Error("character has no template origin");
      const availableTemplates = characterTemplates
        .filter((candidate) => candidate.id === character.template_id)
        .sort((left, right) => compareCharacterTemplateVersions(left.version, right.version));
      const available = availableTemplates[availableTemplates.length - 1];
      if (!available) throw new Error(`template '${character.template_id}' is unavailable`);
      const preview = await reconcileCharacterTemplate({
        instance_id: characterId,
        template_version: available.version,
      });
      await applyCharacterTemplateReconciliation({
        instance_id: characterId,
        expected_current_template_version: preview.current_template_version,
        expected_new_template_version: preview.available_template_version,
        selected: preview.merged,
        updated_at: Date.now(),
      });
      setCharacters(await listCharacters());
      if (characterId === activeCharacterId) {
        await characterActivation.activateCharacter(characterId);
      }
    },
  };

  const enableRecommendedCapabilities = async (
    recommendations: Readonly<CharacterCapabilityRecommendations>,
  ): Promise<void> => {
    await applyCharacterCapabilityRecommendations({
      recommendations,
      dependencies: {
        enableVisionBackend: async () => {
          const currentVision = visionConfig ?? await getVisionConfig();
          const nextVision = { ...currentVision, vlm_enabled: true };
          await saveVisionConfig(nextVision);
          setVisionConfig(nextVision);
        },
        cacheVisionEnabled: (enabled) => writeBooleanSetting(APP_SETTING_KEYS.visionEnabled, enabled),
        dispatchVisionChanged: () => dispatchRuntimeSettingsChanged("vision"),
        setMemoryEnabled,
        listMcpServerNames: () => mcpServers.map((server) => server.name),
        toggleMcpServer,
        refreshMcpServers: async () => setMcpServers(await listMcpServers()),
        enableBotPlatforms: async (platforms) => {
          const current = await getBotConfig();
          let next = current;
          for (const platform of platforms) {
            switch (platform) {
              case "telegram": next = { ...next, telegram: { ...next.telegram, enabled: true } }; break;
              case "qq": next = { ...next, qq: { ...next.qq, enabled: true } }; break;
              case "discord": next = { ...next, discord: { ...next.discord, enabled: true } }; break;
              case "line": next = { ...next, line: { ...next.line, enabled: true } }; break;
              case "webhook": next = { ...next, webhook: { ...next.webhook, enabled: true } }; break;
            }
          }
          const saved = await saveBotConfig(next);
          applyBotConfig(saved);
        },
      },
    });
  };

  const generatedBackground = bgSlideshow.config.mode === "generated" ? generatedImage : null;
  const activeBackgroundUrl = bgSlideshow.config.enabled
    ? generatedBackground ?? characterBackground ?? bgSlideshow.currentUrl
    : null;
  const packageBackground = generatedBackground === null && characterBackground !== null
    && readStringSetting(APP_SETTING_KEYS.characterBackgroundSource, "") === "package";
  const renderedBackgroundUrl = mapBackgroundAssetUrl(
    activeBackgroundUrl, convertFileSrc, packageBackground ? "package" : undefined,
  );

  if (!runtimeReady) {
    // A fallback character may need confirmation before startup completes.
    // Keep the splash mounted behind the top-layer dialog, not over it.
    return <ThemeProvider initialTheme={defaultTheme}>{ttsDialog}{botDialog}</ThemeProvider>;
  }

  return (
    <ThemeProvider initialTheme={defaultTheme}>
      {ttsDialog}
      {botDialog}
      {/* Background image rendered inside LayoutRenderer, behind Live2D */}
      <LayoutRenderer
        config={layout}
        modPermissions={modPermissions}
        transparent={!!renderedBackgroundUrl}
        backgroundLayer={
          <BackgroundLayer
            imageUrl={renderedBackgroundUrl}
            onLightSample={vrmModel ? setBackgroundLight : undefined}
            blur={bgSlideshow.config.blur}
            blurAmount={bgSlideshow.config.blurAmount}
          />
        }
        overlayLayer={
          <div className="absolute right-[92px] top-[52px]">
            <CharacterCatalog
              characters={characters}
              templates={characterTemplates}
              activeCharacterId={activeCharacterId}
              actions={characterCatalogActions}
              resolveAvatarUrl={(path) => mapCharacterAvatarUrl(path, convertFileSrc)}
              catalogError={characterCatalogError}
              actionError={characterImportError}
              isRetrying={isCharacterCatalogRetrying}
              onRetry={() => void retryCharacterCatalog()}
              onRecommendations={(characterName, recommendations) => {
                setRecommendedCapabilities({ characterName, recommendations });
              }}
            />
          </div>
        }
      />

      <CharacterRecommendationDialog
        open={recommendedCapabilities !== null}
        characterName={recommendedCapabilities?.characterName ?? ""}
        recommendations={recommendedCapabilities?.recommendations ?? null}
        onConfirm={enableRecommendedCapabilities}
        onDismiss={() => setRecommendedCapabilities(null)}
      />

      {contentNotice && (
        <div role="alert" className="pointer-events-none fixed top-14 left-1/2 z-[160] max-w-md -translate-x-1/2 rounded-lg bg-slate-900/95 px-4 py-3 text-sm text-white shadow-lg">
          {t(`chat.errors.${contentNotice}`)}
        </div>
      )}

      {/* Floating settings gear — top-right corner */}
      <WindowTitleBar />
      <FocusTimer />
      {runtimeReady && activeCharacterId && <AnniversarySync key={activeCharacterId} characterId={activeCharacterId} />}
      {runtimeReady && characters.filter(character => character.id === activeCharacterId).map(character =>
        <CompanionMods key={character.id} character={character} />)}

      <motion.button
        initial={false}
        whileHover="hover"
        whileTap={{ scale: 0.97 }}
        transition={{ type: "spring", stiffness: 360, damping: 26 }}
        onClick={() => setSettingsOpen(true)}
        data-onboarding-id="settings-button"
        className="fixed top-[52px] right-[35px] z-50 p-3 rounded-full bg-[var(--color-bg-surface)] backdrop-blur-[var(--glass-blur)] border border-[var(--color-border)] text-[var(--color-text-secondary)] shadow-lg transition-[color,border-color,box-shadow] duration-200 ease-out hover:border-[var(--color-border-accent)] hover:text-[var(--color-accent)] hover:shadow-[0_0_18px_rgba(0,240,255,0.18)]"
        aria-label="Open settings"
      >
        <motion.span
          variants={{ hover: { rotate: 18, scale: 1.04 } }}
          transition={{ type: "spring", stiffness: 420, damping: 24 }}
          className="flex items-center justify-center"
        >
          <Settings size={20} strokeWidth={1.5} />
        </motion.span>
      </motion.button>

      {/* SettingsPanel is retrieved from registry to allow mod overrides */}
      {(() => {
        const SettingsComponent = registry.get("SettingsPanel") || SettingsPanelLoader;
        const isMod = registry.isModComponent("SettingsPanel");
        const component = (
            <SettingsComponent
            {...(isMod ? modSpeech : { onInstallMemoryModel: memoryModelDialog.installOptional, tourFromWelcome })}
            isOpen={settingsOpen}
            onClose={closeSettings}
            activeTab={activeSettingsTab}
            onActiveTabChange={setActiveSettingsTab}
            backgroundControls={{
              config: bgSlideshow.config,
              setConfig: bgSlideshow.setConfig,
              images: bgSlideshow.images,
              importFiles: bgSlideshow.importFiles,
              removeImage: bgSlideshow.removeImage,
              clearImages: bgSlideshow.clearImages,
              imageCount: bgSlideshow.imageCount,
              imagesLoaded: bgSlideshow.imagesLoaded,
            }}
            displayMode={displayMode}
            onDisplayModeChange={handleDisplayModeChange}
            customModelPath={customModelPath}
            vrmModel={vrmModel}
            onCustomModelChange={handleCustomModelChange}
            gazeTracking={gazeTracking}
            onGazeTrackingChange={handleGazeTrackingChange}
            renderFps={renderFps}
            onRenderFpsChange={handleRenderFpsChange}
            // External state for Mod
            availableModels={availableModels}
            responseLanguage={responseLanguage}
            ttsConfig={ttsConfig}
            llmConfig={llmConfig}
            onLlmConfigSaved={setLlmConfig}
            sttConfig={sttConfig}
            visionConfig={visionConfig}
            onVisionConfigChange={setVisionConfig}
            imageGenConfig={imageGenConfig}
            telegramConfig={botConfig?.telegram}
            botConfig={botConfig}
            botStatus={botStatus}
            autoBackupConfig={backup.autoBackupConfig}
            backupStatus={backup.backupStatus}
            mcpServers={mcpServers}
            modList={modList}
            // Dynamic State
            fetchedLlmModels={fetchedLlmModels}
            scannedTtsModels={scannedTtsModels}
            voiceInterrupt={voiceInterrupt}
            onVoiceInterruptChange={(v: boolean) => setVoiceInterrupt(v)}
            // New: Full Parity Props
            memoryList={memoryList}
            memoryTotal={memoryTotal}
            sdModels={sdModels}
            capturedScreenUrl={capturedScreenUrl}
            userLanguage={userLanguage}
            activeCharacterId={readStringSetting(APP_SETTING_KEYS.activeCharacterId, "default") || "default"}
            characterToEditId={characterToEditId}
            onActivateCharacter={async (characterId: string) => {
              await characterActivation.activateCharacter(characterId);
            }}
            onCharacterRuntimeChange={updateActiveCharacterRuntime}
            onCharactersChanged={(nextCharacters) => setCharacters(Array.from(nextCharacters))}
            onCharacterCatalogChanged={reconcileCharacterCatalogAfterContentChange}
            characters={characters}
            resolveAvatarUrl={(path) => mapCharacterAvatarUrl(path, convertFileSrc)}
            // User Profile (from localStorage)
            userName={readStringSetting(APP_SETTING_KEYS.userName, "")}
            userPersona={readStringSetting(APP_SETTING_KEYS.userPersona, "")}
            proactiveEnabled={proactiveEnabled}
            initialTelegramStatus={telegramStatus}
          />
        );

        if (isMod) {
          if (!settingsOpen) return null;
          return (
            <div style={{
              position: "fixed",
              inset: 0,
              zIndex: 100,
              pointerEvents: "auto",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}>
              {component}
              <button type="button" className="absolute bottom-4 right-4 z-50 rounded-xl bg-[var(--color-bg-elevated)] px-4 py-2 text-sm text-[var(--color-text-primary)] shadow-lg"
                onClick={() => void unloadMod().catch(console.error)}>
                {t("contentLibrary.restore")}
              </button>
            </div>
          );
        }

        return component;
      })()}

      {onboarding.overlay.draft.dismissed && !onboarding.open && !settingsOpen && (
        <button
          type="button"
          onClick={onboarding.show}
          className="pointer-events-auto fixed bottom-5 right-5 z-[130] rounded-full border border-[var(--color-border-accent)] bg-[var(--color-bg-surface)]/95 px-4 py-2 text-xs font-semibold uppercase tracking-[0.14em] text-[var(--color-accent)] shadow-lg backdrop-blur-xl transition hover:bg-[var(--color-accent)]/10"
        >
          {t("onboarding.workflow.resume", { defaultValue: "Resume setup" })}
        </button>
      )}
      {onboarding.open && (
        <Suspense fallback={null}>
          <OnboardingOverlay
            {...onboarding.overlay}
            onSettingsTour={registry.isModComponent("SettingsPanel") ? undefined : () => {
              onboarding.overlay.onDismiss();
              setActiveSettingsTab("persona");
              setTourFromWelcome(true);
              setSettingsOpen(true);
            }}
            onInstallMemoryModel={memoryModelDialog.installOptional}
            characters={characters.map<OnboardingCharacter>((character) => {
              const path = characterAvatarPath(character);
              return {
                id: character.id,
                name: character.name,
                description: character.description?.trim() || character.persona,
                avatarPath: path ? mapCharacterAvatarUrl(path, convertFileSrc) : null,
              };
            })}
          />
        </Suspense>
      )}

      <MemoryModelDownloadDialog {...memoryModelDialog} />
      <QQAuthorizationDialog {...authorizationDialog} />

      {/* Camera watcher — lives at app root so it persists when settings panel closes */}
      <CameraWatcher
        enabled={visionConfig?.camera_enabled ?? false}
        deviceId={visionConfig?.camera_device_id ?? undefined}
      />
    </ThemeProvider>
  );
}

export default App;
