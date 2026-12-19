import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { OrthographicCamera, Scene, WebGLRenderer } from "three";
import type { AvatarViewProps, BackgroundLight } from "../avatar/AvatarStage";
import {
  CENTER_AVATAR, loadAvatarOffset, saveAvatarOffset, type AvatarOffset,
} from "../avatar/avatar-position";
import { useAvatarPerformance } from "../avatar/useAvatarPerformance";
import { VrmPerformer } from "./VrmPerformer";
import { bindVrmInput } from "./vrm-input";
import { createVrmLighting } from "./vrm-lighting";
import { useVrmQuality, vrmFrameLimit, vrmPixelRatio } from "./vrm-quality";
import { disposeVrmScene, frameVrm, loadVrm, measureVrm } from "./vrm-scene";

interface VrmViewerProps extends AvatarViewProps {
  modelId: string;
  backgroundLight?: BackgroundLight | null;
  onLoadError: (error: unknown) => void;
}

export default function VrmViewer(props: VrmViewerProps) {
  const { modelId, className, fixedSize } = props;
  const quality = useVrmQuality();
  const containerRef = useRef<HTMLDivElement>(null);
  const performer = useRef<VrmPerformer | null>(null);
  const view = useRef({ ...props, quality });
  const lighting = useRef<ReturnType<typeof createVrmLighting> | null>(null);
  const resize = useRef<(() => void) | null>(null);
  const reloadPlacement = useRef<(() => void) | null>(null);
  const resizeDrawingBuffer = useRef<(() => void) | null>(null);
  const current = useCallback(() => performer.current, []);
  useAvatarPerformance(current, true);

  // A change to the viewport, frame rate or callback must not reload the GLB.
  useLayoutEffect(() => { view.current = { ...props, quality }; });
  useLayoutEffect(() => {
    resize.current?.();
  }, [quality, fixedSize?.width, fixedSize?.height, props.displayMode, props.scaleMultiplier,
    props.backgroundAlpha]);
  useLayoutEffect(() => {
    reloadPlacement.current?.();
  }, [props.enableHorizontalDrag, props.horizontalOffsetStorageKey, props.enableVerticalDrag, props.verticalOffsetStorageKey]);
  // Idle changes the physical buffer, not logical framing or a live drag.
  useLayoutEffect(() => { resizeDrawingBuffer.current?.(); }, [props.idle]);
  useLayoutEffect(() => {
    lighting.current?.configure(quality, props.backgroundLight ?? null);
  }, [quality, props.backgroundLight]);

  useEffect(() => {
    const container = containerRef.current!;
    const controller = new AbortController();
    const { signal } = controller;
    let renderer: WebGLRenderer | undefined;
    let scene: Scene | undefined;
    let observer: ResizeObserver | undefined;
    let intersection: IntersectionObserver | undefined;
    let frameId = 0;
    const dispose = () => {
      if (signal.aborted) return;
      controller.abort();
      cancelAnimationFrame(frameId);
      observer?.disconnect();
      intersection?.disconnect();
      resize.current = null;
      reloadPlacement.current = null;
      resizeDrawingBuffer.current = null;
      lighting.current?.dispose();
      lighting.current = null;
      performer.current?.dispose();
      performer.current = null;
      if (scene) disposeVrmScene(scene);
      if (renderer) {
        renderer.domElement.remove();
        renderer.dispose();
        renderer.forceContextLoss();
      }
    };
    const fail = (error: unknown) => {
      if (signal.aborted) return;
      dispose();
      view.current.onLoadError(error);
    };

    const smallPet = () => {
      const { fixedSize, scaleMultiplier, quality } = view.current;
      if (!fixedSize || quality === "high") return false;
      const { width, height } = fixedSize;
      const ratio = vrmPixelRatio(quality, width, height, window.devicePixelRatio);
      return Math.max(width, height) * ratio * (scaleMultiplier ?? 1) <= 1024;
    };
    void loadVrm(modelId, signal, smallPet()).then(({ vrm, restoreTextures }) => {
      if (signal.aborted) {
        disposeVrmScene(vrm.scene);
        return;
      }
      scene = new Scene();
      scene.add(vrm.scene);
      const actor = new VrmPerformer(vrm);
      performer.current = actor;
      actor.update(0, null);
      const bounds = measureVrm(vrm);
      const camera = new OrthographicCamera();
      renderer = new WebGLRenderer({
        alpha: true,
        antialias: true,
        powerPreference: view.current.fixedSize || view.current.quality === "eco" ? "low-power" : "default",
      });
      renderer.debug.onShaderError = () => {
        throw new Error("VRM material could not be rendered");
      };
      const canvas = renderer.domElement;
      const lights = createVrmLighting(scene, vrm, bounds, renderer);
      lighting.current = lights;
      lights.configure(view.current.quality, view.current.backgroundLight ?? null);
      canvas.style.cssText = "display: block; width: 100%; height: 100%";
      container.appendChild(canvas);
      let initialized = false;
      let width = 0;
      let height = 0;
      let requested = loadAvatarOffset(view.current);
      let visible = CENTER_AVATAR;
      const fit = () => {
        const { displayMode, scaleMultiplier, fixedSize } = view.current;
        const fitted = frameVrm(camera, bounds, width, height,
          fixedSize ? "full" : displayMode ?? "full", scaleMultiplier ?? 1, requested);
        visible = fitted.offset;
        return fitted;
      };
      const preview = (offset: AvatarOffset) => {
        requested = offset;
        if (width > 0 && height > 0) fit();
      };
      const save = () => {
        requested = visible;
        saveAvatarOffset(view.current, visible);
      };
      reloadPlacement.current = () => preview(loadAvatarOffset(view.current));
      const updateDrawingBuffer = () => {
        if (signal.aborted || !renderer || !(width > 0 && height > 0)) return;
        const scale = vrmPixelRatio(view.current.quality, width, height, window.devicePixelRatio, view.current.idle);
        if (canvas.width !== Math.floor(width * scale) || canvas.height !== Math.floor(height * scale)) {
          renderer.setDrawingBufferSize(width, height, scale);
        }
      };
      const updateSize = () => {
        if (signal.aborted || !renderer) return;
        const { fixedSize, backgroundAlpha } = view.current;
        width = fixedSize?.width ?? container.clientWidth;
        height = fixedSize?.height ?? container.clientHeight;
        if (!(width > 0 && height > 0)) return;
        if (restoreTextures && !smallPet()) restoreTextures();
        updateDrawingBuffer();
        renderer.setClearAlpha(backgroundAlpha ?? 0);
        const fitted = fit();
        if (!initialized) {
          initialized = true;
          view.current.onModelLoaded?.({ width: fitted.width, height: fitted.height });
        }
      };
      resize.current = updateSize;
      resizeDrawingBuffer.current = updateDrawingBuffer;
      observer = new ResizeObserver(updateSize);
      observer.observe(container);
      updateSize();
      const gaze = bindVrmInput({
        container, camera, model: vrm.scene, performer: actor, bounds,
        view: () => view.current,
        getRequested: () => requested,
        getVisible: () => visible,
        preview, save,
      }, signal);

      let lastFrame: number | null = null;
      let nextFrame = 0;
      let previousLimit = 0;
      const render = (now: number) => {
        if (signal.aborted || !renderer || !scene) return;
        const fps = vrmFrameLimit(view.current.quality, view.current.maxFps, view.current.idle);
        if (width > 0 && height > 0 && (fps <= 0 || fps !== previousLimit || now + 0.5 >= nextFrame)) {
          try {
            const delta = lastFrame === null ? 0 : Math.min((now - lastFrame) / 1000, 0.1);
            actor.update(delta, gaze());
            lights.update(delta);
            renderer.render(scene, camera);
            // Carry fractional frame time across refreshes (e.g. 24 fps on a 60 Hz display).
            const interval = fps > 0 ? 1000 / fps : 0;
            nextFrame = (lastFrame === null || fps !== previousLimit || now - nextFrame >= interval
              ? now : nextFrame) + interval;
            previousLimit = fps;
            lastFrame = now;
          } catch (error) {
            fail(error);
            return;
          }
        }
        frameId = requestAnimationFrame(render);
      };
      let onScreen = true;
      const syncVisibility = () => {
        if (signal.aborted) return;
        cancelAnimationFrame(frameId);
        lastFrame = null;
        nextFrame = 0;
        if (onScreen && !document.hidden) frameId = requestAnimationFrame(render);
      };
      if (typeof IntersectionObserver !== "undefined") {
        intersection = new IntersectionObserver(entries => {
          const visible = entries[entries.length - 1]?.isIntersecting;
          if (visible === undefined || visible === onScreen) return;
          onScreen = visible;
          syncVisibility();
        });
        intersection.observe(container);
      }
      document.addEventListener("visibilitychange", syncVisibility, { signal });
      window.addEventListener("resize", updateSize, { signal });
      syncVisibility();
    }).catch(fail);

    return dispose;
  }, [modelId]);

  return <div ref={containerRef} className={className} style={{ width: "100%", height: "100%", overflow: "hidden" }} />;
}
