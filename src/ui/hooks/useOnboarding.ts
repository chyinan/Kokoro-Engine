import { useEffect, useRef, useState } from "react";
import { providerIdentityIssue } from "@/features/onboarding/provider-identity";
import { connectionHint } from "@/features/onboarding/connection-feedback";
import { useTranslation } from "react-i18next";
import { APP_SETTING_KEYS, readStringSetting } from "@/lib/app-settings";
import { getLlmConfig, testLlmConnection, type LlmConfig, type LlmConnectionTestResult } from "@/lib/kokoro-bridge";
import { isLlmConfigDirty } from "../widgets/settings-dirty-check";
import { chatApplication } from "@/lib/chat/application";
import { OnboardingChat } from "@/features/onboarding/onboarding-chat";
import {
  createOnboardingDraft,
  deserializeOnboardingDraft,
  onboardingFlowReducer,
  serializeOnboardingDraft,
  shouldOpenOnboarding,
  type OnboardingDraft,
  type OnboardingFlowEvent,
} from "@/features/onboarding/onboarding-flow";
import {
  discoverProviderModels,
  saveProviderSetup,
  providerToSetup,
  type ProviderSetup,
} from "@/features/onboarding/provider-setup";
import type { OnboardingLanguageCode, OnboardingOverlayProps } from "../widgets/OnboardingOverlay";

const ONBOARDING_STATUS_KEY = "kokoro_onboarding_status";
const ONBOARDING_DRAFT_KEY = "kokoro_onboarding_draft";

interface OnboardingActions {
  llmConfig?: LlmConfig;
  setLlmConfig: (config: LlmConfig) => void;
  activateCharacter: (id: string) => Promise<unknown>;
  applyLanguage: (language: OnboardingLanguageCode) => void;
}

