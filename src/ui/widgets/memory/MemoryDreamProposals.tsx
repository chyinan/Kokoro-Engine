import { Check, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { MemoryDreamProposalRecord } from "@/lib/kokoro-bridge";
import { stripStructuredMemoryPrefix } from "./memory-display-content";

const DREAM_PROPOSAL_TITLE_KEYS: Record<string, string> = {
    "Review possible memory conflict": "settings.memory.dream.proposal_titles.conflict_review",
    "Review similar memories": "settings.memory.dream.proposal_titles.semantic_review",
    "Merged exact duplicate memories": "settings.memory.dream.proposal_titles.canonical_duplicate",
    "Merged duplicate slot memories": "settings.memory.dream.proposal_titles.entity_slot_merge",
    "Merged LLM-confirmed memories": "settings.memory.dream.proposal_titles.llm_semantic_auto_merge",
    "Review LLM-detected memory conflict": "settings.memory.dream.proposal_titles.llm_conflict_review",
    "Review LLM memory merge suggestion": "settings.memory.dream.proposal_titles.llm_semantic_review",
    "Merged highly similar memories": "settings.memory.dream.proposal_titles.semantic_auto_merge",
    "Review LLM-discovered memory relation": "settings.memory.dream.proposal_titles.llm_discovery_review",
    "Review LLM-discovered memory conflict": "settings.memory.dream.proposal_titles.llm_discovery_conflict_review",
    "Review LLM-discovered memory update": "settings.memory.dream.proposal_titles.llm_discovery_update_review",
};

const DREAM_PROPOSAL_RATIONALE_KEYS: Record<string, string> = {
    "A new memory appears to contradict an existing active memory.": "settings.memory.dream.proposal_rationales.conflict_review",
    "These memories are semantically similar but below the automatic merge threshold.": "settings.memory.dream.proposal_rationales.semantic_review",
    "Dream Light found duplicate canonical hashes.": "settings.memory.dream.proposal_rationales.canonical_duplicate",
    "Dream REM found multiple active memories for the same structured slot.": "settings.memory.dream.proposal_rationales.entity_slot_merge",
    "LLM confirmed these memories are safely mergeable.": "settings.memory.dream.proposal_rationales.llm_semantic_auto_merge",
    "LLM detected a possible contradiction.": "settings.memory.dream.proposal_rationales.llm_conflict_review",
    "LLM suggested reviewing these similar memories.": "settings.memory.dream.proposal_rationales.llm_semantic_review",
    "Dream Deep found a high-confidence semantic duplicate.": "settings.memory.dream.proposal_rationales.semantic_auto_merge",
    "LLM Dream Discovery found a non-obvious relationship between these memories.": "settings.memory.dream.proposal_rationales.llm_discovery_review",
    "LLM Dream Discovery found a non-obvious possible conflict between these memories.": "settings.memory.dream.proposal_rationales.llm_discovery_conflict_review",
    "LLM Dream Discovery found a non-obvious possible update between these memories.": "settings.memory.dream.proposal_rationales.llm_discovery_update_review",
};

const DREAM_PROPOSAL_IMPACT_KEYS: Record<string, string> = {
    "Manual review required before invalidating or replacing the older memory.": "settings.memory.dream.proposal_impacts.conflict_review",
    "Manual review required before superseding either memory.": "settings.memory.dream.proposal_impacts.semantic_review",
    "Auto-merged duplicate active memories; source rows were marked superseded.": "settings.memory.dream.proposal_impacts.auto_merged",
    "Manual review required before changing either active memory.": "settings.memory.dream.proposal_impacts.llm_conflict_review",
    "Manual review required because confidence was below the auto-apply threshold.": "settings.memory.dream.proposal_impacts.llm_semantic_review",
    "Manual review required because this relation was discovered by LLM rather than deterministic similarity.": "settings.memory.dream.proposal_impacts.llm_discovery_review",
};

const DREAM_PROPOSAL_TYPE_TITLE_KEYS: Record<string, string> = {
    llm_discovery_review: "settings.memory.dream.proposal_titles.llm_discovery_review",
    llm_discovery_conflict_review: "settings.memory.dream.proposal_titles.llm_discovery_conflict_review",
    llm_discovery_update_review: "settings.memory.dream.proposal_titles.llm_discovery_update_review",
};

const DREAM_PROPOSAL_TYPE_RATIONALE_KEYS: Record<string, string> = {
    llm_discovery_review: "settings.memory.dream.proposal_rationales.llm_discovery_review",
    llm_discovery_conflict_review: "settings.memory.dream.proposal_rationales.llm_discovery_conflict_review",
    llm_discovery_update_review: "settings.memory.dream.proposal_rationales.llm_discovery_update_review",
};

const DREAM_PROPOSAL_TYPE_IMPACT_KEYS: Record<string, string> = {
    llm_discovery_review: "settings.memory.dream.proposal_impacts.llm_discovery_review",
    llm_discovery_conflict_review: "settings.memory.dream.proposal_impacts.llm_discovery_review",
    llm_discovery_update_review: "settings.memory.dream.proposal_impacts.llm_discovery_review",
};

interface MemoryDreamProposalsProps {
    proposals: MemoryDreamProposalRecord[];
    pending: ReadonlyArray<number>;
    onDecision: (id: number, action: "approve" | "reject") => void;
}

const formatConfidence = (value: number) => `${Math.round(value * 100)}%`;

const parseProposalIdList = (raw: string) => {
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed)
            ? parsed.filter((value): value is number => typeof value === "number")
            : [];
    } catch {
        return [];
    }
};

