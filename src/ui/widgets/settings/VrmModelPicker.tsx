import { useLayoutEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { clsx } from "clsx";
import { Check, FolderOpen, RefreshCw, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { DEFAULT_VRM_MODEL_ID } from "@/lib/generated/ipc";
import { getKokoroErrorMessage } from "@/lib/kokoro-bridge";
import { deleteVrmModel, importVrmModel, listVrmModels, type VrmModelInfo } from "@/lib/vrm";
import { labelClasses } from "../../styles/settings-primitives";

export type VrmMutation = "import" | "delete";

interface VrmModelPickerProps {
    selectedId: string | null;
    onNotice?: (notice: string | null) => void;
    onSelectedName?: (name?: string) => void;
    onSelect: (id: string | null) => void;
    onMutationChange?: (operation: VrmMutation | null) => void;
    deleteDisabled?: boolean;
}

export default function VrmModelPicker({ selectedId, onSelect, onSelectedName, onNotice, onMutationChange, deleteDisabled }: VrmModelPickerProps) {
    const { t } = useTranslation();
    const [models, setModels] = useState<VrmModelInfo[]>([]);
    const [error, setError] = useState<string | null>(null);
    const [pending, setPending] = useState<"list" | VrmMutation | null>(null);
    const inFlight = useRef(false);
    const revision = useRef(0);

    // An import may finish after Cancel, a switch to Live2D or a character
    // change. Its file stays in the library, but the new draft owns selection.
    const run = async (operation: "list" | VrmMutation, model?: VrmModelInfo) => {
        if (inFlight.current) return;
        const current = ++revision.current;
        inFlight.current = true;
        setPending(operation);
        setError(null);
        if (operation !== "list") onMutationChange?.(operation);
        try {
            if (operation === "import") {
                const file = await open({
                    multiple: false,
                    filters: [{ name: "VRM", extensions: ["vrm"] }],
                });
                if (!file || current !== revision.current) return;
                const imported = await importVrmModel(file);
                if (current !== revision.current) return;
                setModels(previous => [imported, ...previous.filter(item => item.id !== imported.id)]);
                onSelect(imported.id);
            } else if (operation === "delete" && model) {
                if (model.built_in || model.id === DEFAULT_VRM_MODEL_ID) return;
                if (!window.confirm(t("settings.model.vrm.confirmDelete", { name: model.name }))) return;
                await deleteVrmModel(model.id);
                if (current !== revision.current) return;
                setModels(previous => previous.filter(item => item.id !== model.id));
                if (selectedId === model.id) onSelect(null);
            } else {
                const available = await listVrmModels();
                if (current === revision.current) setModels(available);
            }
        } catch (reason) {
            if (current !== revision.current) return;
            const message = getKokoroErrorMessage(reason);
            setError(message === "vrm_model_in_use" ? t("settings.model.vrm.inUse") : message);
        } finally {
            if (current === revision.current) {
                inFlight.current = false;
                setPending(null);
                if (operation !== "list") onMutationChange?.(null);
            }
        }
    };

    useLayoutEffect(() => {
        void run("list");
        return () => {
            revision.current++;
            inFlight.current = false;
            onMutationChange?.(null);
        };
    }, []);

    // Keep the embedded model selectable while local models load or if the scan fails.
    const builtin = models.find(model => model.id === DEFAULT_VRM_MODEL_ID) ?? {
        id: DEFAULT_VRM_MODEL_ID, name: t("settings.model.list.builtin"), version: "", built_in: true,
    };
    const available = import.meta.env.KOKORO_HAS_DEFAULT_VRM ? [builtin, ...models.filter(model => model.id !== builtin.id)] : models;
    const selectedName = available.find(model => model.id === selectedId)?.name;
    const missing = selectedId !== null && selectedName === undefined;
    const notice = error ?? (!pending && missing ? t("settings.model.vrm.missing") : null);
    useLayoutEffect(() => { onNotice?.(notice); }, [onNotice, notice]);
    useLayoutEffect(() => {
        onSelectedName?.(selectedName);
    }, [onSelectedName, selectedName]);
    return (
        <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
                <span className={labelClasses}>{t("settings.model.list.label")}</span>
                <button type="button" onClick={() => void run("list")} disabled={pending !== null}
                    aria-label={t("common.actions.refresh")}
                    className="rounded-md p-1.5 text-[var(--color-text-muted)] hover:text-[var(--color-accent)]">
                    <RefreshCw size={14} className={pending === "list" ? "animate-spin" : ""} />
                </button>
            </div>
            {error && <p role="alert" className="break-words text-xs text-red-400">{error}</p>}
            {!pending && !error && (missing || available.length === 1) && (
                <p role="status" className="text-xs text-[var(--color-text-muted)]">
                    {t(missing ? "settings.model.vrm.missing" : "settings.model.vrm.hint")}
                </p>
            )}
            <div className="max-h-[220px] space-y-2 overflow-y-auto scrollable">
                {available.map(model => {
                    const selected = model.id === selectedId;
                    const readOnly = model.built_in || model.id === DEFAULT_VRM_MODEL_ID;
                    return (
                        <div key={model.id} className={clsx(
                            "flex items-center gap-2 rounded-lg border px-3 py-2",
                            selected ? "border-[var(--color-accent)]/40 bg-[var(--color-accent-subtle)]"
                                : "border-[var(--color-border)] hover:border-[var(--color-text-muted)]"
                        )}>
                            <button type="button" data-vrm-model-id={model.id} aria-pressed={selected}
                                disabled={pending !== null && (pending !== "list" || !readOnly)}
                                className="flex min-w-0 flex-1 items-center gap-3 text-left text-sm"
                                onClick={() => onSelect(model.id)}>
                                <span className={clsx(
                                    "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2",
                                    selected ? "border-[var(--color-accent)] bg-[var(--color-accent)]"
                                        : "border-[var(--color-border)]"
                                )}>
                                    {selected && <Check size={12} strokeWidth={3} className="text-black" />}
                                </span>
                                <span className="truncate" title={model.name}>{model.name}</span>
                                {readOnly && model.version && (
                                    <span className="shrink-0 text-xs text-[var(--color-accent)]">
                                        {t("settings.model.list.builtin")}
                                    </span>
                                )}
                                <span className="ml-auto shrink-0 text-xs text-[var(--color-text-muted)]">
                                    VRM {model.version}
                                </span>
                            </button>
                            {!readOnly && <button type="button" disabled={deleteDisabled || pending !== null} onClick={() => void run("delete", model)}
                                aria-label={t("settings.model.vrm.delete", { name: model.name })}
                                className="rounded-md p-2 text-[var(--color-text-muted)] hover:text-[var(--color-error)]">
                                <Trash2 size={14} />
                            </button>}
                        </div>
                    );
                })}
            </div>
            <button type="button" disabled={pending !== null} onClick={() => void run("import")}
                className="flex w-full items-center justify-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-elevated)] px-4 py-2.5 text-sm font-semibold text-[var(--color-text-secondary)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] disabled:opacity-60">
                {pending === "import" ? <RefreshCw size={16} className="animate-spin" /> : <FolderOpen size={16} />}
                {t(pending === "import" ? "settings.model.import.loading" : "settings.model.vrm.import")}
            </button>
        </div>
    );
}
