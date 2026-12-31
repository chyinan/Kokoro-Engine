import { memo, useCallback, useDeferredValue, useMemo, useState, type RefObject } from "react";
import { AnimatePresence, motion, useIsPresent } from "framer-motion";
import { useTranslation } from "react-i18next";
import { moderationMessage } from "@/lib/moderation";
import { APP_SETTING_KEYS, readJsonSetting } from "@/lib/app-settings";
import { chatApplication, type ChatMessageTarget } from "@/lib/chat/application";
import { projectMessages, projectSavedMessages, findFailurePromptIndex, isActiveTurn, chatEventMatchesView } from "@/lib/chat/projection";
import { canSubmitApproval, getApprovalRequestId, type ChatPanelMessage } from "@/lib/chat/turn-state";
import type { ChatViewSnapshot, ToolTraceItem } from "@/lib/kokoro-bridge";
import { ChatMessage, type ChatMessageEditResult } from "../ChatMessage";
import { useActionDialog } from "../ActionDialog";
import { shouldRenderTypingIndicator } from "../chat-streaming-state";
import { getAsyncErrorMessage, useFailureAnnouncement, type useChatErrors } from "./use-chat-errors";
import { useChatScroll } from "./use-chat-scroll";
import { useChatTextReveal } from "./use-chat-text-reveal";

function TypingIndicator() {
  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0 }}
      className="flex items-center gap-1.5 mr-auto px-4 py-3 rounded-lg rounded-tl-none bg-slate-900/50 border border-slate-700/50"
    >
      {[0, 1, 2].map(i => (
        <motion.div
          key={i}
          className="w-1.5 h-1.5 rounded-full bg-[var(--color-text-muted)]"
          animate={{ opacity: [0.3, 1, 0.3], scale: [0.8, 1, 0.8] }}
          transition={{ duration: 1.2, repeat: Infinity, delay: i * 0.2 }}
        />
      ))}
    </motion.div>
  );
}

type MessageErrors = Pick<ReturnType<typeof useChatErrors>, "reportError" | "reportRequestError">;

interface ChatMessageRowProps extends MessageErrors {
  message: ChatPanelMessage;
  characterId: string;
  conversationId: string | null;
  generation: number;
  historyRevision: number | null;
  globalIndex: number;
  isStreaming: boolean;
  isTranslationExpanded: boolean;
  onToggleTranslation: (index: number) => void;
  onPreviewImage: (url: string) => void;
}

async function editMessage(target: ChatMessageTarget, text: string): Promise<ChatMessageEditResult> {
  try {
    return await chatApplication.edit(target, text);
  } catch (error) {
    return { status: "failed", message: getAsyncErrorMessage(error) };
  }
}

const ChatMessageRow = memo(function ChatMessageRow({
  message, characterId, conversationId, generation, historyRevision, globalIndex, isStreaming, isTranslationExpanded,
  onToggleTranslation, onPreviewImage, reportError, reportRequestError,
}: ChatMessageRowProps) {
  const { t } = useTranslation();
  const { ask, dialog } = useActionDialog();
  const isPresent = useIsPresent();
  const target = isPresent && conversationId !== null && message.id !== undefined
    ? { characterId, conversationId, generation, messageId: message.id }
    : undefined;
  const continueTarget = message.failureScope || message.unfinished ? undefined : target;
  const editableTarget = message.awaitingHistory ? undefined : continueTarget;
  const retryTarget = target && !message.unfinished && (!message.failureScope || message.canRetryFailure)
    ? { ...target, historyRevision }
    : undefined;
  const persistenceRequestId = message.canRetryPersistence ? message.clientRequestId : undefined;
  const announceFailure = useFailureAnnouncement(isPresent && message.failureScope ? message.clientRequestId : undefined);
  if (message.failureScope && !isPresent) return null;

  const regenerate = async () => {
    if (!retryTarget) return;
    const current = chatApplication.getSnapshot();
    const saved = projectSavedMessages(current);
    const index = saved.findIndex(row => row.id === retryTarget.messageId);
    const promptIndex = message.failureScope ? findFailurePromptIndex(current, saved, index) : index;
    const hasLaterHistory = promptIndex >= 0 && saved.slice(promptIndex + 1).some(row =>
      row.id !== undefined && (!message.failureScope || (!row.failureScope && !row.unfinished)));
    if (hasLaterHistory) {
      const answer = await ask({
        title: t("chat.actions.regenerate_confirm_title"),
        description: t("chat.actions.regenerate_confirm_description"),
        confirmLabel: t("chat.actions.regenerate"),
        cancelLabel: t("common.actions.cancel"),
        danger: true,
      });
      if (answer === null) return;
    }
    // continueFrom revalidates the captured conversation and revision after
    // the confirmation; a late answer cannot rewrite newly displayed history.
    const requestId = `req_${crypto.randomUUID()}`;
    try {
      await chatApplication.continueFrom(retryTarget, true, {
        client_request_id: requestId,
        allow_image_gen: readJsonSetting<{ mode?: string }>(APP_SETTING_KEYS.bgConfig, {}).mode === "generated",
      });
    } catch (error) {
      const message = getAsyncErrorMessage(error);
      reportRequestError(message === "regeneration_prompt_unavailable"
        ? t("chat.errors.regeneration_prompt_unavailable")
        : message === "regeneration_attachments_unavailable"
          ? t("chat.errors.regeneration_attachments_unavailable") : error, requestId, retryTarget);
    }
  };

  const continueFromHere = async () => {
    if (!continueTarget) return;
    try {
      await chatApplication.continueFrom({ ...continueTarget, historyRevision });
    } catch (error) {
      reportError(error instanceof Error && error.message === "history_turns_interleaved"
        ? t("chat.errors.history_turns_interleaved") : error);
    }
  };

  const decideTool = async (tool: ToolTraceItem, approve: boolean) => {
    const id = getApprovalRequestId(tool);
    if (!id || !canSubmitApproval(tool)) return;
    try {
      if (approve) await chatApplication.approveTool(id);
      else await chatApplication.rejectTool(id);
    } catch (error) { reportError(error); }
  };

  return (
    <>
    <ChatMessage
      message={message.failureScope ? {
        ...message,
        announceError: announceFailure,
        text: message.persistenceFailure ? t("chat.persistence_failed") : moderationMessage(message.text, t) ?? message.text,
      } : message}
      index={globalIndex}
      isStreaming={isStreaming}
      isTranslationExpanded={isTranslationExpanded}
      onToggleTranslation={() => onToggleTranslation(globalIndex)}
      editScope={editableTarget ? JSON.stringify([characterId, conversationId, generation, message.id]) : undefined}
      historyRevision={historyRevision}
      onEdit={editableTarget ? text => editMessage(editableTarget, text) : undefined}
      onRetryEditRefresh={editableTarget ? () => chatApplication.refreshEditedHistory() : undefined}
      onRegenerate={retryTarget ? regenerate : undefined}
      onRetryPersistence={persistenceRequestId ? async () => {
        try { await chatApplication.retryPersistence(persistenceRequestId); }
        catch (error) { reportError(error); }
      } : undefined}
      onContinueFrom={continueTarget ? continueFromHere : undefined}
      onApproveTool={tool => decideTool(tool, true)}
      onRejectTool={tool => decideTool(tool, false)}
      onPreviewImage={onPreviewImage}
    />
    {dialog}
    </>
  );
});

