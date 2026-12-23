import { SettingsSwitch } from "@/ui/widgets/settings/SettingsSwitch";
import { useActionDialog } from "@/ui/widgets/ActionDialog";
import { useState, useEffect, useId, useLayoutEffect, useCallback, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { clsx } from "clsx";
import {
    Server, Plus, Trash2, RefreshCw, CheckCircle2, XCircle,
    Loader2, Wrench, AlertCircle, Copy, Power, ChevronDown, Search, SlidersHorizontal
} from "lucide-react";
import { useTranslation } from "react-i18next";
import {
    listMcpServers, addMcpServer, removeMcpServer, refreshMcpTools, reconnectMcpServer, toggleMcpServer,
    listActions, getToolSettings, saveToolSettings
} from "../../../lib/kokoro-bridge";
import type { ActionInfo, McpServerConfig, McpServerStatus, ToolSettings } from "../../../lib/kokoro-bridge";
import {
    buildSortedToolGroups,
    getToolBadgeClass,
    getToolDisplayDescription,
    getToolDisplayName,
    getToolEnabled,
    getToolGroupTitle,
    getToolPermissionBadgeClass,
    getToolPermissionLevelLabel,
    getToolRiskTagsLabel,
    getToolToggleTitle,
} from "./mcpToolDisplay";
import { parseMcpJson } from "@/lib/mcp-server-config";

// ── Example placeholder ─────────────────────────────────
const EXAMPLE_JSON = JSON.stringify({
    mcpServers: { "remote-server": { url: "https://example.com/mcp" } },
}, null, 2);

// ── Component ───────────────────────────────────────────

interface McpTabProps {
    initialServers?: McpServerStatus[];
    visionEnabled?: boolean;
    isActive?: boolean;
}

export default function McpTab({ initialServers, visionEnabled, isActive = false }: McpTabProps) {
    const { t } = useTranslation();
    const maxRoundsId = useId();
    const [search, setSearch] = useState("");
    const [source, setSource] = useState<"all" | "builtin" | "mcp">("all");
    const label = (key: string) => t("settings.mcp.panel." + key);
    const { ask, dialog } = useActionDialog();
    const hasInitialServers = initialServers !== undefined;
    const [servers, setServers] = useState<McpServerStatus[]>(initialServers ?? []);
    const [serverStatusUnavailable, setServerStatusUnavailable] = useState(false);
    const [loading, setLoading] = useState(!hasInitialServers);
    const [refreshing, setRefreshing] = useState(false);
    const [refreshFailed, setRefreshFailed] = useState(false);
    const [showAdd, setShowAdd] = useState(false);
    const [jsonInput, setJsonInput] = useState("");
    const [parseError, setParseError] = useState<string | null>(null);
    const [adding, setAdding] = useState(false);
    const [removingName, setRemovingName] = useState<string | null>(null);
    const removalInFlight = useRef(false);
    const latestServers = useRef(servers);
    useLayoutEffect(() => { latestServers.current = servers; }, [servers]);
    const [removeError, setRemoveError] = useState(false);
    const [successMsg, setSuccessMsg] = useState<string | null>(null);
    const [tools, setTools] = useState<ActionInfo[]>([]);
    const [toolListUnavailable, setToolListUnavailable] = useState(false);
    const [toolSettings, setToolSettings] = useState<ToolSettings>({
        max_tool_rounds: 10,
        enabled_tools: {},
        max_permission_level: "elevated",
        blocked_risk_tags: [],
    });
    const [savingToolSettings, setSavingToolSettings] = useState(false);
    const [settingsRead, setSettingsRead] = useState<"loading" | "ready" | "failed">("loading");
    const [failedSetting, setFailedSetting] = useState<string | null>(null);
    const settingsLocked = settingsRead !== "ready" || savingToolSettings;
    const writeRevision = useRef(0);
    const writing = useRef(false);
    const serverRead = useRef(0);
    const toolStateRead = useRef(0);

    const fetchServers = useCallback(async () => {
        const read = ++serverRead.current;
        try {
            const list = await listMcpServers();
            if (read === serverRead.current) {
                setServers(list);
                setServerStatusUnavailable(false);
            }
        } catch (e) {
            console.error("[McpTab] Failed to list servers:", e);
            if (read === serverRead.current) setServerStatusUnavailable(true);
        } finally {
            if (read === serverRead.current) setLoading(false);
        }
    }, []);

    const fetchToolState = useCallback(async () => {
        const read = ++toolStateRead.current;
        const revision = writeRevision.current;
        const [toolDirectory, settings] = await Promise.allSettled([
            listActions(),
            getToolSettings(),
        ]);
        if (read !== toolStateRead.current) return;
        setToolListUnavailable(toolDirectory.status === "rejected");
        if (toolDirectory.status === "fulfilled") {
            setTools(toolDirectory.value);
        } else {
            console.error("[McpTab] Failed to list tools:", toolDirectory.reason);
        }
        if (revision !== writeRevision.current || writing.current) return;
        setSettingsRead(settings.status === "fulfilled" ? "ready" : "failed");
        if (settings.status === "fulfilled") {
            setToolSettings(settings.value);
        } else {
            console.error("[McpTab] Failed to fetch tool settings:", settings.reason);
        }
    }, []);

    const reloadAll = useCallback(async () => {
        await Promise.all([fetchServers(), fetchToolState()]);
    }, [fetchServers, fetchToolState]);

    useEffect(() => {
        if (hasInitialServers) {
            setServers(initialServers ?? []);
            setLoading(false);
        }
        void reloadAll();
    }, [reloadAll, hasInitialServers, initialServers]);

    // Auto-poll while any server is in "connecting" state
    useEffect(() => {
        const hasConnecting = servers.some(s => s.status === "connecting");
        if (!hasConnecting) return;
        const interval = setInterval(() => {
            void reloadAll();
        }, 2000);
        return () => clearInterval(interval);
    }, [servers, reloadAll]);

    useEffect(() => {
        if (loading) return;
        void fetchToolState();
    }, [servers, loading, fetchToolState]);

    useEffect(() => {
        if (!isActive) return;
        void fetchToolState();
    }, [isActive, fetchToolState]);

    useEffect(() => {
        if (visionEnabled === undefined) return;
        void fetchToolState();
    }, [visionEnabled, fetchToolState]);

    // ── Add server(s) from JSON ──────────────────────────
    const handleAdd = async () => {
        setParseError(null);
        setSuccessMsg(null);

        let configs: McpServerConfig[];
        try {
            configs = parseMcpJson(jsonInput);
            if (configs.length === 0) {
                setParseError(t("settings.mcp.add_modal.placeholder_error"));
                return;
            }
        } catch (e) {
            setParseError(t("settings.mcp.add_modal.invalid_json", { error: typeof e === 'string' ? e : ((e as any)?.message ?? JSON.stringify(e)) }));
            return;
        }

        setAdding(true);
        try {
            for (const cfg of configs) {
                await addMcpServer(cfg);
            }
            setSuccessMsg(t("settings.mcp.add_modal.success", { count: configs.length, names: configs.map(c => c.name).join(", ") }));
            setJsonInput("");
            setShowAdd(false);
            await reloadAll();
        } catch (e) {
            setParseError(t("settings.mcp.add_modal.failed_add", { error: typeof e === 'string' ? e : ((e as any)?.message ?? JSON.stringify(e)) }));
        } finally {
            setAdding(false);
        }
    };

    // ── Remove server ────────────────────────────────────
    const handleRemove = async (name: string) => {
        if (removalInFlight.current || !latestServers.current.some(server => server.name === name)) return;
        removalInFlight.current = true;
        try {
            const result = await ask({
                title: t("settings.mcp.status.remove"),
                description: name,
                confirmLabel: t("settings.mcp.status.remove"),
                cancelLabel: t("common.actions.cancel"),
                danger: true,
            });
            if (result === null || !latestServers.current.some(server => server.name === name)) return;
            setRemoveError(false);
            setRemovingName(name);
            await removeMcpServer(name);
            await reloadAll();
        } catch (e) {
            console.error("[McpTab] Remove failed:", e);
            setRemoveError(true);
        } finally {
            removalInFlight.current = false;
            setRemovingName(null);
        }
    };

    // ── Reconnect server ─────────────────────────────────
    const handleReconnect = async (name: string) => {
        try {
            await reconnectMcpServer(name);
            await fetchServers(); // will now show "connecting" state
        } catch (e) {
            console.error("[McpTab] Reconnect failed:", e);
        }
    };

    // ── Toggle server enabled/disabled ────────────────────
    const handleToggle = async (name: string, currentEnabled: boolean) => {
        try {
            await toggleMcpServer(name, !currentEnabled);
            await reloadAll();
        } catch (e) {
            console.error("[McpTab] Toggle failed:", e);
        }
    };

    // ── Refresh tools ────────────────────────────────────
    const handleRefresh = async () => {
        setRefreshing(true);
        setRefreshFailed(false);
        try {
            await refreshMcpTools();
        } catch (e) {
            console.error("[McpTab] Refresh failed:", e);
            setRefreshFailed(true);
        } finally {
            // A failed discovery can still clear the server's tool catalog.
            await reloadAll();
            setRefreshing(false);
        }
    };

    const persistToolSettings = useCallback(async (next: ToolSettings, setting: string) => {
        if (writing.current) return;
        writing.current = true;
        setFailedSetting(null);
        setSavingToolSettings(true);
        try {
            await saveToolSettings(next);
            setToolSettings(next);
        } catch (e) {
            setFailedSetting(setting);
            console.error("[McpTab] Failed to save tool settings:", e);
        } finally {
            writing.current = false;
            writeRevision.current++;
            setSavingToolSettings(false);
        }
    }, []);

    const handleToolToggle = async (toolId: string, enabled: boolean) => {
        const next: ToolSettings = {
            ...toolSettings,
            enabled_tools: {
                ...toolSettings.enabled_tools,
                [toolId]: enabled,
            },
        };
        await persistToolSettings(next, toolId);
    };

    const handleMaxToolRoundsChange = async (value: string) => {
        const parsed = Number.parseInt(value, 10);
        const next: ToolSettings = {
            ...toolSettings,
            max_tool_rounds: Number.isFinite(parsed) ? Math.max(1, Math.min(20, parsed)) : 10,
        };
        await persistToolSettings(next, maxRoundsId);
    };

    // Dismiss success after 3s
    useEffect(() => {
        if (successMsg) {
            const t = setTimeout(() => setSuccessMsg(null), 3000);
            return () => clearTimeout(t);
        }
    }, [successMsg]);

    if (loading) {
        return (
            <div className="flex items-center justify-center py-12 text-[var(--color-text-muted)]">
                <Loader2 size={20} className="animate-spin mr-2" /> {t("settings.mcp.loading")}
            </div>
        );
    }

    const query = search.trim().toLowerCase();
    const groups = buildSortedToolGroups(tools.filter(tool =>
        (source === "all" || tool.source === source) &&
        (!query || [getToolDisplayName(tool, t), getToolDisplayDescription(tool, t), tool.id, tool.server_name]
            .some(value => value?.toLowerCase().includes(query)))
    ));
    const enabled = (tool: ActionInfo) => getToolEnabled(tool.id, toolSettings.enabled_tools);
    const count = (items: ActionInfo[]) => t("settings.mcp.panel.count", {
        enabled: items.filter(enabled).length, total: items.length,
    });

    return (
        <div className="settings-stack">
            {dialog}
            <section className="settings-section space-y-3">
            <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                    <Server size={16} strokeWidth={1.5} className="text-[var(--color-accent)]" />
                    <div>
                        <h3 className="settings-heading">{label("servers")}</h3>
                        <div className="text-xs text-[var(--color-text-muted)]">
                            {label("serverHelp")}
                        </div>
                    </div>
                </div>
                <div className="flex items-center gap-2">
                    <motion.button
                        whileTap={{ scale: 0.95 }}
                        onClick={handleRefresh}
                        disabled={refreshing}
                        className={clsx(
                            "p-2 rounded-lg transition-colors",
                            "text-[var(--color-text-muted)] hover:text-[var(--color-accent)]",
                            "border border-[var(--color-border)] hover:border-[var(--color-accent)]",
                            refreshing && "opacity-50 cursor-not-allowed"
                        )}
                        title={t("settings.mcp.refresh_tooltip")}
                        aria-label={t("settings.mcp.refresh_tooltip")}
                    >
                        <RefreshCw size={14} strokeWidth={1.5} className={refreshing ? "animate-spin" : ""} />
                    </motion.button>
                    <motion.button
                        whileTap={{ scale: 0.95 }}
                        onClick={() => setShowAdd(!showAdd)}
                        className={clsx(
                            "flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-heading font-semibold tracking-wider uppercase transition-colors",
                            showAdd
                                ? "bg-[var(--color-accent)] text-black"
                                : "border border-[var(--color-border)] text-[var(--color-text-secondary)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
                        )}
                    >
                        <Plus size={14} strokeWidth={1.5} />
                        {t("settings.mcp.add_button")}
                    </motion.button>
                </div>
            </div>

            {refreshFailed && (
                <p role="alert" className="flex items-center gap-2 text-xs text-[var(--color-error)]">
                    <AlertCircle size={14} aria-hidden="true" />
                    {t("settings.mcp.refresh_failed")}
                </p>
            )}

            {removeError && <p role="alert">{t("settings.workflow.actionFailed")}</p>}

            {/* Success message */}
            <AnimatePresence>
                {successMsg && (
                    <motion.div role="status"
                        initial={{ opacity: 0, y: -5 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0 }}
                        className="flex items-center gap-2 px-3 py-2 rounded-lg bg-[var(--color-accent)]/10 border border-[var(--color-accent)]/30 text-[var(--color-accent)] text-xs"
                    >
                        <CheckCircle2 size={14} /> {successMsg}
                    </motion.div>
                )}
            </AnimatePresence>

            {/* Server list */}
            {serverStatusUnavailable ? (
                <p role="status" className="text-xs text-[var(--color-text-muted)]">
                    {t("settings.mcp.server_status_unavailable")}
                </p>
            ) : servers.length === 0 ? (
                <div className="rounded-lg bg-[var(--color-bg-surface)] border border-[var(--color-border)] p-6 text-center">
                    <Server size={24} strokeWidth={1} className="mx-auto mb-2 text-[var(--color-text-muted)]" />
                    <p className="text-sm text-[var(--color-text-muted)]">
                        {t("settings.mcp.empty.title")}
                    </p>
                    <p
                        className="text-xs text-[var(--color-text-muted)] mt-1"
                        dangerouslySetInnerHTML={{ __html: t("settings.mcp.empty.desc") }}
                    />
                </div>
            ) : (
                <div className="space-y-2">
                    {servers.map((srv) => (
                        <motion.div
                            key={srv.name}
                            layout
                            initial={{ opacity: 0, y: 5 }}
                            animate={{ opacity: 1, y: 0 }}
                            className={clsx(
                                "flex items-center justify-between px-4 py-3 rounded-lg",
                                "bg-[var(--color-bg-surface)] border",
                                !srv.enabled
                                    ? "border-[var(--color-border)] opacity-50"
                                    : srv.status === "connected"
                                        ? "border-[var(--color-accent)]/30"
                                        : srv.status === "connecting"
                                            ? "border-amber-500/30"
                                            : "border-red-500/30"
                            )}
                        >
                            <div className="flex items-center gap-3 min-w-0">
                                {/* Status indicator */}
                                {!srv.enabled ? <Power size={16} className="text-[var(--settings-muted)]" /> : srv.status === "connected" ? (
                                    <CheckCircle2 size={16} className="text-[var(--color-accent)] flex-shrink-0" />
                                ) : srv.status === "connecting" ? (
                                    <Loader2 size={16} className="text-amber-400 animate-spin flex-shrink-0" />
                                ) : (
                                    <XCircle size={16} className="text-red-400 flex-shrink-0" />
                                )}
                                <div className="min-w-0">
                                    <div className="text-sm font-heading font-semibold text-[var(--color-text-primary)] truncate">
                                        {srv.name}
                                    </div>
                                    <div className="flex items-center gap-2 text-xs text-[var(--color-text-muted)]">
                                        {!srv.enabled ? <span>{label("off")}</span> : srv.status === "connected" ? (
                                            <>
                                                <span className="text-[var(--settings-accent)]">{label("connected")}</span>
                                                <span className="flex items-center gap-1">
                                                    <Wrench size={10} /> {t("settings.mcp.status.tools", { count: srv.tool_count })}
                                                </span>
                                                {srv.server_version && (
                                                    <span className="opacity-60">v{srv.server_version}</span>
                                                )}
                                            </>
                                        ) : srv.status === "connecting" ? (
                                            <span className="text-amber-400">{t("settings.mcp.status.connecting")}</span>
                                        ) : (
                                            <span className="text-red-400" title={srv.error || undefined}>
                                                {srv.error ? t("settings.mcp.status.error", { error: srv.error }) : t("settings.mcp.status.disconnected")}
                                            </span>
                                        )}
                                    </div>
                                </div>
                            </div>
                            <div className="flex items-center gap-1 flex-shrink-0">
                                <SettingsSwitch checked={srv.enabled}
                                    label={srv.name + " · " + label("servers")}
                                    title={t(srv.enabled ? "settings.mcp.status.toggle_off" : "settings.mcp.status.toggle_on")}
                                    onClick={() => void handleToggle(srv.name, srv.enabled)} />
                                {/* Retry button — visible when disconnected and enabled */}
                                {srv.status === "disconnected" && srv.enabled && (
                                    <motion.button
                                        whileTap={{ scale: 0.9 }}
                                        onClick={() => handleReconnect(srv.name)}
                                        className="p-2 rounded-md transition-colors text-[var(--color-text-muted)] hover:text-amber-400"
                                        title={t("settings.mcp.status.retry")}
                                    >
                                        <RefreshCw size={14} strokeWidth={1.5} />
                                    </motion.button>
                                )}
                                {/* Delete button */}
                                <motion.button
                                    whileTap={{ scale: 0.9 }}
                                    onClick={() => handleRemove(srv.name)}
                                    disabled={removingName !== null}
                                    className={clsx(
                                        "p-2 rounded-md transition-colors flex-shrink-0",
                                        "text-[var(--color-text-muted)] hover:text-red-400",
                                        removingName === srv.name && "opacity-50 cursor-not-allowed"
                                    )}
                                    title={t("settings.mcp.status.remove")}
                                >
                                    {removingName === srv.name ? (
                                        <Loader2 size={14} className="animate-spin" />
                                    ) : (
                                        <Trash2 size={14} strokeWidth={1.5} />
                                    )}
                                </motion.button>
                            </div>
                        </motion.div>
                    ))}
                </div>
            )}

            {/* Add server panel */}
            <AnimatePresence>
                {showAdd && (
                    <motion.div
                        initial={{ opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: "auto" }}
                        exit={{ opacity: 0, height: 0 }}
                        className="overflow-hidden"
                    >
                        <div className="space-y-3 rounded-lg bg-[var(--color-bg-surface)] border border-[var(--color-border)] p-4">
                            <div className="flex items-center gap-2 text-sm text-[var(--color-text-primary)] font-heading font-semibold">
                                <Plus size={14} /> {t("settings.mcp.add_modal.title")}
                            </div>

                            <p
                                className="text-xs text-[var(--color-text-muted)] leading-relaxed"
                                dangerouslySetInnerHTML={{ __html: t("settings.mcp.add_modal.desc") }}
                            />

                            <textarea
                                value={jsonInput}
                                onChange={(e) => {
                                    setJsonInput(e.target.value);
                                    setParseError(null);
                                }}
                                placeholder={EXAMPLE_JSON}
                                rows={8}
                                spellCheck={false}
                                className={clsx(
                                    "w-full px-3 py-2 rounded-lg text-xs font-mono leading-relaxed",
                                    "bg-black/40 border",
                                    parseError
                                        ? "border-red-500/50"
                                        : "border-[var(--color-border)]",
                                    "text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)]/40",
                                    "focus:outline-none focus:border-[var(--color-accent)] transition-colors",
                                    "resize-y"
                                )}
                            />

                            {/* Parse error */}
                            <AnimatePresence>
                                {parseError && (
                                    <motion.div
                                        initial={{ opacity: 0, y: -5 }}
                                        animate={{ opacity: 1, y: 0 }}
                                        exit={{ opacity: 0 }}
                                        className="flex items-start gap-2 text-xs text-red-400"
                                    >
                                        <AlertCircle size={14} className="flex-shrink-0 mt-0.5" />
                                        <span>{parseError}</span>
                                    </motion.div>
                                )}
                            </AnimatePresence>

                            <div className="flex items-center justify-between">
                                <button
                                    onClick={() => setJsonInput(EXAMPLE_JSON)}
                                    className="flex items-center gap-1.5 text-xs text-[var(--color-text-muted)] hover:text-[var(--color-accent)] transition-colors"
                                >
                                    <Copy size={12} /> {t("settings.mcp.add_modal.insert_example")}
                                </button>
                                <motion.button
                                    whileTap={{ scale: 0.97 }}
                                    onClick={handleAdd}
                                    disabled={adding || !jsonInput.trim()}
                                    className={clsx(
                                        "flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-heading font-semibold tracking-wider uppercase",
                                        "bg-[var(--color-accent)] text-black",
                                        "hover:bg-white transition-colors",
                                        (adding || !jsonInput.trim()) && "opacity-50 cursor-not-allowed"
                                    )}
                                >
                                    {adding ? (
                                        <Loader2 size={14} className="animate-spin" />
                                    ) : (
                                        <Plus size={14} strokeWidth={2} />
                                    )}
                                    {adding ? t("settings.mcp.add_modal.adding") : t("settings.mcp.add_modal.add_server")}
                                </motion.button>
                            </div>
                        </div>
                    </motion.div>
                )}
            </AnimatePresence>

            </section>

            <section className="settings-section space-y-4">
                <div className="flex items-center justify-between gap-3">
                    <h3 className="settings-heading flex items-center gap-2">
                        <Wrench size={16} className="text-[var(--settings-accent)]" />{label("tools")}
                    </h3>
                    {settingsRead === "failed" ? (
                        <div role="alert" className="text-xs text-[var(--color-error)]">
                            {t("settings.mcp.settings_read_failed")}
                            <button type="button" className="ml-2 underline" onClick={() => void fetchToolState()}>
                                {t("contentLibrary.retry")}
                            </button>
                        </div>
                    ) : !failedSetting && settingsRead === "ready" && (
                        <span className="settings-description" role="status">
                            {t(savingToolSettings ? "settings.mcp.builtin_tools.saving" : "settings.mcp.builtin_tools.saved_auto")}
                        </span>
                    )}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div role="group" aria-label={label("tools")} className="flex gap-1 rounded-lg bg-black/20 p-1">
                        {(["all","builtin","mcp"] as const).map(key => (
                            <button type="button" key={key} data-tool-source={key} aria-pressed={source === key}
                                onClick={() => setSource(key)}
                                className="rounded-md px-3 py-1.5 text-xs text-[var(--settings-muted)] hover:text-[var(--color-text-primary)] aria-pressed:bg-[var(--color-accent-subtle)] aria-pressed:text-[var(--settings-accent)]">
                                {label(key)}
                            </button>
                        ))}
                    </div>
                    <div className="relative min-w-40 flex-1 max-w-xs">
                        <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--settings-muted)] pointer-events-none" />
                        <input type="search" value={search} aria-label={label("search")} placeholder={label("search")}
                            onChange={event => setSearch(event.target.value)}
                            className="w-full rounded-lg border border-[var(--color-border)] bg-black/20 py-2 pl-9 pr-3 text-sm" />
                    </div>
                </div>
                {toolListUnavailable ? <p role="status" className="settings-description">{t("settings.mcp.tool_list_unavailable")}</p>
                    : !groups.length && <p className="settings-description py-3 text-center">{label("empty")}</p>}
                {!toolListUnavailable && groups.map(group => (
                    <section key={group.key}>
                        <div className="flex items-center justify-between gap-2 border-b border-[var(--color-border)] pb-2">
                            <h4 className="settings-caption truncate">
                                {group.key === "builtin" || group.key === "mcp:unnamed"
                                    ? getToolGroupTitle(group, t) : "MCP · " + group.title}
                            </h4>
                            <span className="shrink-0 text-xs text-[var(--settings-muted)]">{count(group.tools)}</span>
                        </div>
                        {group.tools.map(tool => {
                            const name = getToolDisplayName(tool, t);
                            const description = getToolDisplayDescription(tool, t);
                            const allowed = enabled(tool);
                            return (
                                <div key={tool.id} className="settings-row flex items-center justify-between gap-4">
                                    <div className="min-w-0">
                                        <details className="group">
                                            <summary className="flex flex-wrap items-center gap-2 cursor-pointer list-none text-sm font-medium">
                                                <span className="break-all">{name}</span>
                                                {tool.permission_level !== "safe" && (
                                                    <span className={clsx(getToolBadgeClass(), getToolPermissionBadgeClass(tool))}>
                                                        {getToolPermissionLevelLabel(tool, t)}
                                                    </span>
                                                )}
                                                <ChevronDown size={14} className="text-[var(--settings-muted)] transition-transform group-open:rotate-180" />
                                            </summary>
                                            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--settings-muted)]">
                                                <code className="break-all">{tool.id}</code>
                                                {tool.permission_level === "safe" && <span>{getToolPermissionLevelLabel(tool, t)}</span>}
                                                <span>{t("settings.mcp.builtin_tools.risk_tags_label")} · {getToolRiskTagsLabel(tool, t)}</span>
                                            </div>
                                        </details>
                                        {description && <p className="settings-description mt-1 break-words">{description}</p>}
                                        {failedSetting === tool.id && <p role="alert" className="text-xs text-[var(--color-error)]">{t("settings.mcp.settings_save_failed")}</p>}
                                    </div>
                                    <SettingsSwitch disabled={settingsLocked} checked={allowed} label={tool.id}
                                        onClick={() => void handleToolToggle(tool.id, !allowed)} title={getToolToggleTitle(allowed, t)} />
                                </div>
                            );
                        })}
                    </section>
                ))}
            </section>

            <details className="settings-fold">
                <summary><SlidersHorizontal size={15} />{label("advanced")}<ChevronDown size={14} /></summary>
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                        <label htmlFor={maxRoundsId} className="settings-caption">{label("limit")}</label>
                        <p className="settings-description">{label("limitHelp")}</p>
                        {failedSetting === maxRoundsId && <p role="alert" className="text-xs text-[var(--color-error)]">{t("settings.mcp.settings_save_failed")}</p>}
                    </div>
                    <input disabled={settingsLocked} id={maxRoundsId} type="number" min={1} max={20} value={toolSettings.max_tool_rounds}
                        onChange={event => void handleMaxToolRoundsChange(event.target.value)}
                        className="w-20 rounded-lg border border-[var(--color-border)] bg-black/20 px-3 py-2 text-sm" />
                </div>
            </details>
        </div>
    );
}
