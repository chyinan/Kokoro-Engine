// pattern: Imperative Shell

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { moderationCode, moderationMessage } from "@/lib/moderation";
import { connectionHint } from "@/features/onboarding/connection-feedback";
import { Check, ChevronRight, Languages, Loader2, RotateCcw, Sparkles, X } from "lucide-react";

import {
  type OnboardingDraft,
  type OnboardingFlowEvent,
  type OnboardingStep,
} from "../../features/onboarding/onboarding-flow";
import type { ProviderSetup } from "../../features/onboarding/provider-setup";
import type { LlmConnectionTestResult } from "../../lib/kokoro-bridge";
import { Select } from "@/components/ui/select";
import { normalizeProviderSetup } from "@/features/onboarding/provider-setup-core";
import { ProviderSetupStep } from "./onboarding/ProviderSetupStep";

export type OnboardingLanguageCode = "en" | "zh" | "zh-TW" | "ja" | "ko" | "ru";

export type OnboardingCharacter = Readonly<{
  id: string;
  name: string;
  description: string;
  avatarPath: string | null;
}>;

export type OnboardingOverlayProps = Readonly<{
  draft: OnboardingDraft;
  characters: ReadonlyArray<OnboardingCharacter>;
  providerSetup: ProviderSetup;
  connectionResult: LlmConnectionTestResult | null;
  isTestingConnection: boolean;
  isSavingProvider?: boolean;
  isSubmittingChat: boolean;
  onDiscoverModels?: () => Promise<readonly string[]>;
  characterError?: string | null;
  providerIdentityError?: string;
  onEvent: (event: OnboardingFlowEvent) => void;
  onLanguageSelect: (language: OnboardingLanguageCode) => void;
  onCharacterSelect: (characterId: string) => void;
  onProviderChange: (setup: ProviderSetup) => void;
  onProviderSave?: () => Promise<void> | void;
  onTestConnection: () => Promise<void> | void;
  onInstallMemoryModel?: () => void;
  onChatSubmit: (message: string) => Promise<string>;
  onFirstReplySucceeded: (reply: string) => void;
  onSkipChat?: () => void;
  onSettingsTour?: () => void;
  onDismiss: () => void;
  onResume: () => void;
}>;

const LANGUAGE_OPTIONS: ReadonlyArray<{ code: OnboardingLanguageCode; label: string }> = [
  { code: "en", label: "English" },
  { code: "zh", label: "简体中文" },
  { code: "zh-TW", label: "繁體中文" },
  { code: "ja", label: "日本語" },
  { code: "ko", label: "한국어" },
  { code: "ru", label: "Русский" },
];

const STEP_ORDER: ReadonlyArray<OnboardingStep> = [
  "language",
  "character",
  "provider",
  "connection-test",
  "chat",
];

function initials(name: string): string {
  return Array.from(name.trim()).slice(0, 2).join("").toUpperCase() || "?";
}

function stepLabel(step: OnboardingStep, t: (key: string, options?: { defaultValue?: string }) => string): string {
  return t(`onboarding.workflow.steps.${step}`, { defaultValue: step === "connection-test" ? "Test connection" : step });
}