/** Retain reveal, paging and translation state while the panel is collapsed. */
export function useChatHistory(view: ChatViewSnapshot) {
  const projectedMessages = useMemo(() => projectMessages(view), [view]);
  const activeCharacterId = view.character_id;
  const activeConversationId = view.conversation_id;
  const activeTurn = view.turns.find(turn => isActiveTurn(turn) && turn.character_id === activeCharacterId && chatEventMatchesView(view, turn));
  const messages = useChatTextReveal(projectedMessages, activeTurn?.turn_id);
  const isStreaming = Boolean(activeTurn);
  const isThinking = isStreaming && !activeTurn?.text;
  const [expandedTranslations, setExpandedTranslations] = useState<Set<number>>(new Set());
  const messageList = useMemo(() => ({
    messages, savedRows: view.messages, characterId: activeCharacterId, conversationId: activeConversationId,
    generation: view.generation, historyRevision: view.conversation_history_revision,
  }), [messages, view.messages, activeCharacterId, activeConversationId, view.generation, view.conversation_history_revision]);
  const deferredList = useDeferredValue(messageList);
  // Stream updates can lag. A saved edit and its history version must render together with the editor state.
  const { messages: deferredMessages, historyRevision: displayedHistoryRevision } =
    deferredList.savedRows === view.messages && deferredList.characterId === activeCharacterId
      && deferredList.conversationId === activeConversationId && deferredList.generation === view.generation
      ? deferredList : messageList;
  const scroll = useChatScroll(messages, deferredMessages);
  const onToggleTranslation = useCallback((index: number) => {
    setExpandedTranslations(previous => {
      const next = new Set(previous);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }, []);
  return {
    activeCharacterId, activeConversationId, generation: view.generation, activeTurn, isStreaming, isThinking,
    deferredMessages, displayedHistoryRevision, messageCount: messages.length, scroll,
    expandedTranslations, onToggleTranslation,
  };
}

interface ChatMessageListProps extends MessageErrors {
  history: ReturnType<typeof useChatHistory>;
  isBusy: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onPreviewImage: (url: string) => void;
}

export function ChatMessageList({
  history, isBusy, textareaRef, onPreviewImage, reportError, reportRequestError,
}: ChatMessageListProps) {
  const {
    activeCharacterId, activeConversationId, generation, displayedHistoryRevision, activeTurn,
    isThinking, deferredMessages, expandedTranslations, onToggleTranslation,
  } = history;
  const { messagesContainerRef, handleScroll, visibleMessages } = history.scroll;

  return (
    <div
      ref={messagesContainerRef}
      onScroll={handleScroll}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) {
          textareaRef.current?.blur();
        }
      }}
      className="flex-1 overflow-y-auto p-4 space-y-3 scrollable"
    >
      <AnimatePresence initial={false}>
        {visibleMessages.map((msg, i) => {
          const globalIndex = deferredMessages.length - visibleMessages.length + i;
          return (
            <ChatMessageRow
              key={msg.failureScope
                ? JSON.stringify([activeCharacterId, activeConversationId, msg.failureScope.turn_id, "failure"])
                : msg.role === "kokoro" && msg.turnId
                ? JSON.stringify([activeCharacterId, msg.turnId])
                : JSON.stringify([activeConversationId, generation, msg.id ?? `${globalIndex}-${msg.role}`])}
              message={msg}
              characterId={activeCharacterId}
              conversationId={activeConversationId}
              generation={generation}
              historyRevision={displayedHistoryRevision}
              globalIndex={globalIndex}
              isStreaming={isBusy}
              isTranslationExpanded={expandedTranslations.has(globalIndex)}
              onToggleTranslation={onToggleTranslation}
              reportError={reportError}
              reportRequestError={reportRequestError}
              onPreviewImage={onPreviewImage}
            />
          );
        })}

        {shouldRenderTypingIndicator({ isThinking, messages: deferredMessages, activeMessageIndex: activeTurn ? deferredMessages.findIndex(message => message.turnId === activeTurn.turn_id) : null }) && <TypingIndicator />}
      </AnimatePresence>
      <div />
    </div>
  );
}
