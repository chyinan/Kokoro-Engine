import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { Clock, Moon, Play } from "lucide-react";
import { clsx } from "clsx";
import { useTranslation } from "react-i18next";
import { moderationMessage } from "@/lib/moderation";
import { Select } from "@/components/ui/select";
import {
    approveDreamProposal, isKokoroErrorCode, getDreamingSummary, getKokoroErrorMessage, getMemoryUpgradeConfig,
    listDreamJobs, listDreamProposals, rejectDreamProposal, runDreamNow, setMemoryUpgradeConfig,
    type MemoryDreamingSummary, type MemoryDreamJobRecord, type MemoryDreamProposalRecord, type MemoryUpgradeConfig,
} from "@/lib/kokoro-bridge";
import { MemoryDreamProposals } from "./MemoryDreamProposals";

const DREAM_HOUR_OPTIONS = Array.from({ length: 24 }, (_, hour) => ({
    value: String(hour),
    label: `${hour.toString().padStart(2, "0")}:00`,
}));

interface MemoryDreamViewProps {
    active: boolean;
    characterId: string;
    memoryEnabled: boolean;
    refreshMemories: () => Promise<void>;
    getTimeAgo: (timestamp: number) => string;
}

// Retain in-flight operations when another memory tab is visible, but only poll an open view.
export function MemoryDreamView({ active, characterId, memoryEnabled, refreshMemories, getTimeAgo }: MemoryDreamViewProps) {
    const { t } = useTranslation();
    const [dreamingSummary, setDreamingSummary] = useState<MemoryDreamingSummary | null>(null);
    const [dreamJobs, setDreamJobs] = useState<MemoryDreamJobRecord[]>([]);
    const [proposals, setProposals] = useState<MemoryDreamProposalRecord[]>([]);
    const [dreamLoading, setDreamLoading] = useState(false);
    const [running, setRunning] = useState<string[]>([]);
    const [pending, setPending] = useState<number[]>([]);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [staleNotice, setStaleNotice] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);
    const [revision, refresh] = useReducer(value => value + 1, 0);
    const readGeneration = useRef(0);
    const currentCharacter = useRef<string | null>(null);
    const dreamRunning = running.includes(characterId);

    useLayoutEffect(() => {
        currentCharacter.current = characterId;
        setDreamingSummary(null);
        setDreamJobs([]);
        setProposals([]);
        setLoadError(null);
        setActionError(null);
        setStaleNotice(false);
        return () => { currentCharacter.current = null; };
    }, [characterId]);

    useEffect(() => {
        if (!active || !characterId) return;
        let disposed = false;
        const generation = readGeneration.current;
        const isCurrent = () => !disposed && readGeneration.current === generation && currentCharacter.current === characterId;
        let timer: number | undefined;
        const read = async () => {
            let busy = dreamRunning;
            try {
                const [summary, jobs, next] = await Promise.all([
                    getDreamingSummary(characterId),
                    listDreamJobs(characterId, 5),
                    listDreamProposals(characterId, "pending", 50),
                ]);
                if (!isCurrent()) return;
                busy ||= summary.latest_job?.status === "running";
                setDreamingSummary(summary);
                setDreamJobs(jobs);
                setProposals(next);
                setLoadError(null);
            } catch (error) {
                if (isCurrent()) setLoadError(getKokoroErrorMessage(error));
            } finally {
                if (isCurrent()) {
                    setDreamLoading(false);
                    timer = window.setTimeout(read, busy ? 2500 : 10000);
                }
            }
        };
        setDreamLoading(true);
        void read();
        // An explicit refresh supersedes an earlier poll, including its timer.
        return () => {
            disposed = true;
            window.clearTimeout(timer);
        };
    }, [active, characterId, dreamRunning, revision]);

    const runAction = async (operation: () => Promise<unknown>) => {
        setActionError(null);
        setStaleNotice(false);
        try {
            await operation();
            if (currentCharacter.current !== characterId) return;
            await refreshMemories();
        } catch (error) {
            if (currentCharacter.current === characterId) setActionError(moderationMessage(error, t) ?? getKokoroErrorMessage(error));
        }
    };

    const handleRunDream = async () => {
        if (!characterId || dreamRunning) return;
        setRunning(ids => [...ids, characterId]);
        await runAction(() => runDreamNow(characterId));
        // The transition back to idle triggers the dashboard refresh.
        setRunning(ids => ids.filter(id => id !== characterId));
    };

    const handleDecision = async (id: number, action: "approve" | "reject") => {
        if (pending.includes(id)) return;
        setPending(ids => [...ids, id]);
        await runAction(async () => {
            try {
                if (action === "approve") await approveDreamProposal(id);
                else await rejectDreamProposal(id);
            } catch (error) {
                if (!isKokoroErrorCode(error, "DreamProposalStale")) throw error;
                if (currentCharacter.current === characterId) setStaleNotice(true);
            }
            if (currentCharacter.current === characterId) {
                // Handled and expired proposals must not remain actionable
                // while the refresh is pending, or restore them from an older poll.
                readGeneration.current++;
                setProposals(current => current.filter(proposal => proposal.id !== id));
                refresh();
            }
        });
        setPending(ids => ids.filter(other => other !== id));
    };

    const [dreamConfig, setDreamConfig] = useState<MemoryUpgradeConfig | null>(null);
    const [configError, setConfigError] = useState<string | null>(null);
    const [dreamConfigSaving, setDreamConfigSaving] = useState(false);
    const [dreamConfigSaved, setDreamConfigSaved] = useState(false);

    useEffect(() => {
        if (!active || dreamConfig) return;
        let disposed = false;
        void getMemoryUpgradeConfig().then(config => {
            if (disposed) return;
            setDreamConfig(config);
            setConfigError(null);
        }).catch(error => {
            if (!disposed) setConfigError(getKokoroErrorMessage(error));
        });
        return () => { disposed = true; };
    }, [active, dreamConfig]);

    useEffect(() => {
        if (!dreamConfigSaved) return;
        const timer = window.setTimeout(() => setDreamConfigSaved(false), 1600);
        return () => window.clearTimeout(timer);
    }, [dreamConfigSaved]);

    const handleDreamHourChange = async (value: string) => {
        if (!dreamConfig || dreamConfigSaving) return;
        const hour = Number(value);
        if (!Number.isInteger(hour) || hour < 0 || hour > 23) return;
        const next = { ...dreamConfig, dream_daily_hour: hour };
        setDreamConfigSaving(true);
        setDreamConfigSaved(false);
        setConfigError(null);
        try {
            await setMemoryUpgradeConfig(next);
            setDreamConfig(next);
            setDreamConfigSaved(true);
        } catch (error) {
            setConfigError(getKokoroErrorMessage(error));
        } finally {
            setDreamConfigSaving(false);
        }
    };

    if (!active) return null;
    const dreamError = configError ?? actionError ?? loadError;
    const translateDreamCode = (group: string, code: string) =>
        t(`settings.memory.dream.${group}.${code}`, { defaultValue: code });

    return (
        <div className="space-y-3 pb-4">
            <div className="rounded-lg border border-[var(--color-border)] bg-black/20 p-3" aria-busy={dreamLoading}>
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                        <Moon
                            size={15}
                            className={clsx("text-[var(--color-accent)]", dreamLoading && "animate-pulse")}
                        />
                        <div>
                            <div className="text-sm font-heading font-semibold text-[var(--color-text-primary)]">
                                {t("settings.memory.dream.title")}
                            </div>
                            <div className="text-[10px] text-[var(--color-text-muted)]">
                                {t("settings.memory.dream.summary", {
                                    pending: dreamingSummary?.pending_proposal_count ?? 0,
                                    auto: dreamingSummary?.auto_applied_proposal_count ?? 0,
                                })}
                            </div>
                        </div>
                    </div>
                    <div className="flex items-center gap-2">
                        <button
                            onClick={handleRunDream}
                            disabled={!characterId || dreamRunning || !memoryEnabled}
                            className="flex items-center gap-2 rounded-md border border-[var(--color-accent)]/40 bg-[var(--color-accent)]/15 px-3 py-2 text-xs text-[var(--color-accent)] hover:bg-[var(--color-accent)]/25 disabled:opacity-50"
                        >
                            <Play size={13} />
                            {dreamRunning
                                ? t("settings.memory.dream.running")
                                : t("settings.memory.dream.run_now")}
                        </button>
                    </div>
                </div>
                <div className="mt-3 rounded-md border border-[var(--color-border)] bg-black/20 px-3 py-2">
                    <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                        <div className="flex items-start gap-2">
                            <Clock size={14} className="mt-0.5 text-[var(--color-accent)]" />
                            <div>
                                <div className="text-xs font-medium text-[var(--color-text-primary)]">
                                    {t("settings.memory.dream.schedule.title")}
                                </div>
                                <div className="mt-0.5 text-[10px] text-[var(--color-text-muted)]">
                                    {t("settings.memory.dream.schedule.hint", {
                                        hour: (dreamConfig?.dream_daily_hour ?? 3).toString().padStart(2, "0"),
                                    })}
                                </div>
                            </div>
                        </div>
                        <div className="flex min-w-[160px] items-center gap-2">
                            <Select
                                value={String(dreamConfig?.dream_daily_hour ?? 3)}
                                onChange={handleDreamHourChange}
                                options={DREAM_HOUR_OPTIONS}
                                disabled={!dreamConfig || dreamConfigSaving}
                                className="min-w-[120px]"
                            />
                            <span className="min-w-[42px] text-[10px] text-[var(--color-text-muted)]">
                                {dreamConfigSaving
                                    ? t("settings.memory.dream.schedule.saving")
                                    : dreamConfigSaved
                                        ? t("settings.memory.dream.schedule.saved")
                                        : ""}
                            </span>
                        </div>
                    </div>
                </div>
                {dreamingSummary?.latest_job && (
                    <div className="mt-3 grid gap-2 text-xs text-[var(--color-text-muted)] md:grid-cols-3">
                        <div className="rounded-md border border-[var(--color-border)] bg-black/20 px-3 py-2">
                            {t("settings.memory.dream.latest.last", {
                                status: translateDreamCode("statuses", dreamingSummary.latest_job.status),
                            })}
                        </div>
                        <div className="rounded-md border border-[var(--color-border)] bg-black/20 px-3 py-2">
                            {t("settings.memory.dream.latest.auto_applied", {
                                count: dreamingSummary.latest_job.auto_applied_count,
                            })}
                        </div>
                        <div className="rounded-md border border-[var(--color-border)] bg-black/20 px-3 py-2">
                            {t("settings.memory.dream.latest.proposals", {
                                count: dreamingSummary.latest_job.proposal_count,
                            })}
                        </div>
                    </div>
                )}
                {staleNotice && (
                    <p role="status" className="mt-3 text-sm text-[var(--color-text-secondary)]">
                        {t("settings.memory.dream.stale")}
                    </p>
                )}
                {dreamError && (
                    <div role="alert" className="mt-3 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                        {dreamError}
                    </div>
                )}
            </div>

            <MemoryDreamProposals proposals={proposals} pending={pending} onDecision={handleDecision} />

            {dreamJobs.length > 0 && (
                <div className="rounded-lg border border-[var(--color-border)] bg-black/20 p-3">
                    <div className="mb-2 text-[10px] uppercase tracking-wider text-[var(--color-text-muted)]">
                        {t("settings.memory.dream.recent_jobs")}
                    </div>
                    <div className="space-y-1">
                        {dreamJobs.map((job) => (
                            <div key={job.id} className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--color-text-muted)]">
                                <span>
                                    {translateDreamCode("job_triggers", job.trigger)}
                                    {" · "}
                                    {translateDreamCode("statuses", job.status)}
                                </span>
                                <span>{getTimeAgo(job.started_at)}</span>
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}