export function MemoryDreamProposals({ proposals, pending, onDecision }: MemoryDreamProposalsProps) {
    const { t } = useTranslation();
    const translateDreamCode = (group: string, code: string) =>
        t(`settings.memory.dream.${group}.${code}`, { defaultValue: code });

    const formatProposalTitle = (proposal: MemoryDreamProposalRecord) => {
        const key = DREAM_PROPOSAL_TYPE_TITLE_KEYS[proposal.proposal_type]
            ?? DREAM_PROPOSAL_TITLE_KEYS[proposal.title];
        return key ? t(key) : proposal.title;
    };

    const formatProposalRationale = (proposal: MemoryDreamProposalRecord) => {
        const key = DREAM_PROPOSAL_TYPE_RATIONALE_KEYS[proposal.proposal_type]
            ?? DREAM_PROPOSAL_RATIONALE_KEYS[proposal.rationale];
        return key ? t(key) : proposal.rationale;
    };

    const formatProposalImpact = (proposal: MemoryDreamProposalRecord) => {
        const key = DREAM_PROPOSAL_TYPE_IMPACT_KEYS[proposal.proposal_type]
            ?? DREAM_PROPOSAL_IMPACT_KEYS[proposal.impact];
        return key ? t(key) : proposal.impact;
    };

    return (
        <div className="space-y-2">
            {proposals.length === 0 ? (
                <div className="rounded-lg border border-[var(--color-border)] bg-black/20 p-6 text-center text-sm text-[var(--color-text-muted)]">
                    {t("settings.memory.dream.empty_proposals")}
                </div>
            ) : (
                proposals.map((proposal) => (
                    <div
                        key={proposal.id}
                        className="rounded-lg border border-[var(--color-border)] bg-black/20 p-3"
                    >
                        <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className="text-sm font-semibold text-[var(--color-text-primary)]">
                                        {formatProposalTitle(proposal)}
                                    </span>
                                    <span className="rounded border border-[var(--color-border)] px-1.5 py-0.5 text-[10px] text-[var(--color-text-muted)]">
                                        {translateDreamCode("proposal_types", proposal.proposal_type)}
                                    </span>
                                    <span className="rounded border border-[var(--color-accent)]/30 bg-[var(--color-accent)]/10 px-1.5 py-0.5 text-[10px] text-[var(--color-accent)]">
                                        {formatConfidence(proposal.confidence ?? 0)}
                                    </span>
                                </div>
                                <p className="mt-2 text-xs text-[var(--color-text-muted)]">
                                    {formatProposalRationale(proposal)}
                                </p>
                                {proposal.proposed_content && (
                                    <div className="mt-2 rounded-md border border-[var(--color-border)] bg-black/25 px-3 py-2">
                                        <div className="mb-1 text-[10px] uppercase tracking-wider text-[var(--color-text-muted)]">
                                            {t("settings.memory.dream.proposed_content")}
                                        </div>
                                        <div className="text-xs text-[var(--color-text-primary)]">
                                            {stripStructuredMemoryPrefix(proposal.proposed_content)}
                                        </div>
                                    </div>
                                )}
                                <div className="mt-2 space-y-1.5">
                                    <div className="flex flex-wrap gap-2 text-[10px] text-[var(--color-text-muted)]">
                                        <span>{t("settings.memory.dream.source_memories")}</span>
                                        {proposal.proposed_entity_key && (
                                            <span>
                                                {t("settings.memory.dream.entity_key", {
                                                    key: proposal.proposed_entity_key,
                                                })}
                                            </span>
                                        )}
                                    </div>
                                    {parseProposalIdList(proposal.source_memory_ids).map((sourceId) => {
                                        const source = proposal.source_memories.find((item) => item.id === sourceId);
                                        return (
                                            <div
                                                key={sourceId}
                                                className="rounded-md border border-[var(--color-border)] bg-black/25 px-3 py-2"
                                            >
                                                <div className="mb-1 flex flex-wrap items-center gap-2 text-[10px] text-[var(--color-text-muted)]">
                                                    <span>
                                                        {t("settings.memory.dream.source_memory_id", {
                                                            id: sourceId,
                                                        })}
                                                    </span>
                                                    {source && (
                                                        <span>
                                                            {translateDreamCode("statuses", source.status)}
                                                        </span>
                                                    )}
                                                </div>
                                                <div className="text-xs text-[var(--color-text-primary)]">
                                                    {source
                                                        ? stripStructuredMemoryPrefix(source.content)
                                                        : t("settings.memory.dream.source_missing")}
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                                {proposal.impact && (
                                    <div className="mt-1 text-[10px] text-[var(--color-text-muted)]">
                                        {formatProposalImpact(proposal)}
                                    </div>
                                )}
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                                <button
                                    onClick={() => onDecision(proposal.id, "reject")}
                                    disabled={pending.includes(proposal.id)}
                                    className="p-1.5 rounded hover:bg-red-500/20 text-[var(--color-text-muted)] hover:text-red-400 disabled:opacity-50"
                                    title={t("settings.memory.dream.actions.reject")}
                                >
                                    <X size={14} />
                                </button>
                                <button
                                    onClick={() => onDecision(proposal.id, "approve")}
                                    disabled={pending.includes(proposal.id)}
                                    className="p-1.5 rounded hover:bg-[var(--color-accent)]/20 text-[var(--color-accent)] disabled:opacity-50"
                                    title={t("settings.memory.dream.actions.approve")}
                                >
                                    <Check size={14} />
                                </button>
                            </div>
                        </div>
                    </div>
                ))
            )}
        </div>
    );
}
