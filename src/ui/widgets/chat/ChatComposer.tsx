import { useCallback, useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { clsx } from "clsx";
import { ChevronDown, ImagePlus, Mic, MicOff, Send, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { VoiceState } from "../../hooks";
import { computeResizedInputHeight, loadSavedChatInputHeight, saveChatInputHeight, toggleChatInputResetHeight } from "./chat-input-layout";
import type { UseCharacterChatDraftResult } from "./use-character-draft";
import type { useChatAttachments } from "./use-chat-attachments";
import type { useChatVoice } from "./use-chat-voice";
import type { useChatScroll } from "./use-chat-scroll";

type VoiceControls = ReturnType<typeof useChatVoice>;
type ScrollControls = Pick<ReturnType<typeof useChatScroll>, "showScrollBottom" | "hasNewMessagesBelow" | "scrollToBottomSmooth">;

interface ChatComposerProps {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  draft: UseCharacterChatDraftResult;
  attachments: ReturnType<typeof useChatAttachments>;
  voice: VoiceControls;
  scroll: ScrollControls;
  recoveringDraft: boolean;
  isBusy: boolean;
  isStreaming: boolean;
  isStopping: boolean;
  onSend: (event?: FormEvent) => Promise<void>;
  onStop: () => void;
}

function MicrophoneButton({ voice, isBusy }: { voice: VoiceControls; isBusy: boolean }) {
  const { t } = useTranslation();
  const { voiceState, micVolume, handleMicToggle } = voice;
  const title = voiceState === VoiceState.Idle ? t("chat.input.mic.title.idle") :
    voiceState === VoiceState.Listening ? t("chat.input.mic.title.listening") :
    voiceState === VoiceState.Speaking ? t("chat.input.mic.title.speaking") :
    t("chat.input.mic.title.transcribing");

  return (
    <div className="relative flex items-center justify-center">
      {/* Volume ring */}
      {voiceState !== VoiceState.Idle && voiceState !== VoiceState.Processing && (
        <motion.div
          className="absolute inset-0 rounded-lg border-2 border-[var(--color-accent)]"
          animate={{
            opacity: voiceState === VoiceState.Speaking ? [0.3, 0.8, 0.3] : 0.2,
            scale: voiceState === VoiceState.Speaking
              ? [1, 1 + Math.min(micVolume / 100, 0.5), 1]
              : 1,
          }}
          transition={{ duration: 0.3, repeat: voiceState === VoiceState.Speaking ? Infinity : 0 }}
          style={{ pointerEvents: "none" }}
        />
      )}
      <motion.button
        type="button"
        whileHover={{ scale: 1.1 }}
        whileTap={{ scale: 0.9 }}
        onClick={handleMicToggle}
        disabled={isBusy}
        className={clsx(
          "relative p-1.5 rounded-lg transition-all z-10",
          voiceState === VoiceState.Idle
            ? "text-[var(--color-text-muted)] hover:text-[var(--color-accent)]"
            : voiceState === VoiceState.Listening
              ? "text-[var(--color-accent)] bg-[var(--color-accent)]/15 border border-[var(--color-accent)]/30"
              : voiceState === VoiceState.Speaking
                ? "text-red-400 bg-red-500/20 border border-red-500/40 shadow-[0_0_12px_rgba(239,68,68,0.3)]"
                : "text-amber-400 bg-amber-500/15 border border-amber-500/30",
          isBusy && voiceState === VoiceState.Idle && "opacity-50 cursor-not-allowed"
        )}
        aria-label={title}
        title={title}
      >
        {voiceState === VoiceState.Processing ? (
          <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" />
        ) : voiceState === VoiceState.Speaking ? (
          <motion.div
            animate={{ scale: [1, 1.15, 1] }}
            transition={{ duration: 0.6, repeat: Infinity }}
          >
            <Mic size={16} strokeWidth={1.5} />
          </motion.div>
        ) : voiceState !== VoiceState.Idle ? (
          <MicOff size={16} strokeWidth={1.5} />
        ) : (
          <Mic size={16} strokeWidth={1.5} />
        )}
      </motion.button>
    </div>
  );
}

function ScrollToLatest({ showScrollBottom, hasNewMessagesBelow, scrollToBottomSmooth }: ScrollControls) {
  const { t } = useTranslation();
  return (
    <AnimatePresence>
      {showScrollBottom && (
        <div className="relative w-full">
          <motion.button
            type="button"
            initial={{ opacity: 0, y: 10, scale: 0.9 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.9 }}
            whileHover={{ scale: 1.05 }}
            whileTap={{ scale: 0.95 }}
            onClick={scrollToBottomSmooth}
            className={clsx(
              "absolute right-5 -top-12 z-20 flex items-center gap-1.5 px-3 py-1.5 rounded-full shadow-xl backdrop-blur-md transition-colors",
              hasNewMessagesBelow
                ? "bg-[var(--color-accent,#6366f1)] text-white font-medium border border-white/20 shadow-[0_0_15px_rgba(99,102,241,0.5)]"
                : "bg-slate-900/80 border border-[var(--color-border)] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:border-[var(--color-accent)]"
            )}
            title={hasNewMessagesBelow ? t("chat.actions.new_messages") : t("chat.actions.to_bottom")}
          >
            <ChevronDown size={14} className={hasNewMessagesBelow ? "animate-bounce" : ""} />
            <span className="text-xs">
              {hasNewMessagesBelow ? t("chat.actions.new_messages") : t("chat.actions.to_bottom")}
            </span>
          </motion.button>
        </div>
      )}
    </AnimatePresence>
  );
}

export function ChatComposer({
  textareaRef, draft: { input, setInput, pendingImages }, attachments, voice, scroll,
  recoveringDraft, isBusy, isStreaming, isStopping, onSend, onStop,
}: ChatComposerProps) {
  const { t } = useTranslation();
  const { visionEnabled, cameraEnabled, isUploading, handleImageSelect, handlePaste, removePendingImage } = attachments;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const hasSendableImages = !recoveringDraft && visionEnabled && pendingImages.length > 0;
  const sendDisabled = isBusy || (visionEnabled && isUploading) || (!input.trim() && !hasSendableImages);

  const [inputHeight, setInputHeight] = useState<number>(loadSavedChatInputHeight);
  const inputHeightRef = useRef(inputHeight);
  useEffect(() => {
    inputHeightRef.current = inputHeight;
  }, [inputHeight]);
  const isDraggingInputResizeRef = useRef(false);
  const inputResizeStartYRef = useRef(0);
  const inputResizeStartHeightRef = useRef(0);

  const handleInputResizeStart = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    isDraggingInputResizeRef.current = true;
    inputResizeStartYRef.current = e.clientY;
    inputResizeStartHeightRef.current = inputHeightRef.current;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }, []);

  const handleInputResizeMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingInputResizeRef.current) return;
    const nextHeight = computeResizedInputHeight(
      inputResizeStartHeightRef.current,
      inputResizeStartYRef.current,
      e.clientY,
    );
    setInputHeight(nextHeight);
  }, []);

  const handleInputResizeEnd = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingInputResizeRef.current) return;
    isDraggingInputResizeRef.current = false;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      // pointer capture already released
    }
    saveChatInputHeight(inputHeightRef.current);
  }, []);

  const handleInputResizeReset = useCallback(() => {
    setInputHeight(prev => {
      const next = toggleChatInputResetHeight(prev);
      saveChatInputHeight(next);
      return next;
    });
  }, []);

  return (
    <form onSubmit={onSend} className="relative border-t border-[var(--color-border)] bg-black/20 pt-1">
      <ScrollToLatest {...scroll} />

      {/* Drag handle on top edge */}
      <div
        onPointerDown={handleInputResizeStart}
        onPointerMove={handleInputResizeMove}
        onPointerUp={handleInputResizeEnd}
        onPointerCancel={handleInputResizeEnd}
        onDoubleClick={handleInputResizeReset}
        className="w-full h-3 cursor-ns-resize flex items-center justify-center group select-none -mt-1 touch-none"
        title={t("chat.input.resize_hint", "拖拽调整高度 · 双击切换/复位")}
      >
        <div className="w-10 h-1 rounded-full bg-white/10 group-hover:bg-[var(--color-accent)]/60 transition-colors" />
      </div>

      {/* Pending images preview */}
      <AnimatePresence>
        {hasSendableImages && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="flex gap-2 px-3 pb-2 overflow-x-auto"
          >
            {pendingImages.map((url, idx) => (
              <div key={idx} className="relative group flex-shrink-0">
                <img
                  src={url}
                  alt="pending"
                  className="w-14 h-14 rounded-md object-cover border border-[var(--color-border)]"
                  onError={() => {
                    console.warn("[ChatPanel] Draft image failed to render, removing:", url);
                    removePendingImage(idx);
                  }}
                />
                <button
                  type="button"
                  onClick={() => removePendingImage(idx)}
                  className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-red-500 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                >
                  <X size={10} />
                </button>
              </div>
            ))}
          </motion.div>
        )}
      </AnimatePresence>

      {voice.sttEnabled && voice.wakeWordError && (
        <div role="alert" className="mx-3 mb-2 flex items-start gap-2 text-xs text-red-300">
          <span className="min-w-0 flex-1 break-words">{voice.wakeWordError}</span>
          <button type="button" disabled={isBusy} onClick={() => void voice.retryWakeWord?.()}
            className="shrink-0 underline disabled:opacity-50">{t("chat.actions.retry")}</button>
        </div>
      )}

      {voice.sttEnabled && voice.deviceLost && (
        <div role="alert" className="mx-3 mb-2 break-words text-xs text-red-300">
          {t("chat.input.mic.device_lost")}
        </div>
      )}

      <div
        style={{ height: `${inputHeight}px` }}
        className={clsx(
          "relative mx-3 mb-3 p-2.5 bg-black/40 border border-[var(--color-border)] rounded-2xl flex flex-col",
          "hover:border-white/20",
          "focus-within:!border-[var(--color-accent)] focus-within:shadow-[0_0_10px_rgba(0,240,255,0.25)]",
          "transition-colors",
          isBusy && "opacity-50 cursor-not-allowed"
        )}
      >
        <textarea
          ref={textareaRef}
          value={recoveringDraft ? "" : input}
          onChange={(e) => setInput(e.target.value)}
          onPaste={handlePaste}
          onKeyDown={(e) => {
            if ((e.key === "Enter" && !e.shiftKey) || (e.key === "Enter" && (e.ctrlKey || e.metaKey))) {
              if (e.nativeEvent.isComposing) return;
              e.preventDefault();
              void onSend();
            }
          }}
          data-onboarding-id="chat-input"
          placeholder={t("chat.input.placeholder")}
          disabled={isBusy}
          style={{ outline: "none", boxShadow: "none" }}
          className={clsx(
            "w-full flex-1 bg-transparent border-none text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)]",
            "text-sm font-body resize-none p-0 pr-1 leading-normal",
            "!outline-none focus:!outline-none focus-visible:!outline-none focus:ring-0 focus-visible:ring-0",
            "scrollbar-thin scrollbar-thumb-white/10 scrollbar-track-transparent",
            "[&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:bg-white/10 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-button]:hidden"
          )}
        />

        <div className="flex items-center justify-between pt-1.5 mt-auto">
          <div className="flex items-center gap-1.5">
            {/* Hidden file input */}
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={handleImageSelect}
            />

            {/* Image upload button — only visible when Vision Mode is ON */}
            {visionEnabled && (
              <motion.button
                type="button"
                whileHover={{ scale: 1.1 }}
                whileTap={{ scale: 0.9 }}
                onClick={() => fileInputRef.current?.click()}
                disabled={isBusy || isUploading}
                className={clsx(
                  "p-1.5 rounded-lg transition-colors text-[var(--color-text-muted)] hover:text-[var(--color-accent)]",
                  (isBusy || isUploading) && "opacity-50 cursor-not-allowed"
                )}
                aria-label={t("chat.input.attach_image")}
                title={t("chat.input.attach_image")}
              >
                {isUploading ? (
                  <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" />
                ) : (
                  <ImagePlus size={16} strokeWidth={1.5} />
                )}
              </motion.button>
            )}

            {/* Camera frame indicator */}
            {visionEnabled && cameraEnabled && (
              <div
                className="flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] text-[var(--color-accent)] opacity-70 select-none"
                title={t("chat.input.camera_frame_attached")}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--color-accent)] animate-pulse" />
                CAM
              </div>
            )}

            {voice.sttEnabled && <MicrophoneButton voice={voice} isBusy={isBusy} />}
          </div>

          {/* Send / Stop button */}
          <motion.button
            whileHover={{ scale: 1.1 }}
            whileTap={{ scale: 0.9 }}
            type="submit"
            onClick={isStreaming ? (e) => {
              e.preventDefault();
              onStop();
            } : undefined}
            disabled={isStreaming ? isStopping : sendDisabled}
            className={clsx(
              "p-2 rounded-xl transition-colors",
              isStreaming
                ? "bg-red-500 text-white hover:bg-red-400"
                : "bg-[var(--color-accent)] text-black hover:bg-white",
              (isStreaming ? isStopping : sendDisabled) && "opacity-50 cursor-not-allowed"
            )}
            aria-label={isStreaming ? t("chat.actions.stop") : "Send message"}
            title={isStreaming ? (isStopping ? t("chat.actions.stopping") : t("chat.actions.stop")) : undefined}
          >
            {isStreaming ? (
              <X size={15} strokeWidth={1.8} />
            ) : (
              <Send size={15} strokeWidth={1.5} />
            )}
          </motion.button>
        </div>
      </div>
    </form>
  );
}
