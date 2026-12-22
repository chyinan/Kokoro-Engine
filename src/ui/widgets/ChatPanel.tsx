import { providerErrorText } from "@/features/onboarding/connection-feedback";
import { useChatView } from "@/ui/hooks/useChatView";
import { useState, useRef, useEffect, useLayoutEffect, useCallback, type SyntheticEvent } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { clsx } from "clsx";
import { Trash2, AlertCircle, MessageCircle, ChevronLeft, ImagePlus, History } from "lucide-react";
import { setVisionTextInputFocused, type ChatViewSnapshot } from "@/lib/kokoro-bridge";
import { chatApplication } from "@/lib/chat/application";
import { moderationMessage } from "@/lib/moderation";
import { getLatestCameraFrame } from "@/lib/camera-frame-cache";
import { APP_SETTING_KEYS, readBooleanSetting, readJsonSetting } from "@/lib/app-settings";
import { useTranslation } from "react-i18next";
import { ImageLightbox } from "../components/ImageLightbox";
import { getChatPanelInteractionProps } from "../layout/layout-interaction";
import ConversationSidebar from "./ConversationSidebar";
import { ChatComposer } from "./chat/ChatComposer";
import { ChatMessageList, useChatHistory } from "./chat/ChatMessageList";
import { ChatPanelResizeHandle, type ChatPanelResizeProps } from "./chat/ChatPanelResizeHandle";
import { useChatAttachments } from "./chat/use-chat-attachments";
import { useChatVoice } from "./chat/use-chat-voice";
import { useChatErrors, useFailureAnnouncement } from "./chat/use-chat-errors";
import { useCharacterChatDraft } from "./chat/use-character-draft";
import { useChatDraftSubmission } from "./chat/use-chat-draft-submission";

export type { ChatPanelMessage } from "@/lib/chat/turn-state";

interface ChatPanelProps extends Partial<ChatPanelResizeProps> {
    /** Blocks background interaction while onboarding owns the first turn. */
    interactionDisabled?: boolean;
}
const DEFAULT_CHAT_PANEL_WIDTH = 350;

function ErrorToast({ message, requestId, onDismiss }: { message: string; requestId?: string; onDismiss: () => void }) {
    const { t } = useTranslation();
    const claimed = useFailureAnnouncement(requestId);
    useEffect(() => {
        const timer = setTimeout(onDismiss, 4000);
        return () => clearTimeout(timer);
    }, [onDismiss]);

    if (requestId !== undefined && !claimed) return null;
    return (
        <motion.div
            role="alert"
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 20 }}
            className="absolute top-2 left-2 right-2 z-[110] flex items-start gap-2 px-4 py-2 rounded-lg bg-red-900/80 border border-red-500/50 text-red-200 text-xs shadow-lg"
        >
            <AlertCircle size={14} strokeWidth={1.5} className="mt-0.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words leading-relaxed [overflow-wrap:anywhere]">
                {moderationMessage(message, t) ?? providerErrorText(message, t)}
            </span>
        </motion.div>
    );
}

