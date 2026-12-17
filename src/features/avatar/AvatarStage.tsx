import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { distribution } from "@/lib/distribution";
import { createEventSubscriptions } from "@/lib/event-subscriptions";
import { DEFAULT_VRM_MODEL_ID, events } from "@/lib/generated/ipc";
import { live2dUrl } from "@/lib/utils";
import { BUILTIN_LIVE2D_MODEL_PATH } from "../live2d/live2d-model-url";
import type { Live2DViewerProps } from "../live2d/Live2DViewer";
import Live2DViewerLoader from "../live2d/Live2DViewerLoader";

export type AvatarDisplayMode = "full" | "upper" | "upper-thigh";
export type AvatarModelSource = "user" | "package" | "builtin" | "none";
export type BackgroundLight = { red: number; green: number; blue: number };

/** Each renderer owns its model descriptor. The stage owns placement and interaction. */
export type AvatarModel = {
  kind: "live2d";
  url: string;
  path?: string | null;
  source?: AvatarModelSource;
} | { kind: "vrm"; id: string; backgroundLight?: BackgroundLight | null };

export interface AvatarViewProps {
  onHitAreaTap?: (hitArea: string) => void;
  className?: string;
  backgroundAlpha?: number;
  displayMode?: AvatarDisplayMode;
  gazeTracking?: boolean;
  /** Fixed logical size disables auto-resize in the desktop pet window. */
  fixedSize?: { width: number; height: number };
  scaleMultiplier?: number;
  /** Zero disables the frame limit. */
  maxFps?: number;
  idle?: boolean;
  onModelLoaded?: (bounds: { width: number; height: number }) => void;
  enableHorizontalDrag?: boolean;
  horizontalOffsetStorageKey?: string;
}

const builtinModel = {
  kind: "live2d",
  url: live2dUrl(BUILTIN_LIVE2D_MODEL_PATH),
  path: BUILTIN_LIVE2D_MODEL_PATH,
  source: "builtin",
} as const satisfies AvatarModel;

type VrmRenderer = typeof import("../vrm/VrmViewer").default;

function VrmStage({ modelId, backgroundLight, ...view }: AvatarViewProps & {
  modelId: string;
  backgroundLight?: BackgroundLight | null;
}) {
  const { t } = useTranslation();
  const [Viewer, setViewer] = useState<VrmRenderer | null>(null);
  // Only change the displayed model. Keep the character's own ID through a
  // missing library file so reimporting it restores both windows automatically.
  const [displayId, setDisplayId] = useState<string | null>(modelId);
  const onLoadError = useCallback((error: unknown) => {
    console.warn("[AvatarStage] VRM unavailable, trying the built-in fallback", error);
    setDisplayId(current => current === DEFAULT_VRM_MODEL_ID || !import.meta.env.KOKORO_HAS_DEFAULT_VRM ? null : DEFAULT_VRM_MODEL_ID);
  }, []);
  useEffect(() => {
    let disposed = false;
    const subscriptions = createEventSubscriptions();
    void subscriptions.listen(events.vrmModelImported.listen, ({ payload }) => {
      if (payload === modelId) setDisplayId(modelId);
    });
    void import("../vrm/VrmViewer")
      .then(({ default: renderer }) => { if (!disposed) setViewer(() => renderer); })
      .catch(error => {
        if (disposed) return;
        console.warn("[AvatarStage] VRM renderer unavailable", error);
        setDisplayId(null);
      });
    return () => {
      disposed = true;
      subscriptions.dispose();
    };
  }, [modelId]);

  return <>
    {displayId === null
      ? (import.meta.env.KOKORO_HAS_HIYORI && <AvatarStage {...view} model={builtinModel} />)
      : Viewer && <Viewer {...view} modelId={displayId} backgroundLight={backgroundLight} onLoadError={onLoadError} />}
    {displayId !== modelId && <div role="status" className="pointer-events-none absolute top-4 inset-x-4 text-center text-xs">
      <span className="rounded-lg bg-black/60 px-3 py-2 text-white">{t("settings.model.vrm.loadFailed")}</span>
    </div>}
  </>;
}

export function AvatarStage({ model = builtinModel, ...view }: AvatarViewProps & { model?: AvatarModel }) {
  switch (model.kind) {
    case "vrm":
      return <VrmStage key={model.id} {...view} modelId={model.id} backgroundLight={model.backgroundLight} />;
    case "live2d": {
      // A saved selection or a Mod can carry an external URL even if its
      // source and path both describe the built-in model.
      if (!import.meta.env.KOKORO_HAS_HIYORI) {
        return import.meta.env.KOKORO_HAS_DEFAULT_VRM
          ? <VrmStage key={DEFAULT_VRM_MODEL_ID} {...view} modelId={DEFAULT_VRM_MODEL_ID} />
          : <MissingAvatar />;
      }
      const selected = distribution.allowCustomLive2d ? model : builtinModel;
      return (
        <Live2DViewerLoader
          {...view}
          modelUrl={selected.url}
          modelPath={selected.path}
          modelSource={selected.source}
        />
      );
    }
  }
}

/** Preserve the original layout slot and its flat props for existing Mods. */
export function Live2DStage({ modelUrl, modelPath, modelSource, ...view }: Live2DViewerProps) {
  return <AvatarStage {...view} model={{ kind: "live2d", url: modelUrl, path: modelPath, source: modelSource }} />;
}

function MissingAvatar() {
  const { t } = useTranslation();
  return <span role="status">{t("settings.privacy.importAvatar")}</span>;
}
