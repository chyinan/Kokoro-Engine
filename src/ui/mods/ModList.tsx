import { Eye, EyeOff, RefreshCw, Package, Play, Square, Trash2 } from "lucide-react";
import { useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { modUrl } from "../../lib/utils";
import type { ModManifest } from "../../lib/kokoro-bridge";
import { openCompanion } from "./companion-tools";
import { IframeSandbox } from "./IframeSandbox";

import type { ContentLibraryEntry } from "../widgets/content-library-state";

interface ModListProps {
    updates: ReadonlyMap<string, ContentLibraryEntry>;
    onUpdate: (entry: ContentLibraryEntry) => void;
    mods: readonly ModManifest[];
    loading: boolean;
    busy: boolean;
    allowModUi: boolean;
    rowPrefix: string;
    enabled: readonly string[];
    onToggle: (id: string) => void;
    onRemove: (mod: ModManifest) => void;
}

export function ModList({ updates, onUpdate, mods, loading, busy, allowModUi, rowPrefix, enabled, onToggle, onRemove }: ModListProps) {
    const { t } = useTranslation();
    const [openUis, setOpenUis] = useState<ReadonlySet<string>>(() => new Set());
    function toggle(id: string) {
        setOpenUis(current => {
            const next = new Set(current);
            if (!next.delete(id)) next.add(id);
            return next;
        });
    }

    if (mods.length === 0) {
        return loading ? <p className="content-empty" role="status">{t("contentLibrary.loadingInstalled")}</p> :
            <div className="content-empty">
                <p>{t("mods.empty.title")}</p>
                <p className="settings-description">
                    <Trans i18nKey="mods.empty.description">Add mods to the <span className="font-mono">mods/</span> directory</Trans>
                </p>
            </div>;
    }

    return (
        <div className="content-list">
            {mods.map(mod => {
                const update = updates.get(mod.id);
                const running = enabled.includes(mod.id);
                const hasRuntime = !(mod.id === "anniversaries" && mod.layout === "companion.json") && Boolean(mod.entry || mod.scripts?.length || mod.theme || mod.layout || Object.keys(mod.components ?? {}).length);
                const showUi = allowModUi && openUis.has(mod.id) && Boolean(mod.ui_entry);
                return (
                    <article id={rowPrefix + mod.id} tabIndex={-1} key={mod.id} data-installed-mod={mod.id} className="content-row">
                        <div className="content-row-main">
                            <div className="content-icon"><Package size={19} aria-hidden="true" /></div>
                            <div className="content-row-copy">
                                <div className="content-row-title">
                                    <h4>{mod.name}</h4>
                                    <span className="content-badge">{t(running ? "companions.running" : "contentLibrary.statusInstalled")}</span>
                                </div>
                                <p className="settings-description">v{mod.version}
                                    {update && <span className="text-[var(--settings-accent)]"> → v{update.version} · {t("contentLibrary.statusUpdate")}</span>}
                                </p>
                                {mod.description && <p className="content-description">{mod.description}</p>}
                            </div>
                            <div className="content-actions">
                                {update && <button type="button" className="content-action" data-content-action={"update:" + mod.id}
                                    disabled={busy} onClick={() => onUpdate(update)}>
                                    <RefreshCw size={14} />{t("contentLibrary.update")}
                                </button>}
                                {running && mod.layout === "companion.json" && <button type="button" className="content-action"
                                    onClick={() => openCompanion(mod.id)}>{t("companions.open")}</button>}
                                {hasRuntime && <button type="button" className="content-action" disabled={busy}
                                    aria-pressed={running} data-installed-action={(running ? "disable:" : "load:") + mod.id} onClick={() => onToggle(mod.id)}>
                                    {running ? <Square size={14} /> : <Play size={14} />}{t(running ? "contentLibrary.disable" : "contentLibrary.enable")}
                                </button>}
                                {allowModUi && mod.ui_entry && <button type="button" className="content-action"
                                    aria-expanded={showUi} aria-controls={showUi ? rowPrefix + mod.id + "-ui" : undefined}
                                    disabled={busy} onClick={() => toggle(mod.id)}>
                                    {showUi ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
                                    {t(showUi ? "mods.actions.hide_ui" : "mods.actions.show_ui")}
                                </button>}
                                <button type="button" className="content-action content-action--quiet"
                                    data-content-action={"remove:" + mod.id} disabled={busy} onClick={() => onRemove(mod)}>
                                    <Trash2 size={14} aria-hidden="true" />{t("contentLibrary.uninstall")}
                                </button>
                            </div>
                        </div>
                        <div className="content-row-meta">
                            {mod.engine_version && <span>{t("contentLibrary.compatibility")}: {mod.engine_version}</span>}
                            {mod.theme && <span className="content-badge">theme</span>}
                            {mod.layout && <span className="content-badge">layout</span>}
                            {mod.scripts?.length ? <span className="content-badge">scripts</span> : null}
                            {Object.keys(mod.components ?? {}).length > 0 && (
                                <span className="content-badge">{t("mods.badges.components", { count: Object.keys(mod.components ?? {}).length })}</span>
                            )}
                        </div>
                        {showUi && mod.ui_entry && (
                            <div id={rowPrefix + mod.id + "-ui"} className="content-mod-ui">
                                <IframeSandbox id={mod.id} src={modUrl("mod://" + mod.id + "/" + mod.ui_entry)} permissions={mod.permissions ?? []} />
                            </div>
                        )}
                    </article>
                );
            })}
        </div>
    );
}
