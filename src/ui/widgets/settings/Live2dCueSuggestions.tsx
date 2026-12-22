import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, Sparkles } from "lucide-react";
import { suggestLive2dCues, type Live2dModelProfile } from "@/lib/kokoro-bridge";

type CueMap = Live2dModelProfile["cue_map"];

interface Props {
    profile: Live2dModelProfile;
    draftName: string;
    saving: boolean;
    onApply: (additions: CueMap, onSaved: () => void) => void;
}

export function Live2dCueSuggestions({ profile, draftName, saving, onApply }: Props) {
    const { t, i18n } = useTranslation();
    const pending = useRef(false);
    const [generating, setGenerating] = useState(false);
    const [suggestions, setSuggestions] = useState<CueMap | null>(null);
    const [selected, setSelected] = useState<string[]>([]);
    const [error, setError] = useState("");
    const [added, setAdded] = useState(0);

    async function generate() {
        if (pending.current || saving) return;
        pending.current = true;
        setGenerating(true);
        setAdded(0);
        setError("");
        setSuggestions(null);
        try {
            const result = await suggestLive2dCues(profile.model_path, i18n.resolvedLanguage || i18n.language);
            setSuggestions(result);
            setSelected(Object.keys(result));
        } catch (reason) {
            const code = reason === "unavailable" || reason === "invalid" || reason === "timeout" ? reason : "failed";
            setError(code);
        } finally {
            pending.current = false;
            setGenerating(false);
        }
    }

    // A manual save can happen during generation or review. Keep the latest bindings.
    const reserved = new Set([...Object.keys(profile.cue_map), draftName].map(name => name.trim().toLowerCase()));
    const bindings = Object.values(profile.cue_map);
    const choices = Object.entries(suggestions ?? {}).filter(([name, binding]) =>
        !reserved.has(name.toLowerCase()) &&
        (!binding.expression || profile.available_expressions.includes(binding.expression)) &&
        (!binding.motion_group || profile.available_motion_groups[binding.motion_group] > 0) &&
        !bindings.some(current =>
            (binding.expression && current.expression === binding.expression) ||
            (binding.motion_group && current.motion_group === binding.motion_group)
        )
    );
    const additions = choices.filter(([name]) => selected.includes(name));

    if (!choices.length) {
        return (
            <div className="flex flex-wrap items-center gap-3">
                <button type="button" disabled={saving || generating} onClick={generate}
                    className="inline-flex items-center gap-2 rounded-lg border border-[var(--color-border-accent)] bg-[var(--color-accent-subtle)] px-3 py-2 text-sm text-[var(--settings-accent)] hover:brightness-110">
                    {generating ? <Loader2 size={16} className="animate-spin" /> : <Sparkles size={16} />}
                    {t(generating ? "settings.model.mapping.ai.generating" : "settings.model.mapping.ai.generate")}
                </button>
                {error ? <span role="alert">{t(`settings.model.mapping.ai.${error}`)}</span> : (
                    <span aria-live="polite" className="text-xs text-[var(--color-text-muted)]">
                        {added ? t("settings.model.mapping.ai.success", { count: added })
                            : suggestions ? t("settings.model.mapping.ai.empty") : t("settings.model.mapping.ai.notice")}
                    </span>
                )}
            </div>
        );
    }

    return (
        <fieldset disabled={saving} className="min-w-0 rounded-lg border border-[var(--color-border-accent)] p-3">
            <legend className="px-1 text-sm text-[var(--settings-accent)]">{t("settings.model.mapping.ai.review")}</legend>
            <div className="scrollable max-h-56 overflow-y-auto">
                {choices.map(([name, binding]) => (
                    <label key={name} className="flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-2 py-2 hover:bg-white/5">
                        <input type="checkbox" checked={selected.includes(name)}
                            onChange={event => setSelected(event.target.checked ? [...selected, name] : selected.filter(key => key !== name))} />
                        <span className="break-all text-sm">{name}</span>
                        <span className="ml-auto break-all text-xs text-[var(--color-text-secondary)]">
                            {[
                                binding.expression && t("settings.model.mapping.summary.expression", { value: binding.expression }),
                                binding.motion_group && t("settings.model.mapping.summary.motion", { value: binding.motion_group }),
                            ].filter(Boolean).join(" · ")}
                        </span>
                    </label>
                ))}
            </div>
            <div className="mt-3 flex items-center gap-2">
                <button type="button" disabled={!additions.length}
                    onClick={() => onApply(Object.fromEntries(additions), () => {
                        setAdded(additions.length);
                        setSuggestions(null);
                    })}
                    className="rounded-lg bg-[var(--color-accent)] px-3 py-2 text-sm font-semibold text-slate-950">
                    {t("settings.model.mapping.ai.apply", { count: additions.length })}
                </button>
                <button type="button" onClick={() => setSuggestions(null)}
                    className="rounded-lg border border-[var(--color-border)] px-3 py-2 text-sm text-[var(--color-text-secondary)]">
                    {t("settings.model.mapping.ai.discard")}
                </button>
            </div>
        </fieldset>
    );
}
