import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { downloadAlignmentModel, getAlignmentStatus, type AlignmentStatus } from "@/lib/kokoro-bridge";

const upstream = "https://github.com/krmanik/tiny-aligner/tree/1f07ad6d186c70baac4fae26c605cc84660d65f7#license";

export default function SpeechAlignment() {
    const { t } = useTranslation();
    const [status, setStatus] = useState<AlignmentStatus | "checking" | "failed" | "checkFailed">("checking");
    const failed = status === "failed" || status === "checkFailed";
    const pending = useRef(false);
    const downloading = typeof status === "object";
    const polling = downloading || status === "checking";

    useEffect(() => {
        if (!polling) return;
        const local = pending.current;
        let cancelled = false;
        let sawProgress = false;
        let timer: ReturnType<typeof setTimeout>;
        async function refresh() {
            try {
                const next = await getAlignmentStatus();
                if (cancelled || (local && !pending.current)) return;
                if (next && typeof next === "object") {
                    sawProgress = true;
                    setStatus(next);
                } else if (!pending.current) {
                    // The original view owns the download promise; after reopening we only see status.
                    setStatus(sawProgress && next === "missing" ? "failed" : next ?? "checkFailed");
                    return;
                }
            } catch {
                if (cancelled || (local && !pending.current)) return;
                if (!pending.current) { setStatus("checkFailed"); return; }
            }
            timer = setTimeout(refresh, 500);
        }
        void refresh();
        return () => { cancelled = true; clearTimeout(timer); };
    }, [polling]);

    async function install() {
        if (pending.current) return;
        pending.current = true;
        setStatus({ downloading: 0 });
        try {
            await downloadAlignmentModel();
            setStatus("installed");
        } catch {
            setStatus("failed");
        } finally {
            pending.current = false;
        }
    }

    const label = (key: string) => t("settings.tts.alignment." + key);
    return (
        <section className="space-y-2 rounded-lg border border-[var(--color-border)] p-3">
            <div className="flex items-center justify-between gap-3">
                <h3 className="text-sm font-medium">{label("title")}</h3>
                {downloading ? <span role="status" className="text-xs tabular-nums">{status.downloading}%</span>
                    : status === "checking" || status === "installed"
                        ? <span role="status" className="text-xs text-[var(--color-accent)]">{label(status)}</span>
                        : <button type="button" onClick={() => status === "checkFailed" ? setStatus("checking") : void install()}
                            className="shrink-0 rounded-md bg-[var(--color-accent)] px-3 py-1.5 text-xs font-medium text-black">
                            {label(status === "invalid" ? "repair" : failed ? "retry" : "install")}
                        </button>}
            </div>
            {downloading && <progress className="w-full accent-[var(--color-accent)]" aria-label={label("title")} value={status.downloading} max={100} />}
            <p className="text-xs leading-relaxed text-[var(--color-text-muted)]">
                {label("description")}{" "}
                <button type="button" className="underline" onClick={() => void openUrl(upstream).catch(() => window.open(upstream, "_blank", "noopener,noreferrer"))}>
                    Tiny Aligner · GitHub
                </button>
            </p>
            {(failed || status === "invalid") && <p role="alert" className="text-xs text-amber-500">{label(failed ? "failed" : "invalid")}</p>}
        </section>
    );
}
