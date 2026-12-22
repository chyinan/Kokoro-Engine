import { providerErrorText } from "@/features/onboarding/connection-feedback";
import { useChatView } from "@/ui/hooks/useChatView";
import { commands } from "@/lib/generated/ipc";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { moderationMessage } from "@/lib/moderation";
import { chatApplication } from "../../lib/chat/application";
import { isActiveTurn } from "../../lib/chat/projection";
import { getKokoroErrorMessage } from "../../lib/kokoro-bridge";
import type { ChatTurnSnapshot } from "../../lib/kokoro-bridge";

export interface PetChatState {
    isStreaming: boolean;
    sendMessage: (text: string) => Promise<void>;
}

const replyRevision = (turn: ChatTurnSnapshot) => turn.completion_revision ?? turn.revision;

/** The hook owns bubble presentation only. Admission/execution live in Rust. */
export function usePetChat(): PetChatState {
    const { t } = useTranslation();
    const view = useChatView();
    const sending = useRef(false);
    const [request, setRequest] = useState<{ id: string; characterId: string }>();
    const requestId = request?.characterId === view.character_id ? request.id : undefined;
    const presentation = useRef<{ id: string; revision: number; shown: boolean }>(undefined);
    const hideTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
    const bubbleVersion = useRef(0);
    const clearHideTimer = () => {
        ++bubbleVersion.current;
        clearTimeout(hideTimer.current);
        hideTimer.current = undefined;
    };
    const scheduleHide = () => {
        clearHideTimer();
        const version = bubbleVersion.current;
        hideTimer.current = setTimeout(() => {
            if (bubbleVersion.current === version) void commands.hideBubbleWindow().catch(() => {});
        }, 5000);
    };
    const scope = useRef(0);
    useEffect(() => {
        ++scope.current;
        presentation.current = undefined;
        setRequest(undefined);
        return () => {
            ++scope.current;
            clearHideTimer();
            void commands.hideBubbleWindow().catch(() => {});
        };
    }, [view.character_id]);
    const turns = view.turns.filter(item => item.character_id === view.character_id);
    const turn = requestId
        ? turns.find(item => item.client_request_id === requestId)
        : turns.reduce<ChatTurnSnapshot | undefined>((latest, item) =>
            item.client_request_id.startsWith("pet_") && (!latest || replyRevision(item) > replyRevision(latest)) ? item : latest,
        undefined);
    const revision = turn ? replyRevision(turn) : 0;
    const replyRequestId = turn?.client_request_id;
    const blocked = turn?.status === "error" ? moderationMessage(turn, t) : undefined;
    const text = blocked ? "" : turn?.text;
    const error = blocked ?? (turn?.error ? providerErrorText(turn.error, t) : undefined);
    const active = turn ? isActiveTurn(turn) : false;
    useEffect(() => {
        if (!replyRequestId) return;
        const previous = presentation.current;
        // Restore active work only. A terminal snapshot may update a reply this
        // view has followed, but must never reopen an old journal entry.
        if (!active && replyRequestId !== requestId && previous?.id !== replyRequestId) return;
        if (previous?.id === replyRequestId && revision <= previous.revision) return;
        clearHideTimer();
        const shown = previous?.id === replyRequestId && previous.shown;
        presentation.current = { id: replyRequestId, revision, shown };
        if (text) {
            // A recreated pet may find its old bubble window hidden.
            if (!requestId && !shown) {
                void commands.showBubbleWindow(text).catch(() => {});
            } else {
                const presentingScope = scope.current;
                void commands.updateBubbleText(text).catch(() => {
                    if (scope.current === presentingScope && chatApplication.getSnapshot().character_id === view.character_id) {
                        return commands.showBubbleWindow(text);
                    }
                }).catch(() => {});
            }
            presentation.current.shown = true;
        } else if (error) {
            void commands.showBubbleWindow(error).catch(() => {});
        }
        if (!active) {
            scheduleHide();
        }
    }, [revision, replyRequestId, requestId, text, error, active, view.character_id]);
    const sendMessage = async (text: string) => {
        if (!text.trim() || sending.current) return;
        sending.current = true;
        const sendingScope = scope.current;
        clearHideTimer();
        const client_request_id = `pet_${crypto.randomUUID()}`;
        setRequest({ id: client_request_id, characterId: view.character_id });
        void commands.showBubbleWindow("...").catch(() => {});
        try {
            await chatApplication.send({ message: text, client_request_id,
                character_id: view.character_id, conversation_id: view.conversation_id ?? undefined,
                conversation_generation: view.generation });
        }
        catch (error) {
            if (scope.current === sendingScope && chatApplication.getSnapshot().character_id === view.character_id) {
                void commands.showBubbleWindow(moderationMessage(error, t) ?? providerErrorText(getKokoroErrorMessage(error), t)).catch(() => {});
                scheduleHide();
            }
        } finally { sending.current = false; }
    };
    return { isStreaming: view.busy, sendMessage };
}
