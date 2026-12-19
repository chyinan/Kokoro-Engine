import { Raycaster, Vector2, Vector3, type Object3D, type OrthographicCamera } from "three";
import { interactionService } from "@/core/services/interaction-service";
import type { AvatarViewProps } from "../avatar/AvatarStage";
import type { AvatarOffset } from "../avatar/avatar-position";
import { bindAvatarPositionDrag } from "../avatar/avatar-position-drag";
import type { VrmPerformer } from "./VrmPerformer";
import type { VrmBounds } from "./vrm-scene";

interface VrmInput {
  container: HTMLElement;
  camera: OrthographicCamera;
  model: Object3D;
  performer: VrmPerformer;
  bounds: VrmBounds;
  view: () => AvatarViewProps;
  getRequested: () => AvatarOffset;
  getVisible: () => AvatarOffset;
  preview: (offset: AvatarOffset) => void;
  save: () => void;
}

export function bindVrmInput(input: VrmInput, signal: AbortSignal) {
  const { container, camera, model, bounds, performer } = input;
  const pointer = new Vector2();
  const head = new Vector3();
  const raycaster = new Raycaster();
  let gaze: Vector2 | null = null;
  let lastMove = -Infinity;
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
  const hitModel = (event: PointerEvent) => {
    if (!locate(event)) return;
    raycaster.setFromCamera(pointer, camera);
    return raycaster.intersectObject(model, true)[0];
  };
  bindAvatarPositionDrag({
    ...input, options: input.view,
    hit: event => !press && !!hitModel(event),
  }, signal);
  container.addEventListener("pointerdown", event => {
    if (event.button !== 0 || press) return;
    const hit = hitModel(event);
    if (!hit) return;
    const area = hit.point.y >= bounds.head.y - bounds.size.y * 0.03
      ? "head" : hit.point.y < bounds.waist ? "leg" : "body";
    const timer = window.setTimeout(() => {
      press = null;
      tap(area, "long_press");
    }, 600);
    press = { id: event.pointerId, area, timer };
  }, { signal });

  container.addEventListener("pointermove", event => {
    if (input.view().gazeTracking !== false && locate(event)) {
      gaze ??= new Vector2();
      lastMove = performance.now();
      head.copy(bounds.head).project(camera);
      gaze.set(pointer.x - head.x, pointer.y - head.y).clampScalar(-1, 1);
    }
  }, { signal });

  container.addEventListener("pointerup", event => {
    if (event.button === 0 && press?.id === event.pointerId) {
      const area = press.area;
      cancelPress();
      tap(area, "tap");
    }
  }, { signal });
  container.addEventListener("pointerleave", () => {
    gaze = null;
    cancelPress();
  }, { signal });
  container.addEventListener("pointercancel", cancelPress, { signal });
  const cancelInput = () => {
    gaze = null;
    cancelPress();
  };
  signal.addEventListener("abort", cancelInput);
  window.addEventListener("blur", cancelInput, { signal });
  return () => {
    if (input.view().gazeTracking === false || performance.now() - lastMove > 3600) gaze = null;
    return gaze;
  };
}
