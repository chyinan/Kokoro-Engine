import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { APP_SETTING_KEYS, readBooleanSetting, readStringSetting } from "@/lib/app-settings";
import { chatApplication } from "@/lib/chat/application";
import { createEventSubscriptions } from "@/lib/event-subscriptions";
import { events } from "@/lib/generated/ipc";
import type { ChatViewSnapshot } from "@/lib/kokoro-bridge";
import { useVoiceInput, VoiceState, useWakeWord } from "../../hooks";
import { combineDraftWithTranscription, loadSavedCharacterDraft, saveCharacterDraft } from "./chat-draft-layout";
import type { UseCharacterChatDraftResult } from "./use-character-draft";

type ChatSession = Pick<ChatViewSnapshot, "character_id" | "conversation_id" | "generation">;
type RecordingDraft = ChatSession & { input: string; preview?: string };

function sameSession(current: ChatSession, captured: ChatSession) {
  return current.character_id === captured.character_id
    && current.conversation_id === captured.conversation_id
    && current.generation === captured.generation;
}

interface VoiceOptions {
  view: ChatViewSnapshot;
  draft: UseCharacterChatDraftResult;
  interactionDisabled: boolean;
  recoveringDraft: boolean;
  submittingRef: RefObject<boolean>;
  sendDraft: (text: string) => Promise<void>;
  reportError: (error: unknown) => void;
}