export default function ChatPanel({
    width = DEFAULT_CHAT_PANEL_WIDTH,
    minWidth = DEFAULT_CHAT_PANEL_WIDTH,
    onWidthPreview,
    onWidthChange,
    interactionDisabled = false,
}: ChatPanelProps) {
    const { t } = useTranslation();
    const interactionProps = getChatPanelInteractionProps(interactionDisabled);
    const blockDisabledInteraction = useCallback((event: SyntheticEvent<HTMLElement>) => {
        if (!interactionDisabled) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.target instanceof HTMLElement) {
            event.target.blur();
        }
    }, [interactionDisabled]);
    const view = useChatView();
    const { character_id: activeCharacterId, conversation_id: activeConversationId } = view;
    const history = useChatHistory(view);
    const { scroll, isStreaming, messageCount } = history;
    const selection = useRef({ characterId: activeCharacterId, conversationId: activeConversationId, generation: view.generation });
    selection.current = { characterId: activeCharacterId, conversationId: activeConversationId, generation: view.generation };

    const [isStopping, setIsStopping] = useState(false);
    const [isSwitchingConversation, setIsSwitchingConversation] = useState(false);
    const switchingConversation = useRef(false);
    const [showClearConfirm, setShowClearConfirm] = useState(false);
    const [previewImageUrl, setPreviewImageUrl] = useState<string | null>(null);
    const [sidebarOpen, setSidebarOpen] = useState(false);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const { error, requestError, dismissError, dismissRequestError, reportError, reportRequestError } =
        useChatErrors(view, scroll.visibleMessages, isSwitchingConversation, switchingConversation);

    const draft = useCharacterChatDraft(activeCharacterId);
    const attachments = useChatAttachments(activeCharacterId, draft);
    const { input, pendingImages, flushDraft, consumeSentDraft } = draft;
    const { recoveringDraft, rememberSubmission, finishSubmission, reconcileSubmission } = useChatDraftSubmission(activeCharacterId, view.turns, flushDraft, consumeSentDraft);
    const isBusy = view.busy || recoveringDraft;

    const handleStopGeneration = useCallback(() => {
        setIsStopping(true);
        void chatApplication.cancel().catch(reportError).finally(() => setIsStopping(false));
    }, [reportError]);
    const handleConversationSelection = useCallback(async (id: string | null) => {
        if (switchingConversation.current) return;
        switchingConversation.current = true;
        setIsSwitchingConversation(true);
        try { await chatApplication.selectConversation(id); } catch (error) { reportError(error); }
        finally { switchingConversation.current = false; setIsSwitchingConversation(false); }
    }, [reportError]);
    const handleStartEmptyConversation = useCallback(async () => {
        await handleConversationSelection(null);
        return true;
    }, [handleConversationSelection]);
    const submittingRef = useRef(false);
    const sendDraft = useCallback(async (draftText: string, draftImages: string[] = [], camera: string | null = null) => {
        if (submittingRef.current) return;
        const clientRequestId = `req_${crypto.randomUUID()}`;
        const origin = selection.current;
        const character = origin.characterId;
        if (!rememberSubmission(clientRequestId, draftText, draftImages)) return;
        submittingRef.current = true;
        try {
            const response = await chatApplication.send({
                message: draftText.trim() ? draftText : "(image attached)",
                images: draftImages.length ? draftImages : undefined, camera_frame: camera ?? undefined,
                client_request_id: clientRequestId, character_id: character,
                conversation_id: origin.conversationId ?? undefined,
                conversation_generation: origin.generation,
                allow_image_gen: readJsonSetting<{ mode?: string }>(APP_SETTING_KEYS.bgConfig, {}).mode === "generated",
            });
            if (response.user_message_id != null) finishSubmission(character, clientRequestId, true);
        } catch (error) {
            const failed = chatApplication.getSnapshot().turns.find(turn => turn.client_request_id === clientRequestId);
            if (failed?.user_save_failed) finishSubmission(character, clientRequestId, false);
            reportRequestError(error, clientRequestId, origin);
        } finally {
            reconcileSubmission(character, clientRequestId);
            submittingRef.current = false;
        }
    }, [rememberSubmission, finishSubmission, reconcileSubmission, reportRequestError]);

    const voice = useChatVoice({ view, draft, interactionDisabled, recoveringDraft, submittingRef, sendDraft, reportError });

    useEffect(() => {
        const syncTextInputFocus = () => {
            const active = document.activeElement;
            const focused = active === textareaRef.current;
            setVisionTextInputFocused(focused).catch(error => {
                console.error("[ChatPanel] Failed to sync text input focus:", error);
            });
        };

        syncTextInputFocus();
        window.addEventListener("focusin", syncTextInputFocus);
        window.addEventListener("focusout", syncTextInputFocus);

        return () => {
            window.removeEventListener("focusin", syncTextInputFocus);
            window.removeEventListener("focusout", syncTextInputFocus);
            setVisionTextInputFocused(false).catch(() => { /* best effort */ });
        };
    }, []);

    const handleSend = async (event?: React.FormEvent) => {
        event?.preventDefault();
        if (interactionDisabled || recoveringDraft || submittingRef.current) return;
        const sendWithVision = readBooleanSetting(APP_SETTING_KEYS.visionEnabled, false);
        if (sendWithVision && attachments.isUploading) return;
        const images = sendWithVision ? [...pendingImages] : [];
        if (!input.trim() && !images.length) return;
        const camera = sendWithVision ? getLatestCameraFrame() : null;
        scroll.followNewMessages();
        try { await sendDraft(input, images, camera); }
        catch (error) { reportError(error); }
    };

    // ── Clear history ──────────────────────────────────────
    // AnimatePresence can keep the old button mounted during its exit.
    const clearTarget = useRef<ChatViewSnapshot | null>(null);
    const dismissClear = useCallback(() => {
        clearTarget.current = null;
        setShowClearConfirm(false);
    }, []);
    useLayoutEffect(dismissClear, [dismissClear, activeCharacterId, activeConversationId, view.generation,
        view.conversation_history_revision, isBusy, isStreaming]);
    const handleClearClick = () => {
        clearTarget.current = view;
        setShowClearConfirm(true);
    };
    const executeClear = async () => {
        const target = clearTarget.current;
        dismissClear();
        if (!target) return;
        try { await chatApplication.clear(target); } catch (error) { reportError(error); }
    };

    if (scroll.collapsed) {
        return (
            <div
                {...interactionProps}
                onClickCapture={blockDisabledInteraction}
                onPointerDownCapture={blockDisabledInteraction}
                onKeyDownCapture={blockDisabledInteraction}
                onFocusCapture={blockDisabledInteraction}
                className={clsx("flex flex-col items-start justify-start h-full pt-4 pl-4", interactionDisabled && "pointer-events-none opacity-60")}
            >
                <motion.button
                    initial={{ scale: 0.8, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    whileHover={{ scale: 1.1 }}
                    whileTap={{ scale: 0.9 }}
                    onClick={scroll.handleExpand}
                    data-onboarding-id="chat-open-button"
                    className={clsx(
                        "relative p-3 rounded-full",
                        "bg-[var(--color-bg-surface)] backdrop-blur-[var(--glass-blur)]",
                        "border border-[var(--color-border)]",
                        "text-[var(--color-text-secondary)] hover:text-[var(--color-accent)]",
                        "shadow-lg transition-colors"
                    )}
                    aria-label={t("chat.actions.open")}
                >
                    <MessageCircle size={20} strokeWidth={1.5} />
                    {/* Unread badge */}
                    {scroll.unreadCount > 0 && (
                        <motion.div
                            initial={{ scale: 0 }}
                            animate={{ scale: 1 }}
                            className="absolute -top-1 -right-1 w-5 h-5 rounded-full bg-[var(--color-accent)] text-black text-[10px] font-bold flex items-center justify-center shadow-[var(--glow-accent)]"
                        >
                            {scroll.unreadCount > 9 ? "9+" : scroll.unreadCount}
                        </motion.div>
                    )}
                </motion.button>
            </div>
        );
    }

    return (
        <motion.div
            {...interactionProps}
            onClickCapture={blockDisabledInteraction}
            onPointerDownCapture={blockDisabledInteraction}
            onKeyDownCapture={blockDisabledInteraction}
            onFocusCapture={blockDisabledInteraction}
            {...attachments.dropHandlers}
            initial={{ opacity: 0, x: -20 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ type: "spring", stiffness: 300, damping: 30 }}
            className={clsx(
                "flex flex-col h-full w-full",
                "bg-[var(--color-bg-surface)] backdrop-blur-[var(--glass-blur)]",
                "border border-[var(--color-border)] rounded-xl shadow-lg",
                "relative overflow-hidden",
                interactionDisabled && "pointer-events-none opacity-60"
            )}
        >
            {onWidthChange && (
                <ChatPanelResizeHandle
                    width={width}
                    minWidth={minWidth}
                    onWidthPreview={onWidthPreview}
                    onWidthChange={onWidthChange}
                />
            )}

            {/* 拖拽放置指示遮罩 */}
            <AnimatePresence>
                {attachments.isDraggingOver && (
                    <motion.div
                        key="chat-dropzone-overlay"
                        data-testid="chat-dropzone-overlay"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        className="absolute inset-0 z-40 bg-black/70 backdrop-blur-sm border-2 border-dashed border-[var(--color-accent)] rounded-xl flex flex-col items-center justify-center p-6 text-center pointer-events-none"
                    >
                        <div className="p-4 rounded-full bg-[var(--color-accent)]/20 text-[var(--color-accent)] mb-3">
                            <ImagePlus size={36} strokeWidth={1.5} className="animate-pulse" />
                        </div>
                        <p className="text-sm font-semibold text-white">
                            {t("chat.input.drop_image_title", "松开鼠标上传图片")}
                        </p>
                        <p className="text-xs text-[var(--color-text-muted)] mt-1">
                            {t("chat.input.drop_image_hint", "支持 PNG, JPG, WebP 格式 (单张最大 5MB)")}
                        </p>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* 大图预览 Lightbox */}
            <ImageLightbox
                imageUrl={previewImageUrl}
                onClose={() => setPreviewImageUrl(null)}
            />

            {/* Error toast */}
            <AnimatePresence>
                {error !== null && <ErrorToast message={error} onDismiss={dismissError} />}
            </AnimatePresence>
            {attachments.uploadError && error === null && !requestError &&
                <ErrorToast message={attachments.uploadError} onDismiss={attachments.dismissUploadError} />}
            {requestError && <ErrorToast key={requestError.requestId} message={requestError.message}
                requestId={requestError.requestId} onDismiss={dismissRequestError} />}

            {/* 对话历史侧边栏 */}
            <ConversationSidebar
                open={sidebarOpen}
                onClose={() => setSidebarOpen(false)}
                characterId={activeCharacterId}
                activeConversationId={activeConversationId}
                isSwitchingConversation={isSwitchingConversation}
                onStartEmptyConversation={handleStartEmptyConversation}
                onSelectConversation={handleConversationSelection}
            />

            {/* 清空会话二次确认模态窗 */}
            <AnimatePresence>
                {showClearConfirm && (
                    <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        className="absolute inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4"
                        onClick={dismissClear}
                    >
                        <motion.div
                            initial={{ scale: 0.9, opacity: 0 }}
                            animate={{ scale: 1, opacity: 1 }}
                            exit={{ scale: 0.9, opacity: 0 }}
                            onClick={(e) => e.stopPropagation()}
                            className="w-full max-w-[280px] bg-[var(--color-bg-secondary,#1e293b)] border border-[var(--color-border)] rounded-xl p-4 shadow-2xl space-y-3"
                        >
                            <div className="flex items-center gap-2 text-[var(--color-error,#ef4444)]">
                                <Trash2 size={18} />
                                <span className="font-semibold text-sm">
                                    {t("chat.actions.confirm_clear_title")}
                                </span>
                            </div>
                            <p className="text-xs text-[var(--color-text-muted)] leading-relaxed">
                                {t("chat.actions.confirm_clear")}
                            </p>
                            <div className="flex items-center justify-end gap-2 pt-1">
                                <button
                                    onClick={dismissClear}
                                    className="px-3 py-1.5 rounded-lg text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)] hover:bg-slate-700/50 transition-colors"
                                >
                                    {t("chat.actions.cancel")}
                                </button>
                                <button
                                    onClick={executeClear}
                                    className="px-3 py-1.5 rounded-lg text-xs font-medium bg-red-500/20 text-red-400 hover:bg-red-500/30 border border-red-500/30 transition-colors"
                                >
                                    {t("chat.actions.confirm_clear_button")}
                                </button>
                            </div>
                        </motion.div>
                    </motion.div>
                )}
            </AnimatePresence>

            <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
                <div className="flex items-center gap-2 min-w-0">
                    <div className={clsx(
                        "w-2 h-2 rounded-full flex-shrink-0",
                        isStreaming
                            ? "bg-amber-500 animate-pulse"
                            : "bg-[var(--color-accent)] shadow-[var(--glow-success)]"
                    )} />
                    <span className="font-heading text-sm font-semibold tracking-wider uppercase text-[var(--color-text-secondary)] flex-shrink-0">
                        {isStreaming ? t("chat.status.streaming") : t("chat.status.chat")}
                    </span>
                </div>
                <div className="flex items-center gap-1">
                    <motion.button
                        data-chat-history-toggle="true"
                        whileHover={{ scale: 1.1 }}
                        whileTap={{ scale: 0.95 }}
                        onClick={() => setSidebarOpen(prev => !prev)}
                        className={clsx(
                            "p-2 rounded-md transition-colors",
                            sidebarOpen
                                ? "text-[var(--color-accent)]"
                                : "text-[var(--color-text-muted)] hover:text-[var(--color-accent)]"
                        )}
                        aria-label={t("chat.history.title")}
                        title={t("chat.history.title")}
                    >
                        <History size={14} strokeWidth={1.5} />
                    </motion.button>
                    <motion.button
                        whileHover={messageCount > 0 && !isBusy && !isStreaming ? { scale: 1.1 } : undefined}
                        whileTap={messageCount > 0 && !isBusy && !isStreaming ? { scale: 0.95 } : undefined}
                        onClick={handleClearClick}
                        disabled={messageCount === 0 || isBusy || isStreaming}
                        className={clsx(
                            "p-2 rounded-md transition-colors",
                            messageCount === 0 || isBusy || isStreaming
                                ? "text-[var(--color-text-muted)]/30 cursor-not-allowed"
                                : "text-[var(--color-text-muted)] hover:text-[var(--color-error)]"
                        )}
                        aria-label={t("chat.actions.clear")}
                        title={t("chat.actions.clear")}
                    >
                        <Trash2 size={14} strokeWidth={1.5} />
                    </motion.button>
                    <motion.button
                        whileHover={{ scale: 1.1 }}
                        whileTap={{ scale: 0.95 }}
                        onClick={scroll.handleCollapse}
                        className="p-2 rounded-md text-[var(--color-text-muted)] hover:text-[var(--color-accent)] transition-colors"
                        aria-label={t("chat.actions.collapse")}
                        title={t("chat.actions.collapse")}
                    >
                        <ChevronLeft size={14} strokeWidth={1.5} />
                    </motion.button>
                </div>
            </div>

            <ChatMessageList
                history={history}
                isBusy={isBusy}
                textareaRef={textareaRef}
                onPreviewImage={setPreviewImageUrl}
                reportError={reportError}
                reportRequestError={reportRequestError}
            />
            <ChatComposer
                textareaRef={textareaRef}
                draft={draft}
                attachments={attachments}
                voice={voice}
                scroll={scroll}
                recoveringDraft={recoveringDraft}
                isBusy={isBusy}
                isStreaming={isStreaming}
                isStopping={isStopping}
                onSend={handleSend}
                onStop={handleStopGeneration}
            />
        </motion.div>
    );
}
