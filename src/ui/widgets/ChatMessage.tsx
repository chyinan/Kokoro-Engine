import { providerErrorText } from "@/features/onboarding/connection-feedback";
import { useState, useRef, useCallback, memo, type FormEvent } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { clsx } from "clsx";
import { AlertCircle, Edit2, RefreshCw, Check, X, Languages, CornerDownLeft, ChevronDown, Wrench, Eye, Maximize2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { moderationMessage } from "@/lib/moderation";
import type { ToolTraceItem } from "../../lib/kokoro-bridge";
import type { EditMessageResult } from "../../lib/chat/application";
import { hasDistinctTranslation, type ChatPanelMessage } from "../../lib/chat/turn-state";
import { EditMessageDraft, type TextareaEdit } from "./chat/edit-message-draft";

export type ChatMessageEditResult = EditMessageResult | { status: "failed"; message: string };
type EditRefreshState = { scope: string; revision: number | null; status: "pending" | "failed" | "retrying" };

interface ChatMessageProps {
    message: ChatPanelMessage;
    index: number;
    isStreaming: boolean;
    isTranslationExpanded: boolean;
    onToggleTranslation: () => void;
    editScope?: string;
    historyRevision?: number | null;
    onEdit?: (newText: string) => Promise<ChatMessageEditResult>;
    onRetryEditRefresh?: () => Promise<boolean>;
    onRegenerate?: () => void;
    onRetryPersistence?: () => Promise<void>;
    onContinueFrom?: () => void;
    onApproveTool: (tool: ToolTraceItem) => void;
    onRejectTool: (tool: ToolTraceItem) => void;
    onPreviewImage?: (url: string) => void;
}

function canResolvePendingTool(tool: ToolTraceItem): boolean {
    return tool.denyKind === "pending_approval"
        && tool.approvalStatus === "requested"
        && typeof tool.approvalRequestId === "string"
        && tool.approvalRequestId.length > 0;
}

type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

function getToolStatusLabel(tool: ToolTraceItem, t: TranslateFn): string {
    if (tool.approvalStatus === "approved") {
        return t("chat.tools.status.approved", { defaultValue: "Approved" });
    }
    if (tool.approvalStatus === "rejected") {
        return t("chat.tools.status.rejected", { defaultValue: "Rejected" });
    }
    if (tool.denyKind) {
        const entry = toolStatusLabel[tool.denyKind];
        return t(entry.key, { defaultValue: entry.defaultValue });
    }
    return t("chat.tools.status.allowed", { defaultValue: "Allowed" });
}

function getToolStatusClassName(tool: ToolTraceItem): string {
    if (tool.approvalStatus === "approved") {
        return "bg-emerald-500/15 text-emerald-300";
    }
    if (tool.approvalStatus === "rejected") {
        return "bg-rose-500/15 text-rose-300";
    }
    if (tool.denyKind === "pending_approval") {
        return "bg-amber-500/15 text-amber-300";
    }
    if (tool.denyKind === "fail_closed") {
        return "bg-red-500/15 text-red-300";
    }
    if (tool.denyKind === "policy_denied") {
        return "bg-orange-500/15 text-orange-300";
    }
    if (tool.denyKind === "hook_denied") {
        return "bg-fuchsia-500/15 text-fuchsia-300";
    }
    if (tool.denyKind === "execution_error") {
        return "bg-red-500/15 text-red-300";
    }
    return "bg-emerald-500/15 text-emerald-300";
}

function renderToolDetail(tool: ToolTraceItem, t: TranslateFn): string {
    const blocked = tool.isError && moderationMessage(tool.text, t);
    if (blocked) return blocked;
    if (tool.approvalStatus === "requested") {
        return `${tool.text}\n${t("chat.tools.detail.waiting_approval", { defaultValue: "等待用户审批后继续。" })}`;
    }

    if (tool.text.startsWith("Cue triggered:")) {
        const cueName = tool.text.slice("Cue triggered:".length).trim();
        return t("chat.tools.result.cue_triggered", {
            cue: cueName,
            defaultValue: `Cue triggered: ${cueName}`,
        });
    }

    return tool.text;
}

function getToolPrimaryName(tool: ToolTraceItem): string {
    return tool.toolName || tool.tool;
}

function getToolIdentityLabel(tool: ToolTraceItem): string | null {
    return tool.toolId ?? null;
}

function getToolSourceLabel(tool: ToolTraceItem): string | null {
    if (!tool.source) {
        return null;
    }
    return tool.serverName ? `${tool.source} · ${tool.serverName}` : tool.source;
}

function getToolItemKey(tool: ToolTraceItem, idx: number): string {
    return [tool.toolId ?? tool.tool, tool.approvalRequestId ?? "none", tool.approvalStatus ?? "none", idx].join(":");
}

function isToolTextError(tool: ToolTraceItem): boolean {
    return tool.isError === true && tool.approvalStatus !== "approved";
}

function isToolActionDisabled(_isStreaming: boolean, tool: ToolTraceItem): boolean {
    return !canResolvePendingTool(tool);
}

function isPendingToolWaiting(tool: ToolTraceItem): boolean {
    return canResolvePendingTool(tool);
}

function isPendingApprovalTrace(tool: ToolTraceItem): boolean {
    return tool.denyKind === "pending_approval";
}

function formatContextTime(value: string | undefined): string | null {
    if (!value) return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function getContextPreview(text: string): string {
    const compact = text.replace(/\s+/g, " ").trim();
    if (compact.length <= 72) return compact;
    return `${compact.slice(0, 72)}…`;
}

function isToolSuccessful(tool: ToolTraceItem): boolean {
    return tool.isError !== true || tool.approvalStatus === "approved";
}

function getToolBorderClassName(tool: ToolTraceItem): string {
    return isToolSuccessful(tool) ? "border-slate-800/70" : "border-red-900/60";
}

function getToolTextClassName(tool: ToolTraceItem): string {
    return isToolTextError(tool) ? "text-red-300" : "";
}

const toolStatusLabel: Record<
    NonNullable<ToolTraceItem["denyKind"]>,
    { key: string; defaultValue: string }
> = {
    pending_approval: { key: "chat.tools.status.pending_approval", defaultValue: "Pending approval" },
    fail_closed: { key: "chat.tools.status.fail_closed", defaultValue: "Fail-closed" },
    policy_denied: { key: "chat.tools.status.policy_denied", defaultValue: "Policy denied" },
    hook_denied: { key: "chat.tools.status.hook_denied", defaultValue: "Hook denied" },
    execution_error: { key: "chat.tools.status.execution_error", defaultValue: "Error" },
};

export const ChatMessage = memo(function ChatMessage({
    message: msg,
    isStreaming,
    isTranslationExpanded,
    onToggleTranslation,
    editScope,
    historyRevision,
    onEdit,
    onRetryEditRefresh,
    onRegenerate,
    onRetryPersistence,
    onContinueFrom,
    onApproveTool,
    onRejectTool,
    onPreviewImage,
}: ChatMessageProps) {
    const { t } = useTranslation();
    const [editingScope, setEditingScope] = useState<string>();
    const [editingText, setEditingText] = useState("");
    const [savingDraft, setSavingDraft] = useState<EditMessageDraft>();
    const [editError, setEditError] = useState<string>();
    const [editRefresh, setEditRefresh] = useState<EditRefreshState>();
    const editDraft = useRef<EditMessageDraft | undefined>(undefined);
    const pendingSave = useRef<EditMessageDraft | undefined>(undefined);
    const beforeEdit = useRef<TextareaEdit | undefined>(undefined);
    const [toolsExpanded, setToolsExpanded] = useState(false);
    const [retryingSave, setRetryingSave] = useState(false);
    const isEditing = editScope !== undefined && editingScope === editScope;
    const savingEdit = savingDraft !== undefined && savingDraft === editDraft.current;
    const activeEditRefresh = editRefresh && editRefresh.scope === editScope && editRefresh.revision === historyRevision
        ? editRefresh
        : undefined;
    const announceError = msg.announceError ?? msg.isError;

    const attachEditor = useCallback((input: HTMLTextAreaElement | null) => {
        if (!input) return;
        const captureEdit = (event: InputEvent) => {
            beforeEdit.current = {
                value: input.value,
                start: input.selectionStart,
                end: input.selectionEnd,
                inputType: event.inputType,
            };
        };
        // Read the actual selection before the browser applies the edit.
        input.addEventListener("beforeinput", captureEdit);
        return () => {
            input.removeEventListener("beforeinput", captureEdit);
            beforeEdit.current = undefined;
        };
    }, []);

    const handleEditorInput = ({ currentTarget: input, nativeEvent }: FormEvent<HTMLTextAreaElement>) => {
        const event = nativeEvent as InputEvent;
        const before = beforeEdit.current;
        beforeEdit.current = undefined;
        editDraft.current?.input({
            value: input.value,
            start: input.selectionStart,
            end: input.selectionEnd,
            inputType: event.inputType ?? "",
            data: event.data,
        }, before);
        setEditingText(input.value);
    };

    const handleStartEdit = () => {
        setEditingScope(editScope);
        setEditError(undefined);
        setEditRefresh(undefined);
        const draft = new EditMessageDraft(msg.editText ?? msg.text);
        editDraft.current = draft;
        beforeEdit.current = undefined;
        setEditingText(draft.value);
    };

    const trackEditRefresh = (attempt: EditRefreshState, result: Promise<boolean>) => {
        setEditRefresh(attempt);
        void result.then(refreshed => {
            setEditRefresh(current => {
                if (current !== attempt) return current;
                return refreshed ? undefined : { ...attempt, status: "failed" };
            });
        });
    };

    const handleSaveEdit = async () => {
        const draft = editDraft.current;
        if (!editScope || !isEditing || pendingSave.current === draft || !draft?.value.trim() || !onEdit) return;
        pendingSave.current = draft;
        setSavingDraft(draft);
        setEditError(undefined);
        try {
            const result = await onEdit(draft.serialize());
            if (editDraft.current !== draft || result.status === "skipped") return;
            if (result.status === "failed") {
                setEditError(result.message);
                return;
            }
            if (result.refresh) {
                trackEditRefresh({ scope: editScope, revision: result.refresh.historyRevision, status: "pending" }, result.refresh.result);
            }
            editDraft.current = undefined;
            setEditingText("");
            setEditingScope(undefined);
        } finally {
            if (pendingSave.current === draft) {
                pendingSave.current = undefined;
                setSavingDraft(undefined);
            }
        }
    };

    const handleRetryEditRefresh = () => {
        if (activeEditRefresh?.status !== "failed" || !onRetryEditRefresh) return;
        trackEditRefresh({ ...activeEditRefresh, status: "retrying" }, onRetryEditRefresh());
    };

    const handleCancelEdit = () => {
        if (savingEdit) return;
        editDraft.current = undefined;
        setEditingScope(undefined);
        setEditingText("");
    };

    const [contextExpanded, setContextExpanded] = useState(false);
    const contextTime = formatContextTime(msg.capturedAt);

    if (msg.role === "context") {
        return (
            <motion.div
                initial={{ opacity: 0, y: 6, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={{ duration: 0.2 }}
                className={clsx(
                    "mx-auto max-w-[92%] rounded-md border border-slate-800/60 bg-slate-950/35",
                    "text-[11px] leading-relaxed text-slate-500 font-body"
                )}
            >
                <button
                    type="button"
                    onClick={() => setContextExpanded((expanded) => !expanded)}
                    className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[10px] uppercase tracking-wider text-slate-500/90"
                    aria-expanded={contextExpanded}
                >
                    <Eye size={11} strokeWidth={1.5} />
                    <span>屏幕上下文</span>
                    {contextTime && <span className="normal-case tracking-normal text-slate-600">{contextTime}</span>}
                    {msg.source && <span className="normal-case tracking-normal text-slate-600">· {msg.source}</span>}
                    <ChevronDown
                        size={12}
                        strokeWidth={1.5}
                        className={clsx(
                            "ml-auto transition-transform",
                            contextExpanded && "rotate-180"
                        )}
                    />
                </button>
                {contextExpanded ? (
                    <div className="border-t border-slate-800/60 px-2.5 py-2 whitespace-pre-wrap break-words text-slate-500/90">
                        {msg.isError ? providerErrorText(msg.text, t) : msg.text}
                    </div>
                ) : (
                    <div className="px-2.5 pb-1.5 text-slate-600">
                        {getContextPreview(msg.text)}
                    </div>
                )}
            </motion.div>
        );
    }

    return (
        <motion.div
            data-chat-message-id={msg.id}
            initial={{ opacity: 0, y: 10, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ duration: 0.3 }}
            className={clsx(
                "group relative max-w-[85%] p-3 rounded-lg text-sm leading-relaxed font-body",
                msg.role === "user"
                    ? "ml-auto bg-[var(--color-accent)]/10 border border-[var(--color-accent)]/30 text-[var(--color-accent)] rounded-tr-none"
                    : msg.role === "tool"
                        ? "mx-auto max-w-[92%] bg-slate-950/60 border border-slate-800/70 text-slate-400 rounded-md text-xs px-3 py-2"
                        : "mr-auto bg-slate-900/50 border border-slate-700/50 text-slate-300 rounded-tl-none"
            )}
        >
            {msg.images && msg.images.length > 0 && (
                <div className="flex flex-wrap gap-1.5 mb-2">
                    {msg.images.map((url, imgIdx) => (
                        <button
                            type="button"
                            key={imgIdx}
                            aria-label={t("chat.image.preview")}
                            onClick={() => onPreviewImage?.(url)}
                            className="relative group/img cursor-zoom-in overflow-hidden rounded-md border border-white/10"
                        >
                            <img
                                src={url}
                                alt="attached"
                                className="max-w-[180px] max-h-[120px] object-cover transition-transform duration-200 group-hover/img:scale-105"
                            />
                            <span className="absolute inset-0 bg-black/0 group-hover/img:bg-black/30 transition-colors flex items-center justify-center pointer-events-none">
                                <Maximize2 size={16} className="text-white opacity-0 group-hover/img:opacity-100 transition-opacity drop-shadow-md" />
                            </span>
                        </button>
                    ))}
                </div>
            )}

            {/* 编辑模式 */}
            {isEditing ? (
                <div className="space-y-2">
                    <textarea
                        ref={attachEditor}
                        value={editingText}
                        readOnly={savingEdit}
                        onInput={handleEditorInput}
                        className="w-full bg-black/40 border border-[var(--color-border)] text-[var(--color-text-primary)] rounded-md px-3 py-2 text-sm focus:outline-none focus:border-[var(--color-accent)] resize-none"
                        rows={3}
                        autoFocus
                        onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing) return;
                            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                                e.preventDefault();
                                void handleSaveEdit();
                            } else if (e.key === "Escape") {
                                handleCancelEdit();
                            }
                        }}
                    />
                    <div className="flex items-center gap-2">
                        <button
                            onClick={handleSaveEdit}
                            disabled={savingEdit}
                            className="p-1.5 rounded-md bg-[var(--color-accent)]/20 text-[var(--color-accent)] hover:bg-[var(--color-accent)]/30 transition-colors"
                            title={t("chat.actions.save")}
                        >
                            <Check size={14} />
                        </button>
                        <button
                            onClick={handleCancelEdit}
                            disabled={savingEdit}
                            className="p-1.5 rounded-md bg-slate-800/50 text-slate-400 hover:text-slate-300 transition-colors"
                            title={t("chat.actions.cancel")}
                        >
                            <X size={14} />
                        </button>
                    </div>
                    {editError && <div role="alert" className="break-words text-xs text-red-300">{moderationMessage(editError, t) ?? editError}</div>}
                </div>
            ) : (
                <>
                    <div key={announceError ? "alert" : "message"} role={announceError ? "alert" : undefined} className={clsx("whitespace-pre-wrap break-words", msg.isError && "text-red-300")}>
                        {msg.isError ? providerErrorText(msg.text, t) : msg.text}
                    </div>

                    {/* 错误消息的重试按钮 */}
                    {!isStreaming && msg.isError && onRegenerate && (
                        <div className="absolute top-2 right-2 flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                            <button
                                onClick={onRegenerate}
                                className="p-1.5 rounded-md bg-slate-800/90 backdrop-blur-sm text-red-400 hover:text-red-300 hover:bg-slate-700/90 transition-colors shadow-lg"
                                title={t("chat.actions.retry")}
                            >
                                <RefreshCw size={12} strokeWidth={1.5} />
                            </button>
                        </div>
                    )}

                    {/* 悬停显示的操作按钮 */}
                    {!isStreaming && !activeEditRefresh && !msg.isError && msg.role !== "tool" && onContinueFrom && (
                        <div className="absolute top-2 right-2 flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                            {/* 从这里继续按钮 */}
                            <button
                                onClick={onContinueFrom}
                                className="p-1.5 rounded-md bg-slate-800/90 backdrop-blur-sm text-slate-400 hover:text-[var(--color-accent)] hover:bg-slate-700/90 transition-colors shadow-lg"
                                title={t("chat.actions.continue_from")}
                            >
                                <CornerDownLeft size={12} strokeWidth={1.5} />
                            </button>

                            {/* 编辑按钮 */}
                            {onEdit && <button
                                onClick={handleStartEdit}
                                className="p-1.5 rounded-md bg-slate-800/90 backdrop-blur-sm text-slate-400 hover:text-[var(--color-accent)] hover:bg-slate-700/90 transition-colors shadow-lg"
                                title={t("chat.actions.edit")}
                            >
                                <Edit2 size={12} strokeWidth={1.5} />
                            </button>}

                            {/* 重新生成按钮（仅 kokoro 消息） */}
                            {msg.role === "kokoro" && onRegenerate && (
                                <button
                                    onClick={onRegenerate}
                                    className="p-1.5 rounded-md bg-slate-800/90 backdrop-blur-sm text-slate-400 hover:text-[var(--color-accent)] hover:bg-slate-700/90 transition-colors shadow-lg"
                                    title={t("chat.actions.regenerate")}
                                >
                                    <RefreshCw size={12} strokeWidth={1.5} />
                                </button>
                            )}
                        </div>
                    )}
                </>
            )}

            {activeEditRefresh && activeEditRefresh.status !== "pending" && (
                <div className="mt-2 text-xs text-amber-300">
                    <p role="alert">{t("chat.errors.edit_refresh_failed")}</p>
                    <button
                        type="button"
                        disabled={activeEditRefresh.status === "retrying"}
                        onClick={handleRetryEditRefresh}
                        className="mt-1 rounded-md border border-[var(--color-border)] px-2 py-1 hover:bg-slate-700/90 disabled:opacity-50"
                        title={t("chat.actions.retry_refresh")}
                    >
                        {t("chat.actions.retry_refresh")}
                    </button>
                </div>
            )}

            {!isEditing && msg.speechError && (
                <div role="alert" className="mt-2 flex items-start gap-1.5 text-xs text-red-300">
                    <AlertCircle size={12} className="mt-0.5 shrink-0" />
                    <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                        {moderationMessage(msg.speechError, t) ?? t("chat.speech_failed", { error: msg.speechError })}
                    </span>
                </div>
            )}

            {msg.unfinished && (
                <p className="mt-2 text-xs text-slate-400">{t("chat.reply_unfinished")}</p>
            )}
            {onRetryPersistence && (
                <button
                    type="button"
                    disabled={isStreaming || retryingSave}
                    onClick={async () => {
                        setRetryingSave(true);
                        try { await onRetryPersistence(); }
                        finally { setRetryingSave(false); }
                    }}
                    className="mt-2 rounded-md border border-[var(--color-border)] px-2 py-1 text-xs hover:bg-slate-700/90 disabled:opacity-50"
                >
                    {t("chat.retry_save")}
                </button>
            )}

            {!isEditing && msg.role === "kokoro" && msg.translationPending && !msg.translation && (
                <div className="mt-2 -mb-1 flex items-center gap-1 text-[10px] text-[var(--color-text-muted)]">
                    <Languages size={11} strokeWidth={1.5} />
                    {t("chat.translation.pending")}
                </div>
            )}

            {/* Translation toggle */}
            {!isEditing && msg.role === "kokoro" && hasDistinctTranslation(msg.text, msg.translation) && (
                <div className="mt-2 -mb-1">
                    <button
                        onClick={onToggleTranslation}
                        className="flex items-center gap-1 text-[10px] text-[var(--color-text-muted)] hover:text-[var(--color-accent)] transition-colors"
                    >
                        <Languages size={11} strokeWidth={1.5} />
                        {isTranslationExpanded ? t("chat.translation.hide") : t("chat.translation.show")}
                    </button>
                    <AnimatePresence>
                        {isTranslationExpanded && (
                            <motion.div
                                initial={{ height: 0, opacity: 0 }}
                                animate={{ height: "auto", opacity: 1 }}
                                exit={{ height: 0, opacity: 0 }}
                                transition={{ duration: 0.2 }}
                                className="overflow-hidden"
                            >
                                <div className="mt-1.5 pt-1.5 border-t border-slate-700/40 text-xs text-[var(--color-text-muted)] leading-relaxed whitespace-pre-wrap break-words">
                                    {msg.translation}
                                </div>
                            </motion.div>
                        )}
                    </AnimatePresence>
                </div>
            )}

            {!isEditing && msg.role === "kokoro" && msg.tools && msg.tools.length > 0 && (
                <div className="mt-2">
                    <button
                        onClick={() => setToolsExpanded(prev => !prev)}
                        className="flex items-center gap-1 text-[10px] text-[var(--color-text-muted)] hover:text-[var(--color-accent)] transition-colors"
                    >
                        <Wrench size={11} strokeWidth={1.5} />
                        {t("chat.tools.header", { count: msg.tools.length, defaultValue: `Tools (${msg.tools.length})` })}
                        <ChevronDown
                            size={11}
                            strokeWidth={1.5}
                            className={clsx("transition-transform", toolsExpanded && "rotate-180")}
                        />
                    </button>
                    <AnimatePresence initial={false}>
                        {toolsExpanded && (
                            <motion.div
                                initial={{ height: 0, opacity: 0 }}
                                animate={{ height: "auto", opacity: 1 }}
                                exit={{ height: 0, opacity: 0 }}
                                transition={{ duration: 0.2 }}
                                className="overflow-hidden"
                            >
                                <div className="mt-1.5 rounded-md border border-slate-700/40 bg-slate-950/40 px-2 py-2 text-[11px] text-slate-400 space-y-1">
                                    {msg.tools.map((tool, idx) => (
                                        <div
                                            key={getToolItemKey(tool, idx)}
                                            className={clsx("rounded border bg-slate-950/40 px-2 py-1.5", getToolBorderClassName(tool))}
                                        >
                                            <div className="mb-1 flex items-center justify-between gap-2 text-[10px]">
                                                <div className="flex items-center gap-2">
                                                    <span className={clsx(
                                                        "rounded px-1.5 py-0.5 font-medium",
                                                        getToolStatusClassName(tool)
                                                    )}>
                                                        {getToolStatusLabel(tool, t)}
                                                    </span>
                                                    <span className="text-slate-500">{getToolPrimaryName(tool)}</span>
                                                </div>
                                                {isPendingToolWaiting(tool) && (
                                                    <div className="flex items-center gap-1">
                                                        <button
                                                            type="button"
                                                            onClick={() => onApproveTool(tool)}
                                                            disabled={isToolActionDisabled(isStreaming, tool)}
                                                            className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-300 transition-colors hover:bg-emerald-500/25 disabled:cursor-not-allowed disabled:opacity-50"
                                                        >
                                                            {t("chat.tools.actions.approve", { defaultValue: "Approve" })}
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={() => onRejectTool(tool)}
                                                            disabled={isToolActionDisabled(isStreaming, tool)}
                                                            className="rounded bg-rose-500/15 px-1.5 py-0.5 text-rose-300 transition-colors hover:bg-rose-500/25 disabled:cursor-not-allowed disabled:opacity-50"
                                                        >
                                                            {t("chat.tools.actions.reject", { defaultValue: "Reject" })}
                                                        </button>
                                                    </div>
                                                )}
                                            </div>
                                            <div className="mb-1 space-y-0.5 text-[10px] text-slate-500">
                                                {getToolIdentityLabel(tool) && (
                                                    <div>{t("chat.tools.identity_label", { defaultValue: "ID" })}: {getToolIdentityLabel(tool)}</div>
                                                )}
                                                {getToolSourceLabel(tool) && (
                                                    <div>{t("chat.tools.source_label", { defaultValue: "Source" })}: {getToolSourceLabel(tool)}</div>
                                                )}
                                                {isPendingApprovalTrace(tool) && tool.approvalRequestId && (
                                                    <div>{t("chat.tools.request_label", { defaultValue: "Request" })}: {tool.approvalRequestId}</div>
                                                )}
                                            </div>
                                            <div className={clsx("whitespace-pre-wrap break-words", getToolTextClassName(tool))}>
                                                {renderToolDetail(tool, t)}
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </motion.div>
                        )}
                    </AnimatePresence>
                </div>
            )}
        </motion.div>
    );
});
