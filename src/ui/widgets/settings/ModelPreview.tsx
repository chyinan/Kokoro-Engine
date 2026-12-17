import { useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Box, Check, Maximize2, Minimize2 } from "lucide-react";
import { previewArt } from "@/features/avatar/preview-art";
import type { AvatarDisplayMode } from "@/features/avatar/AvatarStage";
import "./model-preview.css";

export interface PreviewModel {
    format: "vrm" | "live";
    name: string;
    builtin: boolean;
    notice?: string | null;
    empty?: boolean;
}

interface PreviewProps {
    model: PreviewModel;
    displayMode: AvatarDisplayMode;
    onDisplayModeChange: (mode: AvatarDisplayMode) => void;
}

const framing = [
    ["full", "full", "display_mode.full"],
    ["upper-thigh", "hero", "preview.upper_thigh"],
    ["upper", "bust", "display_mode.upper"],
] as const;

export function ModelCard({ model, active, disabled, onSelect }: {
    model: PreviewModel;
    active: boolean;
    disabled?: boolean;
    onSelect: () => void;
}) {
    const captionId = useId();
    const portrait = model.builtin && previewArt[model.format]?.portrait;
    return (
        <div className="model-card" data-format={model.format}>
            <button type="button" aria-pressed={active} aria-describedby={captionId}
                disabled={disabled} onClick={onSelect}>
                {portrait ? <img alt="" src={portrait} /> : <Box size={32} strokeWidth={1.3} />}
                <span className="model-format">{model.format === "vrm" ? "VRM" : "Live2D"}</span>
                {active && <span className="model-selected"><Check size={13} strokeWidth={3} /></span>}
            </button>
            <span id={captionId} className="model-name" title={model.name}>{model.name}</span>
        </div>
    );
}

export function ModelPreview(props: PreviewProps) {
    const { t } = useTranslation();
    const enlarged = useRef<HTMLDialogElement>(null);
    const { model, displayMode, onDisplayModeChange } = props;
    const art = model.builtin ? previewArt[model.format] : undefined;
    const crop = framing.find(([mode]) => mode === displayMode)?.[1] ?? "full";
    const src = art?.[crop] ?? art?.full;
    const stage = (expanded: boolean) => (
        <div className="model-stage" data-format={model.format}>
            <div className="model-orbit" aria-hidden="true" />
            <div className="model-stage-title">
                <span>{t("settings.model.preview.title")}</span>
                {src && <button type="button" aria-label={t(expanded ? "settings.model.preview.collapse" : "settings.model.preview.expand")}
                    onClick={() => expanded ? enlarged.current?.close() : enlarged.current?.showModal()}>
                    {expanded ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
                </button>}
            </div>
            {src ? <div className="model-art" data-crop={crop}>
                <img src={src} alt={model.name} draggable={false} />
            </div> : <div className="model-placeholder">
                <Box size={42} strokeWidth={1.2} aria-hidden="true" />
                <strong>{model.name}</strong>
                {!model.notice && <span>{t(model.empty ? "settings.model.vrm.import" : "settings.model.preview.no_art")}</span>}
            </div>}
            <div className="model-switcher model-framing" role="group" aria-label={t("settings.model.display_mode.label")}>
                {framing.map(([mode, , key]) => (
                    <button key={mode} type="button" aria-pressed={displayMode === mode}
                            title={t(`settings.model.display_mode.${mode === "upper-thigh" ? "upper_thigh" : mode}_desc`)}
                        onClick={() => onDisplayModeChange(mode)}>
                        {t(`settings.model.${key}`)}
                    </button>
                ))}
            </div>
        </div>
    );

    return (
        <>
            {stage(false)}
            <dialog ref={enlarged} aria-label={t("settings.model.preview.title")} className="model-zoom"
                onKeyDown={event => {
                    if (event.key === "Escape") event.stopPropagation();
                }}
                onClick={event => {
                    if (event.target === event.currentTarget) event.currentTarget.close();
                }}>
                {stage(true)}
            </dialog>
        </>
    );
}
