import type { AvatarOffset, AvatarPositionOptions } from "./avatar-position";

interface AvatarDrag {
  container: HTMLElement;
  options: () => AvatarPositionOptions;
  hit: (event: PointerEvent) => boolean;
  getRequested: () => AvatarOffset;
  getVisible: () => AvatarOffset;
  preview: (offset: AvatarOffset) => void;
  save: () => void;
}

const DRAG_THRESHOLD = 3;

/** Right-drag starts on the character. Left-click hit areas and gaze stay independent. */
export function bindAvatarPositionDrag(input: AvatarDrag, signal: AbortSignal) {
  const { container } = input;
  let drag: {
    id: number; x: number; y: number; before: AvatarOffset; from: AvatarOffset; active: boolean;
  } | null = null;
  let suppressContextMenu = false;

  const release = (id: number) => {
    try {
      if (container.hasPointerCapture(id)) container.releasePointerCapture(id);
    } catch { /* capture may already have been released */ }
  };
  const finish = (commit: boolean) => {
    if (!drag) return;
    const end = drag;
    drag = null;
    if (!end.active) return;
    container.style.cursor = "";
    if (commit) input.save();
    else input.preview(end.before);
    release(end.id);
  };
  const apply = (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return;
    const { enableHorizontalDrag, enableVerticalDrag } = input.options();
    const x = enableHorizontalDrag ? event.clientX - drag.x : 0;
    const y = enableVerticalDrag ? event.clientY - drag.y : 0;
    if (!drag.active) {
      if (Math.hypot(x, y) < DRAG_THRESHOLD) return;
      drag.active = true;
      suppressContextMenu = true;
      try { container.setPointerCapture(event.pointerId); } catch { /* window listeners still track */ }
      container.style.cursor = "grabbing";
    }
    event.preventDefault();
    event.stopPropagation();
    input.preview({ x: x ? drag.from.x + x : drag.before.x, y: y ? drag.from.y + y : drag.before.y });
  };
  const capture = { signal, capture: true };
  container.addEventListener("pointerdown", event => {
    suppressContextMenu = false;
    const { enableHorizontalDrag, enableVerticalDrag } = input.options();
    if (drag || event.isPrimary === false || event.button !== 2 ||
        !(enableHorizontalDrag || enableVerticalDrag) || !input.hit(event)) return;
    drag = {
      id: event.pointerId, x: event.clientX, y: event.clientY,
      before: input.getRequested(), from: input.getVisible(), active: false,
    };
  }, capture);
  window.addEventListener("pointermove", apply, capture);
  window.addEventListener("pointerup", event => {
    if (drag?.id !== event.pointerId) return;
    if (drag.active) apply(event);
    finish(true);
  }, capture);
  window.addEventListener("pointercancel", event => {
    if (drag?.id !== event.pointerId) return;
    finish(false);
  }, capture);
  container.addEventListener("lostpointercapture", event => {
    if (drag?.id === event.pointerId) finish(false);
  }, { signal });
  container.addEventListener("contextmenu", event => {
    if (drag || (suppressContextMenu && event.button === 2)) {
      suppressContextMenu = false;
      event.preventDefault();
      event.stopPropagation();
    }
  }, capture);
  window.addEventListener("blur", () => finish(false), { signal });
  window.addEventListener("keydown", event => {
    if (event.key === "Escape" && drag?.active) {
      event.preventDefault();
      event.stopPropagation();
      finish(false);
    }
  }, capture);
  signal.addEventListener("abort", () => finish(false), { once: true });
}
