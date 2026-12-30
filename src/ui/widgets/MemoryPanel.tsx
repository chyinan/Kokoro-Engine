import { SettingsSwitch } from "@/ui/widgets/settings/SettingsSwitch";
import { events } from "@/lib/generated/ipc";
import { useState, useEffect, useCallback, useId, useRef, useLayoutEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { clsx } from "clsx";
import { useTranslation } from "react-i18next";
import { moderationMessage } from "@/lib/moderation";
import { Trash2, Pencil, Check, X, Search, Brain, ChevronDown, List, Calendar, CalendarHeart, Share2, UserCircle, Moon } from "lucide-react";
import { inputClasses } from "../styles/settings-primitives";
import { Select } from "@/components/ui/select";
import { createEventSubscriptions } from "@/lib/event-subscriptions";
import {
    deleteMemory, getKokoroErrorMessage, getMemoryEnabled, listCharacters,
    listMemories, setMemoryEnabled, updateMemory,
    type CharacterRecord, type MemoryRecord,
} from "@/lib/kokoro-bridge";
import { AnniversaryList } from "./memory/AnniversaryList";
import { MemoryDreamView } from "./memory/MemoryDreamView";
import { MemoryTimeline } from "./memory/MemoryTimeline";
import { MemoryGraph } from "./memory/MemoryGraph";
import {
    restoreStructuredMemoryPrefix,
    splitStructuredMemoryContent,
    stripStructuredMemoryPrefix,
} from "./memory/memory-display-content";
import { getMemoryCharacterOptions } from "./memory/character-memory-selection";
import { SettingsSlider } from "./settings/SettingsSlider";

interface MemoryPanelProps {
    characterId: string;
}

type ViewMode = "list" | "timeline" | "graph" | "calendar" | "dream";

interface MemoryDraft {
    id: number;
    text: string;
    prefix: string | null;
    importance: number;
    originalImportance: number;
}

const PAGE_SIZE = 50;

export default function MemoryPanel({ characterId }: MemoryPanelProps) {
    const { t } = useTranslation();
    const importanceSliderId = useId();
    const [view, setView] = useState<ViewMode>("list");
    const [memories, setMemories] = useState<MemoryRecord[]>([]);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(false);
    const [searchQuery, setSearchQuery] = useState("");
    const [draft, setDraft] = useState<MemoryDraft | null>(null);
    const [pendingWrites, setPendingWrites] = useState<number[]>([]);
    const [writeError, setWriteError] = useState<string | null>(null);
    const [readError, setReadError] = useState<string | null>(null);
    const [deletingId, setDeletingId] = useState<number | null>(null);
    const memoryLimit = useRef(PAGE_SIZE);
    const memoryRequest = useRef(0);
    const [memoryEnabled, setMemoryEnabledState] = useState(true);
    const [togglingMemory, setTogglingMemory] = useState(true);
    const [toggleError, setToggleError] = useState<string | null>(null);
    const [characters, setCharacters] = useState<CharacterRecord[]>([]);
    const [selectedCharId, setSelectedCharId] = useState<string>(characterId);

    useLayoutEffect(() => {
        setSelectedCharId(characterId);
        let disposed = false;
        void listCharacters().then(all => {
            if (disposed) return;
            setCharacters(all);
            setSelectedCharId(current => all.some(character => character.id === current) ? current : all[0]?.id ?? "");
        }).catch(error => console.error("[MemoryPanel] Failed to load characters:", error));
        return () => { disposed = true; };
    }, [characterId]);

    useEffect(() => {
        let disposed = false;
        void getMemoryEnabled().then(enabled => {
            if (!disposed) setMemoryEnabledState(enabled);
        }).catch(error => {
            if (!disposed) setToggleError(getKokoroErrorMessage(error));
        }).finally(() => {
            if (!disposed) setTogglingMemory(false);
        });
        return () => { disposed = true; };
    }, []);

    const fetchMemories = useCallback(async (limit = memoryLimit.current) => {
        if (!selectedCharId) return;
        const request = ++memoryRequest.current;
        memoryLimit.current = limit;
        setLoading(true);
        try {
            // Refresh the visible prefix so edits, deletes and incoming memories
            // cannot shift offset pages into gaps or duplicate entries.
            const res = await listMemories(selectedCharId, limit, 0);
            if (request !== memoryRequest.current) return;
            setReadError(null);
            setMemories(res.memories);
            setTotal(res.total);
        } catch (e) {
            if (request !== memoryRequest.current) return;
            setReadError(getKokoroErrorMessage(e));
        } finally {
            if (request === memoryRequest.current) setLoading(false);
        }
    }, [selectedCharId]);

    const activeView = useRef<{ characterId: string; fetchMemories: typeof fetchMemories } | null>(null);
    useLayoutEffect(() => {
        activeView.current = { characterId: selectedCharId, fetchMemories };
        setMemories([]);
        setTotal(0);
        setLoading(false);
        setReadError(null);
        setWriteError(null);
        setSearchQuery("");
        setDraft(null);
        setDeletingId(null);
        memoryLimit.current = PAGE_SIZE;
        return () => {
            memoryRequest.current++;
            activeView.current = null;
        };
    }, [selectedCharId, fetchMemories]);

    useEffect(() => { void fetchMemories(); }, [fetchMemories]);

    useEffect(() => {
        const subscriptions = createEventSubscriptions();
        subscriptions.listen(events.memoryUpdated.listen, event => {
            const current = activeView.current;
            if (current && (!event.payload || event.payload === current.characterId)) {
                void current.fetchMemories();
            }
        });
        return subscriptions.dispose;
    }, []);

    const query = searchQuery.trim().toLowerCase();
    const filtered = query
        ? memories.filter(m => stripStructuredMemoryPrefix(m.content).toLowerCase().includes(query))
        : memories;
    const hasMore = memories.length < total;

    const startEdit = (memory: MemoryRecord) => {
        const { text, prefix } = splitStructuredMemoryContent(memory.content);
        const importance = memory.base_importance ?? 0;
        setDraft({ id: memory.id, text, prefix, importance, originalImportance: importance });
    };

    const writeMemory = async (action: "save" | "delete", id: number) => {
        if (pendingWrites.includes(id)) return;
        const origin = activeView.current;
        setPendingWrites(ids => [...ids, id]);
        setWriteError(null);
        try {
            if (action === "save") {
                if (draft?.id !== id) return;
                await updateMemory(
                    selectedCharId, id, restoreStructuredMemoryPrefix(draft.prefix, draft.text),
                    draft.importance === draft.originalImportance ? null : draft.importance,
                );
                // Edits made after the click still belong to the user.
                setDraft(current => current === draft ? null : current);
            } else {
                await deleteMemory(selectedCharId, id);
                if (activeView.current === origin) setDeletingId(current => current === id ? null : current);
            }
            const current = activeView.current;
            if (current?.characterId === selectedCharId) await current.fetchMemories();
        } catch (error) {
            if (activeView.current === origin) setWriteError(moderationMessage(error, t) ?? getKokoroErrorMessage(error));
        } finally {
            setPendingWrites(ids => ids.filter(other => other !== id));
        }
    };

    const handleToggleMemory = async () => {
        const next = !memoryEnabled;
        setTogglingMemory(true);
        setToggleError(null);
        try {
            await setMemoryEnabled(next);
            setMemoryEnabledState(next);
        } catch (error) {
            setToggleError(getKokoroErrorMessage(error));
        } finally {
            setTogglingMemory(false);
        }
    };

    const getTimeAgo = (ts: number) => {
        const now = Date.now() / 1000;
        const diff = now - ts;
        if (diff < 60) return t("settings.memory.time.just_now");
        if (diff < 3600) return t("settings.memory.time.minutes_ago", { count: Math.floor(diff / 60) });
        if (diff < 86400) return t("settings.memory.time.hours_ago", { count: Math.floor(diff / 3600) });
        if (diff < 604800) return t("settings.memory.time.days_ago", { count: Math.floor(diff / 86400) });
        return new Date(ts * 1000).toLocaleDateString();
    };

    const getImportanceLabel = (v: number) => {
        if (v >= 0.7) return t("settings.memory.importance.high");
        if (v >= 0.4) return t("settings.memory.importance.med");
        return t("settings.memory.importance.low");
    };

    const getImportanceColor = (v: number) => {
        if (v >= 0.7) return "text-red-400 bg-red-500/15 border-red-500/30";
        if (v >= 0.4) return "text-amber-400 bg-amber-500/15 border-amber-500/30";
        return "text-[var(--color-accent)] bg-[var(--color-accent)]/15 border-[var(--color-accent)]/30";
    };

    return (
        <div className="space-y-4 flex flex-col">
            {/* Header & Character Selector */}
            <div className="flex flex-col gap-4 shrink-0">
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                        <Brain
                            size={16}
                            className="text-[var(--color-accent)]"
                        />
                        <span className="text-xs font-heading font-bold uppercase tracking-wider text-[var(--color-text-muted)]">
                            {t("settings.memory.title")}
                        </span>
                    </div>
                    <span className="text-[10px] font-mono text-[var(--color-text-muted)]">
                        {t("settings.memory.count", { count: total })}
                    </span>
                </div>
                <div className="settings-section">
                    <div className="flex items-center justify-between gap-4">
                        <div className="min-w-0 flex-1 space-y-1">
                            <div className="text-sm font-heading font-semibold text-[var(--color-text-primary)]">
                                {t("settings.memory.toggle.label")}
                            </div>
                            <p className="text-xs text-[var(--color-text-muted)] leading-relaxed">
                                {t("settings.memory.toggle.desc")}
                            </p>
                        </div>
                        <SettingsSwitch checked={memoryEnabled} label={t("settings.memory.toggle.label")} onClick={handleToggleMemory}
                            disabled={togglingMemory} />
                    </div>
                    {toggleError && <p role="alert" className="mt-2 text-xs text-red-300">{toggleError}</p>}
                    {!memoryEnabled && (
                        <div className="mt-3 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                            {t("settings.memory.toggle.disabled_hint")}
                        </div>
                    )}
                </div>

                {/* Character Selector */}
                {characters.length > 0 && (
                    <div className="relative">
                        <UserCircle
                            size={14}
                            className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)] z-10 pointer-events-none"
                        />
                        <Select
                            value={selectedCharId}
                            onChange={setSelectedCharId}
                            options={getMemoryCharacterOptions(
                                characters,
                                characterId,
                                t("settings.memory.active_char"),
                            )}
                            className="[&>button]:pl-9"
                        />
                    </div>
                )}

                <div className="grid grid-cols-2 sm:grid-cols-5 bg-black/20 rounded-lg p-1 gap-1 border border-white/5">
                    {[
                        { id: "list", label: t("settings.memory.tabs.list"), icon: List },
                        { id: "timeline", label: t("settings.memory.tabs.timeline"), icon: Calendar },
                        { id: "graph", label: t("settings.memory.tabs.graph"), icon: Share2 },
                        { id: "calendar", label: t("companions.anniversaries"), icon: CalendarHeart },
                        { id: "dream", label: t("settings.memory.tabs.dream"), icon: Moon },
                    ].map(tab => (
                        <button
                            key={tab.id}
                            type="button"
                            aria-pressed={view === tab.id}
                            onClick={() => setView(tab.id as ViewMode)}
                            className={clsx(
                                "flex-1 flex items-center justify-center gap-2 py-1.5 rounded text-xs transition-colors",
                                view === tab.id
                                    ? "bg-[var(--color-accent)]/20 text-[var(--color-accent)] font-medium"
                                    : "text-[var(--color-text-muted)] hover:bg-white/5 hover:text-slate-200"
                            )}
                        >
                            <tab.icon size={12} />
                            {tab.label}
                        </button>
                    ))}
                </div>

                {/* Search */}
                {view !== "dream" && view !== "calendar" && (
                    <div className="relative">
                        <Search
                            size={14}
                            className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)]"
                        />
                        <input
                            type="text"
                            aria-label={t("settings.memory.search.placeholder")}
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            placeholder={t("settings.memory.search.placeholder")}
                            className={clsx(inputClasses, "pl-9 py-2")}
                        />
                    </div>
                )}
            </div>

            {/* Content Area */}
            <div className="flex-1 overflow-y-auto min-h-0 relative scrollable pr-1">
                <MemoryDreamView
                    active={view === "dream"}
                    characterId={selectedCharId}
                    memoryEnabled={memoryEnabled}
                    refreshMemories={fetchMemories}
                    getTimeAgo={getTimeAgo}
                />
                {view !== "dream" && view !== "calendar" && (readError || writeError) && (
                    <div role="alert" className="mb-3 text-xs text-red-300">
                        {writeError ?? readError}
                        {readError && (
                            <button type="button" disabled={loading} onClick={() => void fetchMemories()} className="ml-3 underline">
                                {t("common.actions.refresh")}
                            </button>
                        )}
                    </div>
                )}
                {view === "calendar" ? <AnniversaryList key={selectedCharId} characterId={selectedCharId} /> : view === "dream" || (readError && !memories.length) ? null : loading && memories.length === 0 ? (
                    <div className="absolute inset-0 flex items-center justify-center">
                        <div className="text-[var(--color-text-muted)] text-sm animate-pulse">{t("settings.memory.loading")}</div>
                    </div>
                ) : !filtered.length && query && hasMore ? null : filtered.length === 0 ? (
                    <div className="text-center py-12">
                        <Brain
                            size={32}
                            className="mx-auto mb-3 text-[var(--color-text-muted)] opacity-30"
                        />
                        <p className="text-sm text-[var(--color-text-muted)]">
                            {searchQuery
                                ? t("settings.memory.empty.search")
                                : t("settings.memory.empty.all")}
                        </p>
                    </div>
                ) : view === "timeline" ? (
                    <MemoryTimeline
                        memories={filtered}
                        onSelect={(mem) => {
                            setView("list");
                            setSearchQuery(stripStructuredMemoryPrefix(mem.content).substring(0, 20));
                        }}
                    />
                ) : view === "graph" ? (
                    <MemoryGraph
                        memories={filtered}
                        onSelectKeyword={(kw) => {
                            setSearchQuery(kw);
                            setView("list");
                        }}
                    />
                ) : (
                    /* LIST VIEW */
                    <div className="space-y-2 pb-4">
                        <AnimatePresence key={selectedCharId} mode="popLayout">
                            {filtered.map((mem) => (
                                <motion.div
                                    key={mem.id}
                                    layout
                                    initial={{ opacity: 0, y: 8 }}
                                    animate={{ opacity: 1, y: 0 }}
                                    exit={{ opacity: 0, scale: 0.95 }}
                                    className={clsx(
                                        "group rounded-lg border p-3 transition-all",
                                        draft?.id === mem.id
                                            ? "border-[var(--color-accent)] bg-[var(--color-accent)]/5"
                                            : "border-[var(--color-border)] bg-black/20 hover:border-[var(--color-border-hover)]"
                                    )}
                                >
                                    {draft?.id === mem.id ? (
                                        /* ── Edit Mode ── */
                                        <div className="space-y-3">
                                            <textarea
                                                value={draft.text}
                                                onChange={e => setDraft({ ...draft, text: e.target.value })}
                                                rows={3}
                                                className={clsx(
                                                    inputClasses,
                                                    "resize-none text-xs"
                                                )}
                                                autoFocus
                                            />
                                            <div className="flex items-center gap-3">
                                                <label htmlFor={importanceSliderId} className="text-[10px] font-heading uppercase tracking-wider text-[var(--color-text-muted)]">
                                                    {t("settings.memory.edit.importance")}
                                                </label>
                                                <SettingsSlider
                                                    id={importanceSliderId}
                                                    min={0}
                                                    max={1}
                                                    step={0.1}
                                                    value={draft.importance}
                                                    onChange={e => setDraft({ ...draft, importance: e.target.valueAsNumber })}
                                                    className="flex-1"
                                                />
                                                <span
                                                    className={clsx(
                                                        "settings-slider-value",
                                                        getImportanceColor(draft.importance)
                                                    )}
                                                >
                                                    {draft.importance.toFixed(1)}
                                                </span>
                                            </div>
                                            <div className="flex justify-end gap-2">
                                                <button
                                                    onClick={() => setDraft(null)}
                                                    title={t("common.actions.cancel")}
                                                    className="p-1.5 rounded hover:bg-white/5 text-[var(--color-text-muted)]"
                                                >
                                                    <X size={14} />
                                                </button>
                                                <button
                                                    onClick={() => writeMemory("save", mem.id)}
                                                    title={t("common.actions.save")}
                                                    disabled={pendingWrites.includes(mem.id)}
                                                    className="p-1.5 rounded hover:bg-[var(--color-accent)]/20 text-[var(--color-accent)]"
                                                >
                                                    <Check size={14} />
                                                </button>
                                            </div>
                                        </div>
                                    ) : deletingId === mem.id ? (
                                        /* ── Delete Confirm ── */
                                        <div className="flex items-center justify-between">
                                            <span className="text-xs text-red-400">
                                                {t("settings.memory.delete.confirm")}
                                            </span>
                                            <div className="flex gap-2">
                                                <button
                                                    onClick={() =>
                                                        setDeletingId(null)
                                                    }
                                                    className="px-2 py-1 text-[10px] rounded border border-[var(--color-border)] text-[var(--color-text-muted)] hover:bg-white/5"
                                                >
                                                    {t("common.actions.cancel")}
                                                </button>
                                                <button
                                                    onClick={() => writeMemory("delete", mem.id)}
                                                    disabled={pendingWrites.includes(mem.id)}
                                                    className="px-2 py-1 text-[10px] rounded border border-red-500/40 text-red-400 hover:bg-red-500/20"
                                                >
                                                    {t("common.actions.delete")}
                                                </button>
                                            </div>
                                        </div>
                                    ) : (
                                        /* ── View Mode ── */
                                        <div className="flex gap-3">
                                            <div className="flex-1 min-w-0">
                                                <p className="text-sm text-[var(--color-text-primary)] leading-relaxed break-words">
                                                    {stripStructuredMemoryPrefix(mem.content)}
                                                </p>
                                                <div className="flex items-center gap-2 mt-2">
                                                    <span
                                                        className={clsx(
                                                            "text-[9px] font-mono px-1.5 py-0.5 rounded border",
                                                            getImportanceColor(mem.importance ?? 0)
                                                        )}
                                                    >
                                                        {getImportanceLabel(mem.importance ?? 0)}
                                                    </span>
                                                    <span className="text-[10px] text-[var(--color-text-muted)]">
                                                        {getTimeAgo(mem.created_at)}
                                                    </span>
                                                </div>
                                            </div>
                                            <div className="flex flex-col gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                                                <button
                                                    onClick={() => startEdit(mem)}
                                                    className="p-1 rounded hover:bg-white/10 text-[var(--color-text-muted)] hover:text-[var(--color-accent)]"
                                                    title={t("common.actions.edit")}
                                                >
                                                    <Pencil size={12} />
                                                </button>
                                                <button
                                                    onClick={() =>
                                                        setDeletingId(mem.id)
                                                    }
                                                    className="p-1 rounded hover:bg-red-500/20 text-[var(--color-text-muted)] hover:text-red-400"
                                                    title={t("common.actions.delete")}
                                                >
                                                    <Trash2 size={12} />
                                                </button>
                                            </div>
                                        </div>
                                    )}
                                </motion.div>
                            ))}
                        </AnimatePresence>
                    </div>
                )}
                {view !== "dream" && view !== "calendar" && hasMore && (
                    <button
                        disabled={loading}
                        onClick={() => void fetchMemories(memories.length + PAGE_SIZE)}
                        className="w-full py-2 text-xs text-[var(--color-text-muted)] hover:text-[var(--color-accent)] transition-colors flex items-center justify-center gap-1"
                    >
                        <ChevronDown size={12} />
                        {t("settings.memory.load_more")}
                    </button>
                )}
            </div>
        </div>
    );
}