export function useChatVoice({
  view, draft: { input, setInput, pendingImages }, interactionDisabled, recoveringDraft, submittingRef, sendDraft, reportError,
}: VoiceOptions) {
  const { t } = useTranslation();
  const captureAllowed = useRef(false);
  captureAllowed.current = !interactionDisabled && !recoveringDraft;
  const { character_id, conversation_id, generation } = view;
  const current = useRef({ input, pendingImages, character_id, conversation_id, generation });
  current.current = { input, pendingImages, character_id, conversation_id, generation };
  // Keep the original draft and distinguish our last provisional write from manual edits.
  const recording = useRef<RecordingDraft | null>(null);
  const prevVoiceStateRef = useRef<VoiceState>(VoiceState.Idle);
  const [sttEnabled, setSttEnabled] = useState(() =>
    readBooleanSetting(APP_SETTING_KEYS.sttEnabled, false)
  );
  const [sttAutoSend, setSttAutoSend] = useState(() =>
    readBooleanSetting(APP_SETTING_KEYS.sttAutoSend, false)
  );
  const [continuousListening, setContinuousListening] = useState(
    () => readBooleanSetting(APP_SETTING_KEYS.sttContinuousListening, false)
  );
  const [wakeWordEnabled, setWakeWordEnabled] = useState(() =>
    readBooleanSetting(APP_SETTING_KEYS.wakeWordEnabled, false)
  );
  const [wakeWord, setWakeWord] = useState(() =>
    readStringSetting(APP_SETTING_KEYS.wakeWord, "")
  );

  useEffect(() => {
    const syncSttSettings = () => {
      setSttEnabled(readBooleanSetting(APP_SETTING_KEYS.sttEnabled, false));
      setSttAutoSend(readBooleanSetting(APP_SETTING_KEYS.sttAutoSend, false));
      setContinuousListening(readBooleanSetting(APP_SETTING_KEYS.sttContinuousListening, false));
      setWakeWordEnabled(readBooleanSetting(APP_SETTING_KEYS.wakeWordEnabled, false));
      setWakeWord(readStringSetting(APP_SETTING_KEYS.wakeWord, ""));
    };
    window.addEventListener("kokoro-stt-settings-changed", syncSttSettings);
    window.addEventListener("storage", syncSttSettings);
    window.addEventListener("focus", syncSttSettings);
    return () => {
      window.removeEventListener("kokoro-stt-settings-changed", syncSttSettings);
      window.removeEventListener("storage", syncSttSettings);
      window.removeEventListener("focus", syncSttSettings);
    };
  }, []);

  const handleTranscription = useCallback((text: string, continuous = false, incomplete = false) => {
    const transcript = text.trim();
    if (!transcript) return;
    const session = (continuous ? null : recording.current) ?? current.current;
    const character = session.character_id;
    if (!continuous) recording.current = null;
    const preview = "preview" in session ? session.preview : undefined;
    const previousProgramText = preview ?? session.input;
    const merge = (previous: string) => {
      if (continuous) {
        return previous.includes(transcript) ? previous : combineDraftWithTranscription(previous, transcript);
      }
      if (previous === previousProgramText || previous === session.input) {
        return combineDraftWithTranscription(session.input, transcript);
      }
      // A real user edit (including clearing the original draft) is newer
      // than this recording. Never resurrect the captured original text.
      return previous.includes(transcript) ? previous : combineDraftWithTranscription(previous, transcript);
    };

    if (character !== current.current.character_id) {
      saveCharacterDraft(character, merge(loadSavedCharacterDraft(character)));
      return;
    }
    let autoSendText: string | undefined;
    setInput(previous => {
      const message = merge(previous);
      const unreviewedChange = continuous
        ? previous.trim() !== "" || current.current.pendingImages.length > 0
        : previous !== previousProgramText && previous !== session.input;
      if (!unreviewedChange && !incomplete && sameSession(current.current, session) && sttAutoSend
        && readBooleanSetting(APP_SETTING_KEYS.sttAutoSend, false)
        && !interactionDisabled && !recoveringDraft && !submittingRef.current && !chatApplication.getSnapshot().busy) {
        autoSendText = message;
      } else {
        saveCharacterDraft(character, message);
      }
      return message;
    });
    if (autoSendText !== undefined) void sendDraft(autoSendText).catch(reportError);
  }, [sttAutoSend, interactionDisabled, recoveringDraft, submittingRef, setInput, sendDraft, reportError]);
  const onFinalTranscription = useCallback((text: string, incomplete?: true) => {
    handleTranscription(text, false, incomplete);
  }, [handleTranscription]);
  const { state: voiceState, volume: micVolume, partialText: sttPartialText, deviceLost, start: startVoice, stop: stopVoice } = useVoiceInput(onFinalTranscription, undefined, sttEnabled);

  const wakeCaptureRef = useRef<ReturnType<typeof useWakeWord> | null>(null);
  const foregroundCapture = useRef<"idle" | "active" | "unknown">("idle");
  const foregroundAttempt = useRef<object | null>(null);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Undo only the provisional text this recording wrote, never the user's newer draft.
  const restoreRecordingPreview = useCallback(() => {
    const session = recording.current;
    recording.current = null;
    if (session?.preview !== undefined) {
      if (current.current.character_id === session.character_id) {
        setInput(previous => previous === session.preview ? session.input : previous);
      } else if (loadSavedCharacterDraft(session.character_id) === session.preview) {
        saveCharacterDraft(session.character_id, session.input);
      }
    }
  }, [setInput]);

  // Manual input and classic barge-in both take over the same microphone.
  const beginCapture = useCallback(async (session: ChatSession, interruptAllowed?: () => boolean) => {
    const canStart = () => {
      const selected = chatApplication.getSnapshot();
      return mountedRef.current && captureAllowed.current && sameSession(current.current, session) && sameSession(selected, session)
        && !selected.busy && !submittingRef.current
        && readBooleanSetting(APP_SETTING_KEYS.sttEnabled, false)
        && (!interruptAllowed || interruptAllowed());
    };
    if (foregroundCapture.current === "unknown") {
      reportError(t("chat.input.mic.capture_stop_unconfirmed"));
      return;
    }
    if (foregroundCapture.current !== "idle" || !canStart()) return;
    foregroundCapture.current = "active";
    const attempt = {};
    foregroundAttempt.current = attempt;
    const wake = wakeCaptureRef.current;
    let started = false;
    let wakeStopped = false;
    let captured: RecordingDraft | null = null;
    const onStarted = () => {
      captured = { ...session, input: current.current.input };
      recording.current = captured;
    };
    const onStopped = (released: boolean) => {
      if (foregroundAttempt.current !== attempt || foregroundCapture.current !== "active") return;
      foregroundAttempt.current = null;
      foregroundCapture.current = released ? "idle" : "unknown";
      if (!mountedRef.current) return;
      restoreRecordingPreview();
      if (released) wakeCaptureRef.current?.resume();
      else reportError(t("chat.input.mic.capture_stop_unconfirmed"));
    };
    try {
      const stopped = wake?.suspend() ?? true;
      wakeStopped = stopped === true || await stopped;
      if (!wakeStopped) {
        reportError(t("chat.input.mic.wake_stop_unconfirmed"));
        return;
      }
      if (!canStart()) return;
      if (interruptAllowed) {
        started = await startVoice({
          autoStopOnSilence: true,
          onStopped,
          voiceInterrupt: { isAllowed: canStart, onStarted },
        });
      } else {
        onStarted();
        started = await startVoice({ autoStopOnSilence: true, canStart, onStopped });
      }
    } catch (error) {
      if (foregroundAttempt.current !== attempt) return;
      if (wakeStopped) {
        // A rejected manual cleanup is not a permit to restart wake capture
        // or issue another ownerless native stop from this attempt.
        foregroundCapture.current = "unknown";
        foregroundAttempt.current = null;
        console.warn("[STT] Unconfirmed microphone cleanup:", error);
        reportError(t("chat.input.mic.capture_stop_unconfirmed"));
      } else {
        reportError(error);
      }
    } finally {
      if (!started && foregroundAttempt.current === attempt && foregroundCapture.current !== "unknown") {
        foregroundAttempt.current = null;
        foregroundCapture.current = "idle";
        if (captured && recording.current === captured) recording.current = null;
        if (wakeStopped) wake?.resume();
      }
    }
  }, [startVoice, submittingRef, reportError, restoreRecordingPreview, t]);

  const beginCaptureRef = useRef(beginCapture);
  useEffect(() => { beginCaptureRef.current = beginCapture; }, [beginCapture]);

  useEffect(() => {
    const subscriptions = createEventSubscriptions();
    let mounted = true;
    subscriptions.listen(events.voiceInterruptStt.listen, () => {
      const { character_id, conversation_id, generation } = chatApplication.getSnapshot();
      const session = { character_id, conversation_id, generation };
      const isAllowed = () => {
        const selected = chatApplication.getSnapshot();
        return mounted && !selected.busy && !submittingRef.current && sameSession(selected, session)
          && readBooleanSetting(APP_SETTING_KEYS.sttEnabled, false)
          && readBooleanSetting(APP_SETTING_KEYS.sttAutoSend, false);
      };
      if (isAllowed()) void beginCaptureRef.current(session, isAllowed);
    });
    return () => {
      mounted = false;
      subscriptions.dispose();
    };
  }, [submittingRef]);

  const startRecording = useCallback(() => {
    void beginCapture(current.current);
  }, [beginCapture]);

  const wakeCapture = useWakeWord({
    sessionGeneration: generation,
    enabled: sttEnabled && !view.busy && !recoveringDraft && voiceState === VoiceState.Idle
      && (continuousListening || (wakeWordEnabled && !!wakeWord)),
    mode: continuousListening ? "speech" : "wake_word",
    wakeWord: continuousListening ? "" : wakeWord,
    onWakeWordDetected: useCallback((text?: string) => {
      if (continuousListening) {
        if (text?.trim()) handleTranscription(text, true);
      } else {
        startRecording();
      }
    }, [continuousListening, handleTranscription, startRecording]),
  });
  wakeCaptureRef.current = wakeCapture;

  useEffect(() => {
    if (voiceState !== VoiceState.Listening || !sttPartialText) return;
    const session = recording.current;
    if (session && sameSession(current.current, session) &&
      current.current.input === (session.preview ?? session.input)) {
      const preview = combineDraftWithTranscription(session.input, sttPartialText);
      session.preview = preview;
      setInput(preview);
    }
  }, [sttPartialText, voiceState, setInput]);

  useEffect(() => {
    if ((prevVoiceStateRef.current === VoiceState.Listening || prevVoiceStateRef.current === VoiceState.Processing) && voiceState === VoiceState.Idle) {
      restoreRecordingPreview();
    }
    prevVoiceStateRef.current = voiceState;
  }, [voiceState, restoreRecordingPreview]);

  const handleMicToggle = useCallback(() => {
    if (voiceState === VoiceState.Idle) startRecording();
    else void stopVoice();
  }, [voiceState, startRecording, stopVoice]);

  return {
    sttEnabled, voiceState, micVolume, deviceLost, handleMicToggle,
    wakeWordError: wakeCapture?.error ?? null,
    retryWakeWord: wakeCapture?.retry,
  };
}
