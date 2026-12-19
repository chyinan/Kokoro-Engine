import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { distribution } from "@/lib/distribution";
import { createEventSubscriptions } from "@/lib/event-subscriptions";
import { DEFAULT_VRM_MODEL_ID, events } from "@/lib/generated/ipc";
import { live2dUrl } from "@/lib/utils";
import { BUILTIN_LIVE2D_MODEL_PATH } from "../live2d/live2d-model-url";
import type { Live2DViewerProps } from "../live2d/Live2DViewer";
import Live2DViewerLoader from "../live2d/Live2DViewerLoader";
import type { AvatarPositionOptions } from "./avatar-position";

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

export interface AvatarViewProps extends AvatarPositionOptions {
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
}

const builtinModel = {
  kind: "live2d",
  url: live2dUrl(BUILTIN_LIVE2D_MODEL_PATH),
  path: BUILTIN_LIVE2D_MODEL_PATH,
  source: "builtin",
} as const satisfies AvatarModel;

type VrmRenderer = typeof import("../vrm/VrmViewer").default;

function VrmStage({ modelId, backgroundLight, onModelLoaded, ...view }: AvatarViewProps & {
  modelId: string;
  backgroundLight?: BackgroundLight | null;
}) {
  const { t } = useTranslation();
  const [Viewer, setViewer] = useState<VrmRenderer | null>(null);
  // Only change the displayed model. Keep the character's own ID through a
  // missing library file so reimporting it restores both windows automatically.
  const [attempt, setAttempt] = useState<{ id: string | null; revision: number }>({ id: modelId, revision: 0 });
  const currentAttempt = useRef(attempt);
  const ready = useRef(false);
  const startAttempt = useCallback((id: string | null) => {
    const next = { id, revision: currentAttempt.current.revision + 1 };
    currentAttempt.current = next;
    ready.current = false;
    setAttempt(next);
  }, []);
  const onVrmLoaded = useCallback<NonNullable<AvatarViewProps["onModelLoaded"]>>(bounds => {
    if (currentAttempt.current !== attempt) return;
    ready.current = true;
    onModelLoaded?.(bounds);
  }, [attempt, onModelLoaded]);
  const onLoadError = useCallback((error: unknown) => {
    if (currentAttempt.current !== attempt) return;
    console.warn("[AvatarStage] VRM unavailable, trying the built-in fallback", error);
    startAttempt(attempt.id === DEFAULT_VRM_MODEL_ID || !import.meta.env.KOKORO_HAS_DEFAULT_VRM ? null : DEFAULT_VRM_MODEL_ID);
  }, [attempt, startAttempt]);
  useEffect(() => {
    let disposed = false;
    let rendererFailed = false;
    const subscriptions = createEventSubscriptions();
    void subscriptions.listen(events.vrmModelImported.listen, ({ payload }) => {
      // Even when the ID is unchanged, an older read of the missing file may
      // still be pending. Retry that load, but leave a healthy model in place.
      if (!rendererFailed && payload === modelId && (currentAttempt.current.id !== modelId || !ready.current)) {
        startAttempt(modelId);
      }
    });
    void import("../vrm/VrmViewer")
      .then(({ default: renderer }) => { if (!disposed) setViewer(() => renderer); })
      .catch(error => {
        if (disposed) return;
        console.warn("[AvatarStage] VRM renderer unavailable", error);
        rendererFailed = true;
        startAttempt(null);
      });
    return () => {
      disposed = true;
      subscriptions.dispose();
    };
  }, [modelId, startAttempt]);

  return <>
    {attempt.id === null
      ? (import.meta.env.KOKORO_HAS_HIYORI && <AvatarStage {...view} model={builtinModel} onModelLoaded={onModelLoaded} />)
      : Viewer && <Viewer key={attempt.revision} {...view} modelId={attempt.id}
          backgroundLight={backgroundLight} onModelLoaded={onVrmLoaded} onLoadError={onLoadError} />}
    {attempt.id !== modelId && <div role="status" className="pointer-events-none absolute top-4 inset-x-4 text-center text-xs">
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