function Welcome({ onLanguageSelect, onProviderChange, providerSetup, onDismiss, onSettingsTour }: OnboardingOverlayProps) {
  const { t, i18n } = useTranslation();
  const [step, setStep] = useState<"welcome" | "hello" | "ask" | "done">("welcome");
  const language = LANGUAGE_OPTIONS.find(option => option.code === i18n?.resolvedLanguage)?.code ??
    LANGUAGE_OPTIONS.find(option => option.code === i18n?.language?.split("-")[0])?.code ?? "en";
  const label = (name: string) => t("onboarding.intro." + name);
  const primary = "w-full rounded-xl bg-[var(--color-accent)] px-4 py-3 font-semibold text-black transition hover:brightness-110";
  const secondary = "w-full rounded-xl border border-[var(--color-border)] px-4 py-3 transition hover:border-[var(--color-accent)]";
  const bubble = "ml-auto w-fit rounded-2xl rounded-br-sm bg-[var(--color-accent-subtle)] px-4 py-2 text-[var(--color-accent)]";

  useEffect(() => {
    window.dispatchEvent(new Event("kokoro:welcome-wave"));
  }, []);

  function connect(local: boolean) {
    const isLocal = ["ollama", "llama_cpp"].includes(providerSetup.providerType);
    const setup = local === isLocal ? providerSetup : normalizeProviderSetup({
      providerType: local ? "ollama" : "openai", presetId: local ? null : "openai",
      endpoint: "", model: "", apiKey: null,
    });
    const fresh = local !== isLocal || (!setup.apiKey && ["openai", "openai_responses"].includes(setup.providerType) &&
      setup.endpoint === "https://api.openai.com/v1" && /^gpt-4(o(-mini)?)?$/.test(setup.model));
    onProviderChange(fresh ? { ...setup, model: "", presetId: setup.providerType === "openai" ? "openai" : null } : setup);
    onLanguageSelect(language);
  }

  return (
    <div data-welcome className="pointer-events-none fixed inset-0 z-[140] flex items-end p-4 md:items-center md:pl-[4vw]">
      <section className="pointer-events-auto max-h-[88dvh] w-full overflow-y-auto rounded-3xl border border-[var(--color-border)] bg-[var(--color-bg-elevated)] p-6 text-sm text-[var(--color-text-primary)] shadow-2xl md:w-[31vw] md:max-w-sm">
        <div className="flex items-center justify-between gap-2 text-xs text-[var(--color-text-secondary)]">
          <span className="flex items-center gap-2"><Sparkles size={15} />Kokoro</span>
          <label className="flex min-w-0 items-center gap-1"><Languages size={14} />
            <Select ariaLabel={label("language")} value={language} className="min-w-32"
              onChange={value => void i18n.changeLanguage(value)}
              options={LANGUAGE_OPTIONS.map(({ code, label }) => ({ value: code, label }))} />
          </label>
        </div>
        <div className="my-6 space-y-3 leading-relaxed" aria-live="polite">
          {step === "welcome" ? <h2 className="text-xl font-semibold">{label("welcome")}</h2> : <>
            <p className="text-xs text-[var(--color-text-muted)]">{label("scripted")}</p>
            {step === "hello" ? <p>{label("prompt")}</p> : <>
              <p className={bubble}>{label("hello")}</p>
              <p>{label("reply")}</p>
            </>}
            {step === "done" && <><p className={bubble}>{label("ask")}</p><p>{label("answer")}</p></>}
          </>}
        </div>
        <div className="space-y-2">
          {step === "welcome" && <button className={primary} data-intro="demo" onClick={() => setStep("hello")}>{label("demo")}</button>}
          {step === "hello" && <button className={primary} data-intro="hello" onClick={() => {
            setStep("ask");
            window.dispatchEvent(new Event("kokoro:welcome-wave"));
          }}>{label("hello")}</button>}
          {step === "ask" && <button className={primary} data-intro="ask" onClick={() => setStep("done")}>{label("ask")}</button>}
          {(step === "welcome" || step === "done") && <>
            <button className={secondary} data-intro="local" onClick={() => connect(true)}>{label("local")}</button>
            <button className={secondary} data-intro="cloud" onClick={() => connect(false)}>{label("cloud")}</button>
          </>}
          <div className="flex flex-wrap items-center justify-center gap-x-5 text-xs">
            {onSettingsTour && (step === "welcome" || step === "done") && (
              <button type="button" className="py-2 text-[var(--color-accent)] hover:underline"
                data-intro="tour" onClick={onSettingsTour}>{t("settingsTour.start")}</button>
            )}
            <button className="py-2 text-[var(--color-text-secondary)]" data-onboarding-action="dismiss" onClick={onDismiss}>{label("later")}</button>
          </div>
        </div>
      </section>
    </div>
  );
}

