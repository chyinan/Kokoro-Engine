import { useRef, useState } from "react";
import { connectionHint } from "@/features/onboarding/connection-feedback";
import { useTranslation } from "react-i18next";
import { APP_SETTING_KEYS, readStringSetting } from "@/lib/app-settings";
import { getLlmConfig, type LlmConfig, type LlmConnectionTestResult } from "@/lib/kokoro-bridge";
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
  testProviderSetup,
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

  function dispatchOnboardingEvent(event: OnboardingFlowEvent): void {
    setOnboardingDraft((previous) => {
      const next = onboardingFlowReducer(previous, event);
      localStorage.setItem(ONBOARDING_DRAFT_KEY, serializeOnboardingDraft(next));
      return next;
    });
  }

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
      const saved = await saveProviderSetup(llmConfig ?? await getLlmConfig(), onboardingProviderSetup);
      setLlmConfig(saved);
      dispatchOnboardingEvent({ type: "configure-provider", providerId: saved.active_provider });
    } finally {
      setOnboardingSavingProvider(false);
    }
  };

  const handleOnboardingConnectionTest = async (): Promise<void> => {
    const revision = ++testRevision.current;
    dispatchOnboardingEvent({ type: "connection-test-started" });
    setOnboardingTestingConnection(true);
    setOnboardingConnectionResult(null);
    try {
      const result = await testProviderSetup(llmConfig ?? await getLlmConfig(), onboardingProviderSetup);
      if (revision !== testRevision.current) return;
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
    dispatchOnboardingEvent({ type: "chat-started" });
    setOnboardingSubmittingChat(true);
    try { return await chat.start(message, readStringSetting(APP_SETTING_KEYS.activeCharacterId, "") || undefined); }
    finally { setOnboardingSubmittingChat(false); }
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
      setOnboardingTestingConnection(false);
      setOnboardingConnectionResult(null);
      setOnboardingProviderSetup(setup);
    },
    onDiscoverModels: () => discoverProviderModels(onboardingProviderSetup),
    onProviderSave: handleOnboardingProviderSave,
    onTestConnection: handleOnboardingConnectionTest,
    onChatSubmit: handleOnboardingChatSubmit,
    onFirstReplySucceeded: handleOnboardingFirstReplySucceeded,
    onSkipChat() {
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

  return { open: onboardingOpen, show, overlay, setProviderSetup(setup: ProviderSetup) {
    if (!edited.current) setOnboardingProviderSetup(setup);
  } };
}
