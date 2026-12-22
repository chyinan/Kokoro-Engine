import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { RotateCcw } from "lucide-react";
import Live2DViewerLoader from "@/features/live2d/Live2DViewerLoader";
import type { Live2DViewerHandle } from "@/features/live2d/Live2DViewer";
import { live2dLibraryModelSource } from "@/features/live2d/live2d-model-url";
import { live2dUrl } from "@/lib/utils";

export type CuePreviewRequest = {
    name: string;
    expression?: string | null;
    motion?: string | null;
};

export function Live2dCuePreview({ path, request }: { path: string; request: CuePreviewRequest | null }) {
    const { t } = useTranslation();
    const viewer = useRef<Live2DViewerHandle>(null);
    const [revision, setRevision] = useState(0);
    const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
    const [failed, setFailed] = useState(false);
    const onModelError = useCallback(() => setStatus("failed"), []);
    useEffect(() => {
        if (!request || status !== "ready") return;
        const controller = viewer.current?.getController();
        if (!controller) return;
        let current = true;
        setFailed(false);
        const play = async () => {
            viewer.current?.getModel()?.internalModel.motionManager.expressionManager?.resetExpression();
            const tasks = [];
            if (request.expression) tasks.push(controller.playExpressionByName(request.expression));
            // FORCE lets another preview interrupt the current motion.
            if (request.motion) tasks.push(controller.playMotionGroupByName(request.motion, undefined, 3));
            const results = await Promise.all(tasks);
            if (current) setFailed(!results.length || results.includes(false));
        };
        void play().catch(() => { if (current) setFailed(true); });
        return () => { current = false; };
    }, [request, status]);

    return (
        <aside className="cue-preview" aria-label={t("common.actions.preview")}>
            <div className="cue-canvas">
                <Live2DViewerLoader key={revision} ref={viewer} modelPath={path}
                    modelUrl={live2dUrl(path)} modelSource={live2dLibraryModelSource(path)}
                    previewOnly gazeTracking={false} maxFps={30} displayMode="upper"
                    onModelLoaded={() => setStatus("ready")} onModelError={onModelError} />
            </div>
            <div className="cue-caption">
                <span aria-live="polite">{status === "failed" || failed ? t("settings.model.mapping.previewFailed")
                    : status === "loading" ? t("settings.model.mapping.loading_profile")
                    : request?.name || t("common.actions.preview")}</span>
                {status === "failed" && <button type="button" aria-label={t("common.actions.retry")}
                    onClick={() => { setStatus("loading"); setRevision(n => n + 1); }}><RotateCcw size={16} /></button>}
            </div>
        </aside>
    );
}
