export interface AvatarOffset { x: number; y: number }

export interface AvatarPositionOptions {
  /** Retained for existing layout mods that opt into placement. */
  enableHorizontalDrag?: boolean;
  horizontalOffsetStorageKey?: string;
  enableVerticalDrag?: boolean;
  verticalOffsetStorageKey?: string;
}

export const CENTER_AVATAR: AvatarOffset = { x: 0, y: 0 };
export const HOME_AVATAR_POSITION: AvatarPositionOptions = {
  enableHorizontalDrag: true,
  // Keep the historical key shared by the two renderers.
  horizontalOffsetStorageKey: "kokoro_live2d_home_horizontal_offset",
  enableVerticalDrag: true,
  verticalOffsetStorageKey: "kokoro_avatar_home_vertical_offset",
};

function loadAxis(enabled?: boolean, key?: string) {
  const value = enabled && key && typeof window !== "undefined" ? Number(localStorage.getItem(key)) : 0;
  return Number.isFinite(value) ? value : 0;
}

export function loadAvatarOffset(options: AvatarPositionOptions): AvatarOffset {
  return {
    x: loadAxis(options.enableHorizontalDrag, options.horizontalOffsetStorageKey),
    y: loadAxis(options.enableVerticalDrag, options.verticalOffsetStorageKey),
  };
}

export function saveAvatarOffset(options: AvatarPositionOptions, offset: AvatarOffset) {
  if (options.enableHorizontalDrag && options.horizontalOffsetStorageKey) {
    localStorage.setItem(options.horizontalOffsetStorageKey, String(Math.round(offset.x)));
  }
  if (options.enableVerticalDrag && options.verticalOffsetStorageKey) {
    localStorage.setItem(options.verticalOffsetStorageKey, String(Math.round(offset.y)));
  }
}

/** CSS pixels, positive down. Keep some of the fitted model in reach at either end. */
export function clampAvatarY(requested: number, viewHeight: number, modelTop: number, modelHeight: number) {
  if (!(viewHeight > 0 && modelHeight > 0)) return 0;
  const visible = Math.min(modelHeight, viewHeight, Math.max(viewHeight * 0.16, 80));
  const limit = Math.min(viewHeight * 0.4, modelTop + modelHeight - visible, viewHeight - visible - modelTop);
  const margin = Math.max(0, limit);
  return Math.max(-margin, Math.min(margin, requested));
}
