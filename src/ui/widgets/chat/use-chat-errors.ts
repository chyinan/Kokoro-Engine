import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from "react";
import type { ChatPanelMessage } from "@/lib/chat/turn-state";
import { chatApplication } from "@/lib/chat/application";
import { chatEventMatchesView } from "@/lib/chat/projection";
import { createEventSubscriptions } from "@/lib/event-subscriptions";
import { moderationCode } from "@/lib/moderation";
import { onChatWarning, type ChatTurnSnapshot, type ChatViewSnapshot } from "@/lib/kokoro-bridge";

export function getAsyncErrorMessage(error: unknown): string {
  const blocked = moderationCode(error);
  if (blocked) return blocked;
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return String(error);
}

type ChatErrorSelection = { characterId: string; conversationId: string | null; generation: number };
type ChatRequestError = ChatErrorSelection & { message: string; requestId: string };

function chatErrorMatchesSelection(origin: ChatErrorSelection, selected: ChatErrorSelection, turn?: ChatTurnSnapshot): boolean {
  if (origin.characterId !== selected.characterId) return false;
  if (origin.conversationId === selected.conversationId && origin.generation === selected.generation) return true;
  // A first send owns the selection change only if the backend bound its request to the new conversation.
  return origin.conversationId === null && selected.conversationId !== null
    && selected.generation === origin.generation + 1
    && turn?.character_id === selected.characterId && turn.conversation_id === selected.conversationId
    && turn.conversation_generation === selected.generation;
}

// Claim only when an alert has a mounted renderer. A rejected promise can
// outlive its composer, leaving the saved diagnostic to announce on reopen.
export function useFailureAnnouncement(requestId: string | undefined): boolean {
  const [claimedId, setClaimedId] = useState<string>();
  useLayoutEffect(() => {
    if (requestId && chatApplication.claimFailureAnnouncement(requestId)) setClaimedId(requestId);
  }, [requestId]);
  return requestId !== undefined && claimedId === requestId;
}

export function useChatErrors(
  view: ChatViewSnapshot,
  visibleMessages: ChatPanelMessage[],
  isSwitchingConversation: boolean,
  switchingConversation: RefObject<boolean>,
) {
  const { character_id: activeCharacterId, conversation_id: activeConversationId } = view;
  const [error, setError] = useState<string | ChatRequestError | null>(null);
  const currentSelection = { characterId: activeCharacterId, conversationId: activeConversationId, generation: view.generation };
  const errorTurn = error && typeof error !== "string"
    ? view.turns.find(turn => turn.client_request_id === error.requestId) : undefined;
  const requestError = error && typeof error !== "string" && !isSwitchingConversation
    && chatErrorMatchesSelection(error, currentSelection, errorTurn)
    ? error : null;
  // The history row takes over once it is visible in the deferred list.
  const requestErrorSettled = requestError !== null && (
    visibleMessages.some(message => message.clientRequestId === requestError.requestId && message.failureScope)
    || errorTurn?.status === "completed" || errorTurn?.status === "cancelled"
  );
  const dismissRequestError = useCallback(() => {
    setError(current => current === requestError ? null : current);
  }, [requestError]);
  useLayoutEffect(() => {
    if (requestErrorSettled) dismissRequestError();
  }, [requestErrorSettled, dismissRequestError]);

  const reportError = useCallback((error: unknown) => setError(getAsyncErrorMessage(error)), []);
  const reportRequestError = useCallback((error: unknown, requestId: string, origin: ChatErrorSelection) => {
    const current = chatApplication.getSnapshot();
    const selected = { characterId: current.character_id, conversationId: current.conversation_id, generation: current.generation };
    const turn = current.turns.find(turn => turn.client_request_id === requestId);
    if (!switchingConversation.current && turn?.status !== "cancelled" && chatErrorMatchesSelection(origin, selected, turn)) {
      setError({ ...selected, message: getAsyncErrorMessage(error), requestId });
    }
  }, [switchingConversation]);

  useEffect(() => {
    const subscriptions = createEventSubscriptions();
    subscriptions.listen(onChatWarning, warning => {
      if (chatEventMatchesView(chatApplication.getSnapshot(), warning)) reportError(warning.message);
    });
    return subscriptions.dispose;
  }, [reportError]);

  return {
    error: typeof error === "string" ? error : null,
    requestError: requestErrorSettled ? null : requestError,
    dismissError: () => setError(null),
    dismissRequestError,
    reportError,
    reportRequestError,
  };
}