/**
 * Outcome-led first-run workflow. The shell renders the current draft and
 * delegates persistence and side effects to App's onboarding service.
 */
export default function OnboardingOverlay(props: OnboardingOverlayProps) {
  const { t } = useTranslation();
  const [chatMessage, setChatMessage] = useState("");
  const [chatError, setChatError] = useState<string | null>(null);
  const [characterError, setCharacterError] = useState<string | null>(props.characterError ?? null);
  const [characterRetryId, setCharacterRetryId] = useState<string | null>(null);
  const [isSelectingCharacter, setIsSelectingCharacter] = useState(false);

  const selectCharacter = async (characterId: string): Promise<void> => {
    setCharacterRetryId(characterId);
    setCharacterError(null);
    setIsSelectingCharacter(true);
    try {
      await props.onCharacterSelect(characterId);
    } catch {
      setCharacterError(t("onboarding.workflow.errors.character_activate", {
        defaultValue: "We couldn't activate this character. Check the character package and retry.",
      }));
    } finally {
      setIsSelectingCharacter(false);
    }
  };

  useEffect(() => {
    if (props.characterError !== undefined) setCharacterError(props.characterError);
  }, [props.characterError]);

  if (props.draft.completed) return null;

  const isDismissed = props.draft.dismissed;
  const activeStep = props.draft.step;
  const activeStepIndex = STEP_ORDER.indexOf(activeStep);
  const chatFailure = chatError ?? props.draft.chat.error;
  const blockedMessage = moderationMessage(chatFailure, t);

  const submitChat = async (): Promise<void> => {
    const message = chatMessage.trim();
    if (!message || props.isSubmittingChat) return;
    setChatError(null);
    try {
      const reply = await props.onChatSubmit(message);
      if (reply.trim().length > 0) {
        props.onFirstReplySucceeded(reply);
      }
    } catch (error) {
      const hint = connectionHint(error);
      const errorMessage = moderationCode(error) ?? (hint ? t(`connectionHelp.${hint}`) : t("onboarding.workflow.errors.chat_failed", {
        defaultValue: "We couldn't send that message. Check the provider connection and retry.",
      }));
      setChatError(errorMessage);
      props.onEvent({ type: "chat-failed", error: errorMessage });
    }
  };

  if (activeStep === "language" && !isDismissed) return <Welcome {...props} />;

  return (
    <div className="pointer-events-none fixed inset-0 z-[140] flex items-center justify-center p-4">
      <div className="pointer-events-auto w-full max-w-[520px] max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-3xl border border-[var(--color-border-accent)]/60 bg-[color-mix(in_srgb,var(--color-bg-elevated)_40%,var(--color-bg-primary))] shadow-[0_8px_18px_rgba(0,0,0,0.26)]">
        <header className="flex items-start justify-between gap-4 border-b border-[var(--color-border)] px-6 py-5">
          <div>
            <div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.24em] text-[var(--color-accent)]">
              <Sparkles size={14} aria-hidden="true" />
              {t("onboarding.workflow.eyebrow", { defaultValue: "Your first reply" })}
              <span className="text-[var(--color-text-muted)]">{Math.max(activeStepIndex + 1, 1)}/5</span>
            </div>
            <h2 className="mt-2 font-heading text-xl font-bold tracking-wide text-[var(--color-text-primary)]">
              {isDismissed
                ? t("onboarding.workflow.resume_title", { defaultValue: "Pick up where you left off" })
                : t(`onboarding.workflow.titles.${activeStep}`, { defaultValue: "Meet your companion" })}
            </h2>
            <p className="mt-1 text-sm leading-5 text-[var(--color-text-secondary)]">
              {isDismissed
                ? t("onboarding.workflow.resume_description", { defaultValue: "Your choices are saved. Resume whenever you are ready." })
                : activeStep === "chat" ? t("onboarding.intro.optional") : t(`onboarding.workflow.descriptions.${activeStep}`, { defaultValue: "A few focused steps are all it takes to start chatting." })}
            </p>
          </div>
          <button
            type="button"
            data-onboarding-action="dismiss"
            onClick={props.onDismiss}
            className="rounded-xl p-2 text-[var(--color-text-muted)] transition hover:bg-white/5 hover:text-[var(--color-text-primary)]"
            aria-label={t("onboarding.workflow.dismiss", { defaultValue: "Save and close" })}
          >
            <X size={17} aria-hidden="true" />
          </button>
        </header>

        <div className="flex gap-1 border-b border-[var(--color-border)] px-6 py-3" aria-label={t("onboarding.workflow.progress", { defaultValue: "Onboarding progress" })}>
          {STEP_ORDER.map((step, index) => (
            <div key={step} className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className={`grid h-6 w-6 shrink-0 place-items-center rounded-full border text-[10px] font-semibold ${index < activeStepIndex || props.draft.completed ? "border-emerald-300/50 bg-emerald-400/15 text-emerald-200" : index === activeStepIndex ? "border-[var(--color-accent)] bg-[var(--color-accent)]/15 text-[var(--color-accent)]" : "border-[var(--color-border)] text-[var(--color-text-muted)]"}`}>
                {index < activeStepIndex || props.draft.completed ? <Check size={12} aria-hidden="true" /> : index + 1}
              </span>
              <span className="hidden truncate text-[10px] uppercase tracking-[0.12em] text-[var(--color-text-muted)] sm:block">{stepLabel(step, t)}</span>
              {index < STEP_ORDER.length - 1 && <ChevronRight size={12} className="ml-auto text-[var(--color-border)]" aria-hidden="true" />}
            </div>
          ))}
        </div>

        {isDismissed ? (
          <div className="space-y-4 px-6 py-7">
            <div className="rounded-2xl border border-[var(--color-border)] bg-black/15 px-4 py-4 text-sm text-[var(--color-text-secondary)]">
              <p>{t("onboarding.workflow.saved_hint", { defaultValue: "Your language, character, and provider selections are safe." })}</p>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={props.onDismiss} className="rounded-xl border border-[var(--color-border)] px-4 py-2 text-xs font-semibold uppercase tracking-[0.14em] text-[var(--color-text-secondary)] transition hover:border-[var(--color-border-accent)]">
                {t("onboarding.workflow.dismiss", { defaultValue: "Save and close" })}
              </button>
              <button type="button" data-onboarding-action="resume" disabled={props.isSavingProvider} onClick={() => { props.onEvent({ type: "resume" }); props.onResume(); }} className="inline-flex items-center gap-2 rounded-xl bg-[var(--color-accent)] px-4 py-2 text-xs font-semibold uppercase tracking-[0.14em] text-black transition hover:bg-white">
                <RotateCcw size={13} aria-hidden="true" />
                {t("onboarding.workflow.resume", { defaultValue: "Resume" })}
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-5 px-6 py-6">
            {activeStep === "character" && (
              <div className="grid gap-2 sm:grid-cols-2">
                {props.characters.map((character) => (
                  <button
                    key={character.id}
                    type="button"
                    data-onboarding-character-id={character.id}
                    onClick={() => void selectCharacter(character.id)}
                    disabled={isSelectingCharacter}
                    className={`flex items-center gap-3 rounded-2xl border p-3 text-left transition ${props.draft.characterId === character.id ? "border-[var(--color-accent)] bg-[var(--color-accent)]/12" : "border-[var(--color-border)] bg-black/15 hover:border-[var(--color-border-accent)]"}`}
                  >
                    <span className="grid h-11 w-11 shrink-0 place-items-center overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-accent)]/10 text-xs font-bold text-[var(--color-accent)]">
                      {character.avatarPath ? <img src={character.avatarPath} alt="" className="h-full w-full object-cover" /> : initials(character.name)}
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-semibold text-[var(--color-text-primary)]">{character.name}</span>
                      <span className="mt-1 line-clamp-2 block text-xs leading-4 text-[var(--color-text-muted)]">{character.description}</span>
                    </span>
                  </button>
                ))}
                {characterError && (
                  <div className="col-span-full space-y-2">
                    <p role="alert" className="rounded-xl border border-red-300/30 bg-red-400/10 px-3 py-2 text-xs leading-5 text-red-200">{characterError}</p>
                    {characterRetryId && (
                      <button type="button" data-onboarding-action="retry-character" onClick={() => void selectCharacter(characterRetryId)} disabled={isSelectingCharacter} className="inline-flex items-center gap-2 rounded-xl border border-[var(--color-border)] px-4 py-2 text-xs font-semibold uppercase tracking-[0.13em] text-[var(--color-text-secondary)] transition hover:border-[var(--color-border-accent)] disabled:opacity-50">
                        <RotateCcw size={13} aria-hidden="true" />
                        {t("onboarding.workflow.retry", { defaultValue: "Retry" })}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {props.providerIdentityError && ["provider", "connection-test", "chat"].includes(activeStep) && (
              <p role="alert" className="rounded-xl border border-red-300/30 bg-red-400/10 px-3 py-2 text-xs leading-5 text-red-200">{props.providerIdentityError}</p>
            )}
            {activeStep === "provider" && (
              <ProviderSetupStep
                setup={props.providerSetup}
                isSaving={props.isSavingProvider}
                onChange={props.onProviderChange}
                onDiscoverModels={props.providerIdentityError ? undefined : props.onDiscoverModels}
                onSave={props.providerIdentityError ? undefined : props.onProviderSave}
              />
            )}

            {activeStep === "connection-test" && (
              <div className="space-y-4">
                <div className="rounded-2xl border border-[var(--color-border)] bg-black/15 px-4 py-4">
                  <p className="text-sm font-semibold text-[var(--color-text-primary)]">{t("onboarding.workflow.connection_title", { defaultValue: "Check the connection" })}</p>
                  <p className="mt-1 text-xs leading-5 text-[var(--color-text-muted)]">{t("onboarding.workflow.connection_description", { defaultValue: "We will make one safe request to confirm your provider can answer." })}</p>
                </div>
                <p className="break-all text-sm text-[var(--color-text-secondary)]">{props.providerSetup.providerType} · {props.providerSetup.model}</p>
                {props.draft.connectionTest.error && (
                  <p role="alert" className="rounded-xl border border-red-300/30 bg-red-400/10 px-3 py-2 text-xs leading-5 text-red-200">{props.draft.connectionTest.error}</p>
                )}
                {props.connectionResult && <p role="status" className="flex items-center gap-2 rounded-xl border border-emerald-300/25 bg-emerald-400/10 px-3 py-2 text-xs text-emerald-200"><Check size={13} aria-hidden="true" />{t("onboarding.workflow.connection_success", { defaultValue: "Connection looks good." })}</p>}
                <div className="flex flex-wrap justify-end gap-2">
                  {!props.isTestingConnection && <button type="button" data-onboarding-action="edit-provider" onClick={() => props.onEvent({ type: "edit-provider" })} className="inline-flex items-center gap-2 rounded-xl border border-[var(--color-border)] px-4 py-2 text-xs font-semibold uppercase tracking-[0.13em] text-[var(--color-text-secondary)] transition hover:border-[var(--color-border-accent)]">{t("onboarding.workflow.edit_provider", { defaultValue: "Edit provider" })}</button>}
                  <button type="button" data-onboarding-action={props.draft.connectionTest.status === "error" ? "retry" : "test-connection"} onClick={() => {
                    if (props.draft.connectionTest.status === "error") props.onEvent({ type: "retry" });
                    void props.onTestConnection();
                  }} disabled={props.isTestingConnection || !!props.providerIdentityError} className="inline-flex items-center gap-2 rounded-xl bg-[var(--color-accent)] px-4 py-2 text-xs font-semibold uppercase tracking-[0.13em] text-black transition hover:bg-white disabled:cursor-wait disabled:opacity-60">
                    {props.isTestingConnection ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                    {props.isTestingConnection ? t("onboarding.workflow.testing", { defaultValue: "Testing" }) : props.draft.connectionTest.status === "error" ? t("onboarding.workflow.retry") : t("onboarding.workflow.test_connection", { defaultValue: "Test connection" })}
                  </button>
                </div>
              </div>
            )}

            {activeStep === "chat" && (
              <div className="space-y-4">
                <div className="flex gap-2">
                  <input
                    data-onboarding-chat-input
                    value={chatMessage}
                    onChange={(event) => setChatMessage(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" || event.nativeEvent.isComposing || event.repeat) return;
                      void submitChat();
                    }}
                    placeholder={t("onboarding.workflow.chat_placeholder", { defaultValue: "Say hello…" })}
                    className="min-w-0 flex-1 rounded-xl border border-[var(--color-border)] bg-black/20 px-3 py-2.5 text-sm text-[var(--color-text-primary)] outline-none transition placeholder:text-[var(--color-text-muted)] focus:border-[var(--color-border-accent)]"
                  />
                  <button type="button" data-onboarding-action="send-chat" onClick={() => void submitChat()} disabled={props.isSubmittingChat || chatMessage.trim().length === 0} className="inline-flex items-center gap-2 rounded-xl bg-[var(--color-accent)] px-4 py-2 text-xs font-semibold uppercase tracking-[0.13em] text-black transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-50">
                    {props.isSubmittingChat ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                    {t("onboarding.workflow.send", { defaultValue: "Send" })}
                  </button>
                </div>
                {props.onInstallMemoryModel && <button type="button" data-onboarding-action="memory-model" onClick={props.onInstallMemoryModel}
                  className="text-xs text-[var(--color-text-muted)] hover:underline">{t("connectionHelp.memory")}</button>}
                {chatFailure && (
                  <div className="space-y-2">
                    <p role="alert" className="rounded-xl border border-red-300/30 bg-red-400/10 px-3 py-2 text-xs leading-5 text-red-200">{blockedMessage ?? chatFailure}</p>
                    {!blockedMessage && <button type="button" disabled={props.isSubmittingChat}
                      onClick={() => { setChatError(null); props.onEvent({ type: "edit-provider" }); }}
                      className="mr-3 text-xs underline">{t("onboarding.workflow.edit_provider")}</button>}
                    {!blockedMessage && <button type="button" data-onboarding-action="retry-chat" onClick={() => void submitChat()} disabled={props.isSubmittingChat || chatMessage.trim().length === 0} className="inline-flex items-center gap-2 rounded-xl border border-[var(--color-border)] px-4 py-2 text-xs font-semibold uppercase tracking-[0.13em] text-[var(--color-text-secondary)] transition hover:border-[var(--color-border-accent)] disabled:opacity-50">
                      <RotateCcw size={13} aria-hidden="true" />
                      {t("onboarding.workflow.retry", { defaultValue: "Retry" })}
                    </button>}
                  </div>
                )}
              </div>
            )}

            <div className="flex items-center justify-between gap-3 border-t border-[var(--color-border)] pt-4">
              {activeStep === "chat" ? (
                <button type="button" data-onboarding-action="skip-chat" onClick={props.onSkipChat ?? props.onDismiss}
                  className="w-full rounded-xl border border-[var(--color-border-accent)] px-4 py-3 text-sm text-[var(--color-accent)] hover:bg-[var(--color-accent-subtle)]">
                  {t("onboarding.intro.skip")}
                </button>
              ) : (
                <button type="button" data-onboarding-action="dismiss" onClick={props.onDismiss}
                  className="rounded-xl border border-[var(--color-border)] px-4 py-2 text-sm">{t("onboarding.intro.later")}</button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
