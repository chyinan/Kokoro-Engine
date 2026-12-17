import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { OrthographicCamera, Scene, WebGLRenderer } from "three";
import type { AvatarViewProps, BackgroundLight } from "../avatar/AvatarStage";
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
  const current = useCallback(() => performer.current, []);
  useAvatarPerformance(current, true);

  // A change to the viewport, frame rate or callback must not reload the GLB.
  useLayoutEffect(() => { view.current = { ...props, quality }; });
  useLayoutEffect(() => {
    resize.current?.();
  }, [quality, fixedSize?.width, fixedSize?.height, props.displayMode, props.scaleMultiplier,
    props.enableHorizontalDrag, props.horizontalOffsetStorageKey, props.backgroundAlpha]);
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
    let frameId = 0;
    const dispose = () => {
      if (signal.aborted) return;
      controller.abort();
      cancelAnimationFrame(frameId);
      observer?.disconnect();
      resize.current = null;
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

    void loadVrm(modelId, signal).then(vrm => {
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
      let offset = 0;
      const fit = () => {
        const { displayMode, scaleMultiplier, fixedSize } = view.current;
        const fitted = frameVrm(camera, bounds, width, height,
          fixedSize ? "full" : displayMode ?? "full", scaleMultiplier ?? 1, offset);
        offset = fitted.offsetX;
        return fitted;
      };
      const updateSize = () => {
        if (signal.aborted || !renderer) return;
        const { fixedSize, horizontalOffsetStorageKey, enableHorizontalDrag, backgroundAlpha, quality } = view.current;
        width = fixedSize?.width ?? container.clientWidth;
        height = fixedSize?.height ?? container.clientHeight;
        if (!(width > 0 && height > 0)) return;
        const saved = horizontalOffsetStorageKey && enableHorizontalDrag
          ? Number(localStorage.getItem(horizontalOffsetStorageKey)) : 0;
        offset = Number.isFinite(saved) ? saved : 0;
        const scale = vrmPixelRatio(quality, width, height, window.devicePixelRatio);
        if (canvas.width !== Math.floor(width * scale) || canvas.height !== Math.floor(height * scale)) {
          renderer.setDrawingBufferSize(width, height, scale);
        }
        renderer.setClearAlpha(backgroundAlpha ?? 0);
        const fitted = fit();
        if (!initialized) {
          initialized = true;
          view.current.onModelLoaded?.({ width: fitted.width, height: fitted.height });
        }
      };
      resize.current = updateSize;
      observer = new ResizeObserver(updateSize);
      observer.observe(container);
      updateSize();
      const gaze = bindVrmInput({
        container, camera, model: vrm.scene, performer: actor, bounds,
        view: () => view.current,
        getOffset: () => offset,
        setOffset: value => { offset = value; fit(); },
      }, signal);

      let lastFrame: number | null = null;
      let nextFrame = 0;
      let previousLimit = 0;
      const render = (now: number) => {
        if (signal.aborted || !renderer || !scene) return;
        const fps = vrmFrameLimit(view.current.quality, view.current.maxFps);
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
      const syncVisibility = () => {
        cancelAnimationFrame(frameId);
        lastFrame = null;
        nextFrame = 0;
        if (!document.hidden) frameId = requestAnimationFrame(render);
      };
      document.addEventListener("visibilitychange", syncVisibility, { signal });
      window.addEventListener("resize", updateSize, { signal });
      syncVisibility();
    }).catch(fail);

    return dispose;
  }, [modelId]);

  return <div ref={containerRef} className={className} style={{ width: "100%", height: "100%", overflow: "hidden" }} />;
}
