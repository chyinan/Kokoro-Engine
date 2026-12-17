import { useCallback, useEffect, useMemo, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { events } from "@/lib/generated/ipc";
import { APP_SETTING_KEYS, readStringSetting } from "@/lib/app-settings";
import { BUILTIN_LIVE2D_MODEL_PATH, setActiveLive2dModel } from "@/lib/kokoro-bridge";
import { live2dUrl } from "@/lib/utils";
import { distribution } from "@/lib/distribution";
import type { AvatarDisplayMode, AvatarModel, BackgroundLight } from "@/features/avatar/AvatarStage";
import { mapLive2dModelUrl, type Live2dModelSource } from "@/features/live2d/live2d-model-url";
import type { LayoutConfig } from "../layout/types";
import { shouldEnableChatPanel } from "../layout/layout-interaction";

const CHAT_PANEL_MIN_WIDTH = 350;
const CHAT_PANEL_RESIZE_GUTTER = 160;
const CHAT_PANEL_WIDTH_CSS_VAR = "--kokoro-chat-panel-width";
const HOME_LIVE2D_HORIZONTAL_OFFSET_STORAGE_KEY = "kokoro_live2d_home_horizontal_offset";

function clampChatPanelWidth(width: number): number {
  const roundedWidth = Math.round(width);
  if (typeof window === "undefined") {
    return Math.max(CHAT_PANEL_MIN_WIDTH, roundedWidth);
  }
  const viewportMax = Math.max(CHAT_PANEL_MIN_WIDTH, window.innerWidth - CHAT_PANEL_RESIZE_GUTTER);
  return Math.min(Math.max(CHAT_PANEL_MIN_WIDTH, roundedWidth), viewportMax);
}

function applyChatPanelWidth(width: number): number {
  const nextWidth = clampChatPanelWidth(width);
  if (typeof document !== "undefined") {
    document.documentElement.style.setProperty(CHAT_PANEL_WIDTH_CSS_VAR, `${nextWidth}px`);
  }
  return nextWidth;
}

// Build layout config as a function of displayMode
function createLayout(options: {
  mode: AvatarDisplayMode;
  model: AvatarModel;
  gazeTracking: boolean;
  renderFps: number;
  onModelLoaded?: () => void;
  idle?: boolean;
  chatPanelWidth: number;
  chatPanelInteractive: boolean;
  onChatPanelWidthPreview: (width: number) => number;
  onChatPanelWidthChange: (width: number) => void;
}): LayoutConfig {
  // Existing Live2D themes consume flat model props. Other renderers receive a typed descriptor.
  const stage = options.model.kind === "live2d"
    ? {
        component: "Live2DStage",
        props: { modelUrl: options.model.url, modelPath: options.model.path, modelSource: options.model.source },
      }
    : { component: "AvatarStage", props: { model: options.model, idle: options.idle } };
  return {
    root: {
      id: "root-layer",
      type: "layer",
      children: [
        {
          id: "stage",
          type: "component",
          component: stage.component,
          zIndex: 0,
          props: {
            ...stage.props,
            displayMode: options.mode,
            gazeTracking: options.gazeTracking,
            maxFps: options.renderFps,
            onModelLoaded: options.onModelLoaded,
            enableHorizontalDrag: true,
            horizontalOffsetStorageKey: HOME_LIVE2D_HORIZONTAL_OFFSET_STORAGE_KEY,
          }
        },
        {
          id: "ui-grid",
          type: "grid",
          zIndex: 10,
          style: {
            gridTemplateColumns: `var(${CHAT_PANEL_WIDTH_CSS_VAR}, ${CHAT_PANEL_MIN_WIDTH}px) minmax(0, 1fr)`,
            gridTemplateRows: "1fr",
            gridTemplateAreas: `
                        "highlight main"
                    `,
            pointerEvents: "none",
            position: "absolute",
            inset: "0"
          },
          children: [
            {
              id: "chat-panel",
              type: "component",
              component: "ChatPanel",
              area: "highlight",
              props: {
                minWidth: CHAT_PANEL_MIN_WIDTH,
                width: options.chatPanelWidth,
                onWidthPreview: options.onChatPanelWidthPreview,
                onWidthChange: options.onChatPanelWidthChange,
                interactionDisabled: !options.chatPanelInteractive,
              },
              style: { pointerEvents: options.chatPanelInteractive ? "auto" : "none", margin: "48px 0 20px 20px", padding: "0" },
              motion: "panelEntry"
            }
          ]
        }
      ]
    }
  };
}

interface HomeLayoutOptions {
  displayMode: AvatarDisplayMode;
  customModelPath: string | null;
  vrmModel: string | null;
  backgroundLight: BackgroundLight | null;
  runtimeReady: boolean;
  gazeTracking: boolean;
  renderFps: number;
  onModelLoaded?: () => void;
  idle?: boolean;
  onboardingOpen: boolean;
}

export function useHomeLayout({ displayMode, customModelPath: savedModel, vrmModel, backgroundLight, runtimeReady, gazeTracking, renderFps, idle, onModelLoaded, onboardingOpen }: HomeLayoutOptions) {
  const customModelPath = distribution.allowCustomLive2d ? savedModel : null;
  const [chatPanelWidth, setChatPanelWidth] = useState(CHAT_PANEL_MIN_WIDTH);
  const activeLive2dModelPath = customModelPath ?? BUILTIN_LIVE2D_MODEL_PATH;

  const handleChatPanelWidthChange = useCallback((width: number) => {
    setChatPanelWidth(applyChatPanelWidth(width));
  }, []);

  useEffect(() => {
    applyChatPanelWidth(chatPanelWidth);
    const handleResize = () => {
      setChatPanelWidth(prev => applyChatPanelWidth(prev));
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [chatPanelWidth]);

  const activeModelSource: Live2dModelSource = (() => {
    if (!distribution.allowCustomLive2d) return "builtin";
    const rawSource = readStringSetting(APP_SETTING_KEYS.characterLive2dSource, "builtin");
    return rawSource === "package" || rawSource === "user" ? rawSource : "builtin";
  })();
  const modelUrl = useMemo(() => {
    if (vrmModel) return "";
    const path = customModelPath ?? BUILTIN_LIVE2D_MODEL_PATH;
    return mapLive2dModelUrl(path, activeModelSource, convertFileSrc, live2dUrl);
  }, [customModelPath, activeModelSource, vrmModel]);

  useEffect(() => {
    if (!runtimeReady || vrmModel) return;
    const isAbsolutePath = /^[A-Za-z]:[\\/]/.test(activeLive2dModelPath)
      || activeLive2dModelPath.startsWith("\\\\")
      || activeLive2dModelPath.startsWith("/");
    const backendModelPath = isAbsolutePath ? BUILTIN_LIVE2D_MODEL_PATH : activeLive2dModelPath;
    setActiveLive2dModel(backendModelPath).catch((err) => {
      console.error("[App] Failed to sync active Live2D model:", err);
    });
    events.live2dModelSelectionUpdated.emit({
      modelPath: activeLive2dModelPath,
      customModelPath,
      modelUrl,
      modelSource: activeModelSource,
    }).catch((err) => {
      console.error("[App] Failed to broadcast Live2D model selection:", err);
    });
  }, [activeLive2dModelPath, customModelPath, modelUrl, activeModelSource, runtimeReady, vrmModel]);

  return useMemo(
    () => createLayout({
      mode: displayMode,
      model: vrmModel
        ? { kind: "vrm", id: vrmModel, backgroundLight }
        : { kind: "live2d", url: modelUrl, path: activeLive2dModelPath, source: activeModelSource },
      gazeTracking,
      renderFps,
      onModelLoaded,
      idle,
      chatPanelWidth,
      chatPanelInteractive: shouldEnableChatPanel(onboardingOpen),
      onChatPanelWidthPreview: applyChatPanelWidth,
      onChatPanelWidthChange: handleChatPanelWidthChange,
    }),
    [displayMode, modelUrl, vrmModel, backgroundLight, activeLive2dModelPath, activeModelSource, gazeTracking, renderFps, idle, onModelLoaded, chatPanelWidth, onboardingOpen, handleChatPanelWidthChange]
  );
}
