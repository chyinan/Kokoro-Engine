import { Raycaster, Vector2, Vector3, type Object3D, type OrthographicCamera } from "three";
import { interactionService } from "@/core/services/interaction-service";
import type { AvatarViewProps } from "../avatar/AvatarStage";
import type { VrmPerformer } from "./VrmPerformer";
import type { VrmBounds } from "./vrm-scene";

interface VrmInput {
  container: HTMLElement;
  camera: OrthographicCamera;
  model: Object3D;
  performer: VrmPerformer;
  bounds: VrmBounds;
  view: () => AvatarViewProps;
  getOffset: () => number;
  setOffset: (offset: number) => void;
}

export function bindVrmInput(input: VrmInput, signal: AbortSignal) {
  const { container, camera, model, bounds, performer } = input;
  const pointer = new Vector2();
  const head = new Vector3();
  const raycaster = new Raycaster();
  let gaze: Vector2 | null = null;
  let lastMove = -Infinity;
  let drag: { id: number; start: number; offset: number } | null = null;
  let press: { id: number; area: string; timer: number } | null = null;

  const locate = (event: PointerEvent) => {
    const rect = container.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    pointer.set(
      2 * (event.clientX - rect.left) / rect.width - 1,
      1 - 2 * (event.clientY - rect.top) / rect.height,
    );
    return true;
  };
  const tap = (hitArea: string, gesture: "tap" | "long_press") => {
    input.view().onHitAreaTap?.(hitArea);
    void interactionService.handleGesture({ hitArea, gesture, consecutiveTaps: 1 }, performer);
  };
  const cancelPress = () => {
    if (press) window.clearTimeout(press.timer);
    press = null;
  };
  container.addEventListener("pointerdown", event => {
    const draggable = event.button === 2 && input.view().enableHorizontalDrag;
    if ((!draggable && event.button !== 0) || drag || press || !locate(event)) return;
    raycaster.setFromCamera(pointer, camera);
    const hit = raycaster.intersectObject(model, true)[0];
    if (!hit) return;
    if (draggable) {
      event.preventDefault();
      container.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, start: event.clientX, offset: input.getOffset() };
      container.style.cursor = "ew-resize";
      return;
    }
    const area = hit.point.y >= bounds.head.y - bounds.size.y * 0.03
      ? "head" : hit.point.y < bounds.waist ? "leg" : "body";
    const timer = window.setTimeout(() => {
      press = null;
      tap(area, "long_press");
    }, 600);
    press = { id: event.pointerId, area, timer };
  }, { signal });

  container.addEventListener("pointermove", event => {
    if (drag?.id === event.pointerId) {
      input.setOffset(drag.offset + event.clientX - drag.start);
    }
    if (input.view().gazeTracking !== false && locate(event)) {
      gaze ??= new Vector2();
      lastMove = performance.now();
      head.copy(bounds.head).project(camera);
      gaze.set(pointer.x - head.x, pointer.y - head.y).clampScalar(-1, 1);
    }
  }, { signal });

  const resetDrag = () => {
    container.style.cursor = "";
    drag = null;
  };
  container.addEventListener("pointerup", event => {
    if (drag?.id === event.pointerId) {
      input.setOffset(drag.offset + event.clientX - drag.start);
      const key = input.view().horizontalOffsetStorageKey;
      if (key) localStorage.setItem(key, String(Math.round(input.getOffset())));
      resetDrag();
    } else if (press?.id === event.pointerId) {
      const area = press.area;
      cancelPress();
      tap(area, "tap");
    }
  }, { signal });
  container.addEventListener("contextmenu", event => {
    if (input.view().enableHorizontalDrag) event.preventDefault();
  }, { signal });
  container.addEventListener("pointerleave", () => {
    gaze = null;
    cancelPress();
  }, { signal });
  container.addEventListener("pointercancel", cancelPress, { signal });
  container.addEventListener("lostpointercapture", resetDrag, { signal });
  const cancelInput = () => {
    gaze = null;
    cancelPress();
    resetDrag();
  };
  signal.addEventListener("abort", cancelInput);
  window.addEventListener("blur", cancelInput, { signal });
  return () => {
    if (input.view().gazeTracking === false || performance.now() - lastMove > 3600) gaze = null;
    return gaze;
  };
}
