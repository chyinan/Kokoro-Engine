import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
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

  // Keep the voice input callback current for the Tauri listener.
  const startVoiceRef = useRef(startVoice);
  useEffect(() => { startVoiceRef.current = startVoice; }, [startVoice]);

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
      if (!isAllowed()) return;
      void startVoiceRef.current({
        autoStopOnSilence: true,
        voiceInterrupt: {
          isAllowed,
          onStarted: () => {
            recording.current = { ...session, input: current.current.input };
          },
        },
      });
    });
    return () => {
      mounted = false;
      subscriptions.dispose();
    };
  }, [submittingRef]);

  const startRecording = useCallback(() => {
    recording.current = { ...current.current };
    void startVoice({ autoStopOnSilence: true });
  }, [startVoice]);

  const wakeWordCapture = useWakeWord({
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

  // Undo only the provisional text this recording wrote, never the user's newer draft.
  useEffect(() => {
    if ((prevVoiceStateRef.current === VoiceState.Listening || prevVoiceStateRef.current === VoiceState.Processing) && voiceState === VoiceState.Idle) {
      const session = recording.current;
      recording.current = null;
      if (session?.preview !== undefined) {
        if (current.current.character_id === session.character_id) {
          setInput(previous => previous === session.preview ? session.input : previous);
        } else if (loadSavedCharacterDraft(session.character_id) === session.preview) {
          saveCharacterDraft(session.character_id, session.input);
        }
      }
    }
    prevVoiceStateRef.current = voiceState;
  }, [voiceState, setInput]);

  const handleMicToggle = useCallback(() => {
    if (voiceState === VoiceState.Idle) startRecording();
    else void stopVoice();
  }, [voiceState, startRecording, stopVoice]);

  return {
    sttEnabled, voiceState, micVolume, deviceLost, handleMicToggle,
    wakeWordError: wakeWordCapture?.error ?? null,
    retryWakeWord: wakeWordCapture?.retry,
  };
}
