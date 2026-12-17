// pattern: Imperative Shell

import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { clsx } from "clsx";
import { Plus, Trash2, History, X, Check, Pencil, Pin } from "lucide-react";
import { 
    listConversations, 
    renameConversation, 
    updateConversationState,
    getConversationDisplayTitle, 
    hasPinnedConversationState 
} from "../../lib/kokoro-bridge";
import type { Conversation } from "../../lib/kokoro-bridge";
import { chatApplication } from "../../lib/chat/application";
import { useTranslation } from "react-i18next";
import { moderationMessage } from "@/lib/moderation";

type ConversationSidebarProps = {
    open: boolean;
    onClose: () => void;
    characterId: string;
    activeConversationId: string | null;
    isSwitchingConversation?: boolean;
    onStartEmptyConversation: () => void | boolean | Promise<void | boolean>;
    onSelectConversation: (conversationId: string | null) => Promise<void>;
};

export default function ConversationSidebar({
    open,
    onClose,
    characterId,
    activeConversationId,
    isSwitchingConversation = false,
    onStartEmptyConversation,
    onSelectConversation,
}: ConversationSidebarProps) {
    const { t } = useTranslation();
    const [conversations, setConversations] = useState<Conversation[]>([]);
    const [listStatus, setListStatus] = useState<"loading" | "ready" | "failed">("loading");
    const [isCreating, setIsCreating] = useState(false);
    const isActionBlocked = isCreating || isSwitchingConversation;
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editTitle, setEditTitle] = useState("");
    const [renameNotice, setRenameNotice] = useState<string | null>(null);
    const [renaming, setRenaming] = useState(false);
    const pinPending = useRef(new Set<string>());
    const [pinning, setPinning] = useState<ReadonlySet<string>>(new Set());
    const [pinErrors, setPinErrors] = useState<ReadonlySet<string>>(new Set());
    const renamePending = useRef<symbol | null>(null);
    const editInputRef = useRef<HTMLInputElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const [deletingConv, setDeletingConv] = useState<Conversation | null>(null);
    const deletingConvRef = useRef<Conversation | null>(null);
    deletingConvRef.current = deletingConv;

    // 点击外部或按 Esc 键关闭侧边栏
    useEffect(() => {
        if (!open) return;

        const handlePointerDown = (event: MouseEvent | TouchEvent) => {
            if (
                containerRef.current !== null &&
                event.target instanceof Node &&
                !containerRef.current.contains(event.target)
            ) {
                const toggleBtn = (event.target as HTMLElement).closest?.("[data-chat-history-toggle]");
                if (toggleBtn) return;
                onClose();
            }
        };

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented && !event.repeat) {
                event.preventDefault();
                if (deletingConvRef.current !== null) {
                    setDeletingConv(null);
                    return;
                }
                onClose();
            }
        };

        document.addEventListener("mousedown", handlePointerDown);
        document.addEventListener("touchstart", handlePointerDown);
        window.addEventListener("keydown", handleKeyDown);
        return () => {
            document.removeEventListener("mousedown", handlePointerDown);
            document.removeEventListener("touchstart", handlePointerDown);
            window.removeEventListener("keydown", handleKeyDown);
        };
    }, [open, onClose]);

    // Reopening the same character is a new drawer, even during an exit animation.
    const drawer = useMemo(() => Symbol(), [characterId, open]);
    const activeDrawer = useRef<symbol | null>(null);
    const latestRead = useRef(0);
    const refresh = useCallback(async () => {
        if (activeDrawer.current !== drawer) return;
        const read = ++latestRead.current;
        setListStatus("loading");
        try {
            const list = await listConversations(characterId);
            if (activeDrawer.current !== drawer || read !== latestRead.current) return;
            setConversations(list);
            setListStatus("ready");
        } catch (err) {
            if (activeDrawer.current !== drawer || read !== latestRead.current) return;
            setListStatus("failed");
            console.error("[ConversationSidebar] Failed to list conversations:", err);
        }
    }, [characterId, drawer]);

    // 置顶优先排序：已固定的会话始终排在最前面，同级别按更新时间倒序
    const sortedConversations = useMemo(() => {
        return [...conversations].sort((a, b) => {
            const aPinned = hasPinnedConversationState(a.pinned_state) ? 1 : 0;
            const bPinned = hasPinnedConversationState(b.pinned_state) ? 1 : 0;
            if (aPinned !== bPinned) {
                return bPinned - aPinned;
            }
            return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
        });
    }, [conversations]);

    const handleTogglePin = async (e: React.MouseEvent, conv: Conversation) => {
        e.stopPropagation();
        if (activeDrawer.current !== drawer || pinPending.current.has(conv.id)) return;
        pinPending.current.add(conv.id);
        setPinning(new Set(pinPending.current));
        setPinErrors(current => {
            if (!current.has(conv.id)) return current;
            const next = new Set(current);
            next.delete(conv.id);
            return next;
        });
        const isCurrentlyPinned = hasPinnedConversationState(conv.pinned_state);
        const nextPinnedState = isCurrentlyPinned
            ? "{}"
            : JSON.stringify({ pinned: true, pinned_at: new Date().toISOString() });

        try {
            await updateConversationState(conv.id, { pinned_state: nextPinnedState });
            if (activeDrawer.current !== drawer) return;
            // Keep the confirmed state if a subsequent list read fails.
            setConversations(prev =>
                prev.map(c => (c.id === conv.id ? { ...c, pinned_state: nextPinnedState } : c))
            );
            void refresh();
        } catch (err) {
            console.error("[ConversationSidebar] Failed to toggle pin:", err);
            if (activeDrawer.current === drawer) setPinErrors(current => new Set([...current, conv.id]));
        } finally {
            if (activeDrawer.current === drawer) {
                pinPending.current.delete(conv.id);
                setPinning(new Set(pinPending.current));
            }
        }
    };

    useLayoutEffect(() => {
        activeDrawer.current = open ? drawer : null;
        setConversations([]);
        setDeletingConv(null);
        setEditingId(null);
        setEditTitle("");
        setRenameNotice(null);
        pinPending.current.clear();
        setPinning(new Set());
        setPinErrors(new Set());
        renamePending.current = null;
        setRenaming(false);
        setIsCreating(false);
        if (open) void refresh();
        return () => { activeDrawer.current = null; };
    }, [open, drawer, refresh]);

    useEffect(() => {
        if (editingId && editInputRef.current) {
            editInputRef.current.focus();
            editInputRef.current.select();
        }
    }, [editingId]);

    const handleCreate = async () => {
        if (isActionBlocked || activeDrawer.current !== drawer) return;
        setIsCreating(true);
        try {
            const result = await onStartEmptyConversation();
            if (result !== false && activeDrawer.current === drawer) {
                onClose();
            }
        } catch (err) {
            console.error("[ConversationSidebar] Failed to start empty conversation:", err);
        } finally {
            if (activeDrawer.current === drawer) setIsCreating(false);
        }
    };

    const handleDeleteClick = (e: React.MouseEvent, conv: Conversation) => {
        e.stopPropagation();
        if (activeDrawer.current !== drawer) return;
        setDeletingConv(conv);
    };

    const executeDelete = async () => {
        if (!deletingConv || activeDrawer.current !== drawer || deletingConvRef.current !== deletingConv) return;
        const id = deletingConv.id;
        setDeletingConv(null);
        try {
            await chatApplication.deleteConversation(id);
            await refresh();
        } catch (err) {
            console.error("[ConversationSidebar] Failed to delete conversation:", err);
        }
    };

    const handleRenameStart = (e: React.MouseEvent, conv: Conversation) => {
        e.stopPropagation();
        if (activeDrawer.current !== drawer || renamePending.current !== null) return;
        setRenameNotice(null);
        setEditingId(conv.id);
        setEditTitle(conv.title);
    };

    const handleRenameConfirm = async (id: string) => {
        if (editingId !== id || activeDrawer.current !== drawer || renamePending.current !== null) return;
        const trimmed = editTitle.trim();
        setRenameNotice(null);
        if (!trimmed) {
            setEditingId(null);
            return;
        }

        renamePending.current = drawer;
        setRenaming(true);
        try {
            await renameConversation(id, trimmed);
            if (activeDrawer.current !== drawer) return;
            setEditingId(null);
            void refresh();
        } catch (err) {
            const notice = moderationMessage(err, t);
            if (!notice) console.error("[ConversationSidebar] Failed to rename conversation:", err);
            if (activeDrawer.current !== drawer) return;
            if (notice) {
                setEditingId(null);
                setRenameNotice(notice);
            } else {
                // A normal write failure must not discard the draft.
                setRenameNotice(t("chat.history.rename_failed"));
            }
        } finally {
            if (activeDrawer.current === drawer && renamePending.current === drawer) {
                renamePending.current = null;
                setRenaming(false);
            }
        }
    };

    const handleRenameKeyDown = (e: React.KeyboardEvent, id: string) => {
        if (e.nativeEvent.isComposing || e.defaultPrevented || e.repeat) return;
        if (e.key === "Enter") {
            void handleRenameConfirm(id);
        } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation(); // Cancel the editor, not the drawer or an ancestor overlay.
            if (renamePending.current !== null) return;
            setRenameNotice(null);
            setEditingId(null);
        }
    };

    const handleLoad = async (id: string) => {
        if (editingId || isActionBlocked || activeDrawer.current !== drawer) return;
        if (id === activeConversationId) {
            onClose();
            return;
        }
        await onSelectConversation(id);
        if (activeDrawer.current === drawer) onClose();
    };

    const formatTime = (iso: string) => {
        try {
            const d = new Date(iso);
            const now = new Date();
            const isToday = d.toDateString() === now.toDateString();
            if (isToday) {
                return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
            }
            return d.toLocaleDateString([], { month: "numeric", day: "numeric" });
        } catch {
            return "";
        }
    };

    return (
        <AnimatePresence>
            {open && (
                <motion.div
                    key="conversation-sidebar-drawer"
                    ref={containerRef}
                    initial={{ x: -280, opacity: 0 }}
                    animate={{ x: 0, opacity: 1 }}
                    exit={{ x: -280, opacity: 0 }}
                    transition={{ type: "spring", stiffness: 300, damping: 30 }}
                    className={clsx(
                        "absolute inset-y-0 left-0 z-[100] w-[260px]",
                        "bg-[var(--color-bg-surface)] backdrop-blur-[var(--glass-blur)]",
                        "border-r border-[var(--color-border)]",
                        "flex flex-col shadow-xl"
                    )}
                >
                    {/* Header */}
                    <div className="flex items-center justify-between px-3 py-3 border-b border-[var(--color-border)]">
                        <div className="flex items-center gap-2">
                            <History size={14} strokeWidth={1.5} className="text-[var(--color-text-muted)]" />
                            <span className="text-xs font-semibold tracking-wider uppercase text-[var(--color-text-secondary)]">
                                {t("chat.history.title")}
                            </span>
                        </div>
                        <button
                            onClick={onClose}
                            className="p-1.5 rounded-md text-[var(--color-text-muted)] hover:text-[var(--color-accent)] transition-colors"
                        >
                            <X size={14} strokeWidth={1.5} />
                        </button>
                    </div>

                    {renameNotice && <p role="alert" className="px-3 pt-2 text-xs text-red-300">{renameNotice}</p>}
                    {/* New chat button */}
                    <div className="px-3 py-2">
                        <button
                            type="button"
                            onClick={handleCreate}
                            disabled={isActionBlocked}
                            title={isActionBlocked ? t("chat.history.creating", "正在创建新对话...") : undefined}
                            className={clsx(
                                "w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs",
                                "border border-dashed border-[var(--color-border)]",
                                "text-[var(--color-text-muted)] hover:text-[var(--color-accent)] hover:border-[var(--color-accent)]/50",
                                "transition-colors",
                                isActionBlocked
                                    ? "opacity-50 cursor-not-allowed"
                                    : "cursor-pointer"
                            )}
                        >
                            {isActionBlocked ? (
                                <span className="inline-block w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
                            ) : (
                                <Plus size={14} strokeWidth={1.5} />
                            )}
                            {isActionBlocked ? t("chat.history.creating", "正在创建新对话...") : t("chat.history.newChat")}
                        </button>
                    </div>

                    {/* Conversation list */}
                    <div className="flex-1 overflow-y-auto px-2 pb-2 space-y-1 scrollable">
                        {listStatus === "failed" && (
                            <div role="alert" className="text-center text-xs text-[var(--color-text-muted)] py-3">
                                <p>{t("chat.history.loadFailed")}</p>
                                <button type="button" className="mt-2 text-[var(--color-accent)] underline" onClick={() => void refresh()}>
                                    {t("chat.actions.retry_refresh")}
                                </button>
                            </div>
                        )}
                        {listStatus === "loading" && sortedConversations.length === 0 && (
                            <div role="status" className="text-center text-xs text-[var(--color-text-muted)] py-8">
                                {t("chat.history.loading")}
                            </div>
                        )}
                        {listStatus === "ready" && sortedConversations.length === 0 ? (
                            <div className="text-center text-xs text-[var(--color-text-muted)] py-8">
                                {t("chat.history.empty")}
                            </div>
                        ) : (
                            sortedConversations.map(conv => (
                                <div
                                    key={conv.id}
                                    onClick={() => handleLoad(conv.id)}
                                    className={clsx(
                                        "group flex items-center gap-2 px-3 py-2.5 rounded-lg cursor-pointer transition-colors",
                                        isActionBlocked ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                                        activeConversationId === conv.id
                                            ? "bg-[var(--color-accent)]/10 border border-[var(--color-accent)]/30"
                                            : "hover:bg-white/5 border border-transparent"
                                    )}
                                >
                                    <div className="flex-1 min-w-0">
                                        {editingId === conv.id ? (
                                             <div className="flex items-center gap-1">
                                                <input
                                                    ref={editInputRef}
                                                    value={editTitle}
                                                    readOnly={renaming}
                                                    onChange={e => setEditTitle(e.target.value)}
                                                    onKeyDown={e => handleRenameKeyDown(e, conv.id)}
                                                    onBlur={() => handleRenameConfirm(conv.id)}
                                                    className="flex-1 bg-black/40 border border-[var(--color-border)] text-xs text-[var(--color-text-primary)] rounded px-1.5 py-0.5 focus:outline-none focus:border-[var(--color-accent)]"
                                                    onClick={e => e.stopPropagation()}
                                                />
                                                <button
                                                    type="button"
                                                    aria-label={t("common.actions.save")}
                                                    disabled={renaming}
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        void handleRenameConfirm(conv.id);
                                                    }}
                                                    className="p-1 text-[var(--color-accent)] hover:opacity-80"
                                                >
                                                    <Check size={12} strokeWidth={2} />
                                                </button>
                                            </div>
                                        ) : (
                                            <>
                                                <div className="text-xs text-[var(--color-text-primary)] truncate">
                                                    {getConversationDisplayTitle(conv)}
                                                </div>
                                                <div className="mt-0.5 flex items-center gap-1 text-[10px] text-[var(--color-text-muted)]">
                                                    <span>{formatTime(conv.updated_at)}</span>
                                                    {conv.topic.trim() && (
                                                        <span className="truncate max-w-[110px]">· {conv.topic}</span>
                                                    )}
                                                    {hasPinnedConversationState(conv.pinned_state) && (
                                                        <span className="inline-flex items-center gap-0.5 text-[var(--color-accent)] font-medium">
                                                            <Pin size={9} strokeWidth={1.5} className="fill-current" />
                                                            {t("chat.history.pinned")}
                                                        </span>
                                                    )}
                                                </div>
                                                {pinErrors.has(conv.id) && (
                                                    <p role="alert" className="mt-1 text-xs text-red-300">{t("chat.history.pin_failed")}</p>
                                                )}
                                            </>
                                        )}
                                    </div>
                                    {editingId !== conv.id && (
                                        <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
                                            <button
                                                disabled={isActionBlocked || pinning.has(conv.id)}
                                                onClick={(e) => handleTogglePin(e, conv)}
                                                className={clsx(
                                                    "p-1 rounded transition-colors",
                                                    hasPinnedConversationState(conv.pinned_state)
                                                        ? "text-[var(--color-accent)] hover:text-[var(--color-text-muted)]"
                                                        : "text-[var(--color-text-muted)] hover:text-[var(--color-accent)]",
                                                    isActionBlocked && "cursor-not-allowed opacity-50"
                                                )}
                                                title={hasPinnedConversationState(conv.pinned_state) ? t("chat.history.unpin") : t("chat.history.pin")}
                                            >
                                                <Pin size={12} strokeWidth={1.5} className={hasPinnedConversationState(conv.pinned_state) ? "fill-current" : ""} />
                                            </button>
                                            <button
                                                disabled={isActionBlocked || renaming}
                                                onClick={(e) => handleRenameStart(e, conv)}
                                                className={clsx(
                                                    "p-1 rounded text-[var(--color-text-muted)] hover:text-[var(--color-accent)] transition-colors",
                                                    isActionBlocked && "cursor-not-allowed opacity-50"
                                                )}
                                                title={t("chat.history.rename")}
                                            >
                                                <Pencil size={12} strokeWidth={1.5} />
                                            </button>
                                            <button
                                                disabled={isActionBlocked}
                                                onClick={(e) => handleDeleteClick(e, conv)}
                                                className={clsx(
                                                    "p-1 rounded text-[var(--color-text-muted)] hover:text-[var(--color-error)] transition-colors",
                                                    isActionBlocked && "cursor-not-allowed opacity-50"
                                                )}
                                                title={t("chat.history.delete")}
                                            >
                                                <Trash2 size={12} strokeWidth={1.5} />
                                            </button>
                                        </div>
                                    )}
                                </div>
                            ))
                        )}
                    </div>

                    {/* 删除会话二次确认模态窗 */}
                    <AnimatePresence>
                        {deletingConv && (
                            <motion.div
                                key="conversation-delete-confirm-modal"
                                data-testid="conversation-delete-confirm-modal"
                                initial={{ opacity: 0 }}
                                animate={{ opacity: 1 }}
                                exit={{ opacity: 0 }}
                                className="absolute inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-3"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    setDeletingConv(null);
                                }}
                            >
                                <motion.div
                                    initial={{ scale: 0.9, opacity: 0 }}
                                    animate={{ scale: 1, opacity: 1 }}
                                    exit={{ scale: 0.9, opacity: 0 }}
                                    onClick={(e) => e.stopPropagation()}
                                    className="w-full max-w-[260px] bg-[var(--color-bg-secondary,#1e293b)] border border-[var(--color-border)] rounded-xl p-4 shadow-2xl space-y-3"
                                >
                                    <div className="flex items-center gap-2 text-[var(--color-error,#ef4444)]">
                                        <Trash2 size={16} strokeWidth={2} />
                                        <span className="font-semibold text-sm">
                                            {t("chat.history.delete")}
                                        </span>
                                    </div>
                                    <div className="space-y-1">
                                        <p className="text-xs text-[var(--color-text-primary)] font-medium truncate" title={getConversationDisplayTitle(deletingConv)}>
                                            {getConversationDisplayTitle(deletingConv)}
                                        </p>
                                        <p className="text-xs text-[var(--color-text-muted)] leading-relaxed">
                                            {t("chat.history.confirmDelete")}
                                        </p>
                                    </div>
                                    <div className="flex items-center justify-end gap-2 pt-1">
                                        <button
                                            type="button"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                setDeletingConv(null);
                                            }}
                                            className="px-3 py-1.5 rounded-lg text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)] hover:bg-slate-700/50 transition-colors"
                                        >
                                            {t("chat.actions.cancel")}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                void executeDelete();
                                            }}
                                            className="px-3 py-1.5 rounded-lg text-xs font-medium bg-red-500/20 text-red-400 hover:bg-red-500/30 border border-red-500/30 transition-colors"
                                        >
                                            {t("chat.history.delete")}
                                        </button>
                                    </div>
                                </motion.div>
                            </motion.div>
                        )}
                    </AnimatePresence>
                </motion.div>
            )}
        </AnimatePresence>
    );
}