export function useOnboarding({ llmConfig, setLlmConfig, activateCharacter, applyLanguage }: OnboardingActions) {
  const { t } = useTranslation();
  const [onboardingDraft, setOnboardingDraft] = useState<OnboardingDraft>(() =>
    deserializeOnboardingDraft(localStorage.getItem(ONBOARDING_DRAFT_KEY)) ?? createOnboardingDraft()
  );
  const [onboardingOpen, setOnboardingOpen] = useState<boolean>(() => {
    const status = localStorage.getItem(ONBOARDING_STATUS_KEY);
    return shouldOpenOnboarding(status, onboardingDraft);
  });
  const [onboardingProviderSetup, setOnboardingProviderSetup] = useState<ProviderSetup>({
    providerType: "ollama",
    presetId: null,
    endpoint: "http://localhost:11434",
    apiKey: null,
    model: "",
  });
  const [onboardingConnectionResult, setOnboardingConnectionResult] = useState<LlmConnectionTestResult | null>(null);
  const [onboardingTestingConnection, setOnboardingTestingConnection] = useState(false);
  const [onboardingSavingProvider, setOnboardingSavingProvider] = useState(false);
  const [onboardingCharacterError, setOnboardingCharacterError] = useState<string | null>(null);
  const [onboardingSubmittingChat, setOnboardingSubmittingChat] = useState(false);
  const [chat] = useState(() => new OnboardingChat(chatApplication));
  const edited = useRef(false);
  const testRevision = useRef(0);
  const committedConfig = useRef<LlmConfig | null>(null);
  const verifiedConfig = useRef<LlmConfig | null>(null);

  function dispatchOnboardingEvent(event: OnboardingFlowEvent): void {
    setOnboardingDraft((previous) => {
      const next = onboardingFlowReducer(previous, event);
      localStorage.setItem(ONBOARDING_DRAFT_KEY, serializeOnboardingDraft(next));
      return next;
    });
  }

  function malformedProviderMessage(config: LlmConfig): string | undefined {
    const issue = providerIdentityIssue(config);
    return issue ? t(issue.key, { id: issue.id }) : undefined;
  }

  function syncPersistedProvider(config: LlmConfig) {
    committedConfig.current = config;
    const provider = providerIdentityIssue(config) ? undefined : config.providers.find(item => item.id === config.active_provider);
    if (provider) setOnboardingProviderSetup(providerToSetup(provider));
    if (isLlmConfigDirty(llmConfig, config)) setLlmConfig(config);
    return provider;
  }

  function needsConnectionTest(config: LlmConfig) {
    const provider = syncPersistedProvider(config);
    verifiedConfig.current = null;
    setOnboardingConnectionResult(null);
    dispatchOnboardingEvent(provider
      ? { type: "configure-provider", providerId: provider.id }
      : { type: "edit-provider" });
  }

  // Settings may save a new configuration while setup is paused. Do not
  // replace an unsaved editor, but invalidate a previously verified config.
  useEffect(() => {
    if (!llmConfig || !isLlmConfigDirty(committedConfig.current, llmConfig)) return;
    const previous = committedConfig.current;
    committedConfig.current = llmConfig;
    if (edited.current) return;
    const provider = providerIdentityIssue(llmConfig) ? undefined : (llmConfig.providers.find(item => item.id === llmConfig.active_provider) ?? llmConfig.providers[0]);
    if (provider) setOnboardingProviderSetup(providerToSetup(provider));
    const status = localStorage.getItem(ONBOARDING_STATUS_KEY);
    if (!previous || !onboardingDraft.providerId || onboardingDraft.step === "provider"
      || onboardingDraft.completed || status === "skipped" || status === "completed") return;
    testRevision.current++;
    chat.dismiss();
    setOnboardingTestingConnection(false);
    setOnboardingSubmittingChat(false);
    needsConnectionTest(llmConfig);
  }, [llmConfig]);

  const previewOnboardingLanguage = (language: OnboardingLanguageCode) => {
    dispatchOnboardingEvent({ type: "select-language", language });
    applyLanguage(language);
  };

  const handleOnboardingCharacterSelect = async (characterId: string): Promise<void> => {
    setOnboardingCharacterError(null);
    try {
      await activateCharacter(characterId);
      dispatchOnboardingEvent({ type: "select-character", characterId });
    } catch {
      const message = t("onboarding.workflow.errors.character_activate", {
        defaultValue: "We couldn't activate this character. Check the character package and retry.",
      });
      setOnboardingCharacterError(message);
      throw new Error(message);
    }
  };

  const handleOnboardingProviderSave = async (): Promise<void> => {
    // A pending save outlives the setup overlay if the user closes it.
    setOnboardingSavingProvider(true);
    try {
      const persisted = await getLlmConfig();
      const malformed = malformedProviderMessage(persisted);
      if (malformed) {
        syncPersistedProvider(persisted);
        throw new Error(malformed);
      }
      const saved = await saveProviderSetup(persisted, onboardingProviderSetup);
      edited.current = false;
      needsConnectionTest(saved);
    } finally {
      setOnboardingSavingProvider(false);
    }
  };

  const handleOnboardingConnectionTest = async (): Promise<void> => {
    const revision = ++testRevision.current;
    dispatchOnboardingEvent({ type: "connection-test-started" });
    setOnboardingTestingConnection(true);
    setOnboardingConnectionResult(null);
    verifiedConfig.current = null;
    try {
      // The first reply runs on the persisted backend configuration. Test
      // that snapshot verbatim, never a transformation of unsaved form values.
      const persisted = await getLlmConfig();
      if (revision !== testRevision.current) return;
      const provider = syncPersistedProvider(persisted);
      const malformed = malformedProviderMessage(persisted);
      if (malformed) {
        dispatchOnboardingEvent({ type: "connection-test-failed", error: malformed });
        return;
      }
      if (!provider) throw new Error("No active LLM provider");
      if (provider.id !== onboardingDraft.providerId) {
        dispatchOnboardingEvent({ type: "configure-provider", providerId: provider.id });
        dispatchOnboardingEvent({ type: "connection-test-started" });
      }
      const result = await testLlmConnection(persisted);
      if (revision !== testRevision.current) return;
      verifiedConfig.current = persisted;
      setOnboardingConnectionResult(result);
      dispatchOnboardingEvent({ type: "connection-test-succeeded" });
    } catch (error) {
      if (revision !== testRevision.current) return;
      const hint = connectionHint(error);
      dispatchOnboardingEvent({
        type: "connection-test-failed",
        error: hint ? t(`connectionHelp.${hint}`) : t("onboarding.workflow.errors.connection_failed", {
          defaultValue: "We couldn't reach this provider. Check the endpoint, model, and key, then retry.",
        }),
      });
    } finally {
      if (revision === testRevision.current) setOnboardingTestingConnection(false);
    }
  };

  const handleOnboardingChatSubmit = async (message: string): Promise<string> => {
    const revision = testRevision.current;
    setOnboardingSubmittingChat(true);
    try {
      // Also covers restored drafts and backend changes without a Settings
      // event. Recheck before spending tokens on a different configuration.
      const persisted = await getLlmConfig();
      if (revision !== testRevision.current) return "";
      if (providerIdentityIssue(persisted) || isLlmConfigDirty(verifiedConfig.current, persisted)) {
        needsConnectionTest(persisted);
        return "";
      }
      dispatchOnboardingEvent({ type: "chat-started" });
      const reply = await chat.start(message, readStringSetting(APP_SETTING_KEYS.activeCharacterId, "") || undefined);
      return revision === testRevision.current ? reply : "";
    } catch (error) {
      if (revision !== testRevision.current) return "";
      throw error;
    } finally {
      if (revision === testRevision.current) setOnboardingSubmittingChat(false);
    }
  };

  const handleOnboardingFirstReplySucceeded = (reply: string): void => {
    dispatchOnboardingEvent({ type: "first-reply-succeeded", reply });
    localStorage.setItem(ONBOARDING_STATUS_KEY, "completed");
    setOnboardingOpen(false);
  };

  const show = () => setOnboardingOpen(true);
  const overlay = {
    draft: onboardingDraft,
    providerSetup: onboardingProviderSetup,
    providerIdentityError: llmConfig ? malformedProviderMessage(llmConfig) : undefined,
    connectionResult: onboardingConnectionResult,
    isTestingConnection: onboardingTestingConnection,
    isSavingProvider: onboardingSavingProvider,
    characterError: onboardingCharacterError,
    isSubmittingChat: onboardingSubmittingChat,
    onEvent: dispatchOnboardingEvent,
    onLanguageSelect: previewOnboardingLanguage,
    onCharacterSelect: handleOnboardingCharacterSelect,
    onProviderChange(setup: ProviderSetup) {
      edited.current = true;
      testRevision.current++;
      verifiedConfig.current = null;
      setOnboardingTestingConnection(false);
      setOnboardingConnectionResult(null);
      setOnboardingProviderSetup(setup);
    },
    onDiscoverModels: async () => {
      const persisted = await getLlmConfig();
      const malformed = malformedProviderMessage(persisted);
      if (malformed) {
        syncPersistedProvider(persisted);
        throw new Error(malformed);
      }
      return discoverProviderModels(onboardingProviderSetup);
    },
    onProviderSave: handleOnboardingProviderSave,
    onTestConnection: handleOnboardingConnectionTest,
    onChatSubmit: handleOnboardingChatSubmit,
    onFirstReplySucceeded: handleOnboardingFirstReplySucceeded,
    onSkipChat() {
      testRevision.current++;
      chat.dismiss();
      setOnboardingSubmittingChat(false);
      localStorage.removeItem(ONBOARDING_DRAFT_KEY);
      localStorage.setItem(ONBOARDING_STATUS_KEY, "skipped");
      setOnboardingOpen(false);
    },
    onDismiss() {
      testRevision.current++;
      setOnboardingTestingConnection(false);
      chat.dismiss();
      setOnboardingSubmittingChat(false);
      dispatchOnboardingEvent({ type: "dismiss" });
      setOnboardingOpen(false);
    },
    onResume: show,
  } satisfies Omit<OnboardingOverlayProps, "characters">;

  return { open: onboardingOpen, show, overlay };
}
