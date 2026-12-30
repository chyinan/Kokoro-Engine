// pattern: Imperative Shell

/**
 * Live2DViewer — React component wrapping PixiJS + pixi-live2d-display
 *
 * Features:
 * - Auto-resize canvas to fill container
 * - Mouse/touch gaze tracking
 * - Hit area click detection with callback
 * - Expression and motion control via ref
 */
import { events } from "@/lib/generated/ipc";
import { createEventSubscriptions } from "@/lib/event-subscriptions";
import { useEffect, useState, useRef, useCallback, forwardRef, useImperativeHandle } from "react";
import { Live2DModel } from "pixi-live2d-display/cubism4";
import { Live2DController } from "./Live2DController";
import { APP_SETTING_KEYS, readJsonSetting } from "../../lib/app-settings";
import type { AppliedCharacterCueProfile } from "../characters/character-cue-profile";
import type { AvatarModelSource, AvatarViewProps } from "../avatar/AvatarStage";
import {
    CENTER_AVATAR, clampAvatarY, loadAvatarOffset, saveAvatarOffset, type AvatarOffset,
} from "../avatar/avatar-position";
import { bindAvatarPositionDrag } from "../avatar/avatar-position-drag";
import { BUILTIN_LIVE2D_MODEL_PATH } from "./live2d-model-url";
import { useAvatarPerformance } from "../avatar/useAvatarPerformance";
import { drawableHitTest, estimateRegionByY, REGION_DESCRIPTIONS } from "./DrawableHitTest";
import { interactionService, type GestureEvent } from "../../core/services/interaction-service";
import { Application, clearTextureCache, Ticker, type InteractionEvent } from "./pixi-runtime";

Live2DModel.registerTicker(Ticker);

// ── Types ──────────────────────────────────────────

export interface Live2DViewerHandle {
    playCue: (cue: string) => void;
    /** @deprecated Use controller directly */
    setMouthOpen: (val: number) => void;
    /** @deprecated Use controller directly */
    playMotion: (group: string, index?: number) => void;
    getModel: () => Live2DModel | null;
    getController: () => Live2DController | undefined;
    fitToView: () => void;
}

export type { AvatarDisplayMode as Live2DDisplayMode } from "../avatar/AvatarStage";

export interface Live2DViewerProps extends AvatarViewProps {
    /** URL to the .model3.json file */
    modelUrl: string;
    /** Relative imported-model path used for cue profile loading. */
    modelPath?: string | null;
    /** Source of modelPath; package paths are absolute filesystem assets. */
    modelSource?: AvatarModelSource;
    /** Optional controller instance to manage the model state.
     * Chat cue events are routed through this controller when provided. */
    controller?: Live2DController;
    /** Settings owns playback here. Ignore live chat, audio and gestures. */
    previewOnly?: boolean;
    onModelError?: () => void;
}

// ── Component ──────────────────────────────────────

const Live2DViewer = forwardRef<Live2DViewerHandle, Live2DViewerProps>(
    ({ modelUrl, previewOnly = false, onModelError, modelPath = null, modelSource = "none", controller, onHitAreaTap, className, backgroundAlpha = 0, displayMode = "full", gazeTracking = true, fixedSize, scaleMultiplier = 1, maxFps = 60, onModelLoaded, enableHorizontalDrag, horizontalOffsetStorageKey, enableVerticalDrag, verticalOffsetStorageKey }, ref) => {
        const containerRef = useRef<HTMLDivElement>(null);
        const [rendererRevision, setRendererRevision] = useState(0);
        const initFailures = useRef(0);
        const appRef = useRef<Application | null>(null);
        const modelRef = useRef<Live2DModel | null>(null);
        const gazeTrackingRef = useRef(gazeTracking);
        const fitModelRef = useRef<(() => void) | null>(null);
        const displayModeRef = useRef(displayMode);
        const scaleMultiplierRef = useRef(scaleMultiplier);
        const positionOptions = useRef({ enableHorizontalDrag, horizontalOffsetStorageKey, enableVerticalDrag, verticalOffsetStorageKey });
        const requestedPosition = useRef(loadAvatarOffset(positionOptions.current));

        // Package model paths are absolute and are intentionally served
        // through asset://; the library profile IPC only accepts library
        // IDs, so rely on the validated package cue cache instead.
        const absoluteModelPath = modelPath !== null && (
            /^[A-Za-z]:[\\/]/.test(modelPath)
            || modelPath.startsWith("\\\\")
            || modelPath.startsWith("/")
        );
        const usesPackageProfile = modelSource === "package" || absoluteModelPath;

        // Internal controller if none provided
        const internalControllerRef = useRef<Live2DController | null>(null);

        const getActiveController = useCallback(() => {
            return controller || internalControllerRef.current;
        }, [controller]);

        // Initialize internal controller if needed
        useEffect(() => {
            if (!controller && !internalControllerRef.current) {
                internalControllerRef.current = new Live2DController();
            }

            return () => {
                internalControllerRef.current?.destroy();
                internalControllerRef.current = null;
            };
        }, [controller]);

        useEffect(() => {
            const ctrl = getActiveController();
            if (!ctrl) return;
            if (usesPackageProfile) return;
            void ctrl.loadProfileForModel(modelPath);
            return () => ctrl.setProfile(null);
        }, [getActiveController, modelPath, usesPackageProfile]);

        useEffect(() => {
            const readCachedCues = () => getActiveController()?.setCharacterCues(
                readJsonSetting<AppliedCharacterCueProfile | null>(APP_SETTING_KEYS.characterCueProfileCache, null),
            );
            const applyCharacterCues = (event: Event) => {
                getActiveController()?.setCharacterCues((event as CustomEvent<AppliedCharacterCueProfile>).detail);
            };
            const onStorage = (event: StorageEvent) => {
                if (event.key === APP_SETTING_KEYS.characterCueProfileCache || event.key === null) readCachedCues();
            };
            readCachedCues();
            window.addEventListener("kokoro-character-cue-profile-changed", applyCharacterCues);
            window.addEventListener("storage", onStorage);
            return () => {
                window.removeEventListener("kokoro-character-cue-profile-changed", applyCharacterCues);
                window.removeEventListener("storage", onStorage);
            };
        }, [getActiveController]);

        useEffect(() => {
            const subscriptions = createEventSubscriptions();
            subscriptions.listen(events.live2dProfileUpdated.listen, ({ payload }) => {
                if (modelPath && payload?.model_path === modelPath) {
                    getActiveController()?.setProfile(payload);
                }
            });
            return subscriptions.dispose;
        }, [getActiveController, modelPath, previewOnly]);

        // Resolve the controller at call time. The internal one is created after the ref is attached.
        useImperativeHandle(ref, () => ({
            playCue(cue: string) {
                void getActiveController()?.playCue(cue);
            },
            playMotion(group: string, index = 0) {
                getActiveController()?.playMotion(group, index);
            },
            setMouthOpen(val: number) {
                getActiveController()?.getLipSync().updateAudio(val);
            },
            getModel: () => modelRef.current,
            getController: () => getActiveController() ?? undefined,
            fitToView: () => fitModelRef.current?.(),
        }), [getActiveController]);

        useAvatarPerformance(getActiveController, false, !previewOnly);

        useEffect(() => {
            if (previewOnly || modelPath !== BUILTIN_LIVE2D_MODEL_PATH) return;
            const wave = () => {
                if (modelRef.current) void getActiveController()?.playMotionGroupByName("Flick", 0, 3);
            };
            window.addEventListener("kokoro:welcome-wave", wave);
            return () => window.removeEventListener("kokoro:welcome-wave", wave);
        }, [getActiveController, modelPath, previewOnly]);

        // Sync gazeTracking prop to ref (avoids recreating handlePointerMove)
        useEffect(() => {
            gazeTrackingRef.current = gazeTracking;
        }, [gazeTracking]);

        useEffect(() => {
            positionOptions.current = { enableHorizontalDrag, horizontalOffsetStorageKey, enableVerticalDrag, verticalOffsetStorageKey };
            requestedPosition.current = loadAvatarOffset(positionOptions.current);
            fitModelRef.current?.();
        }, [enableHorizontalDrag, horizontalOffsetStorageKey, enableVerticalDrag, verticalOffsetStorageKey]);

        useEffect(() => {
            displayModeRef.current = displayMode;
            scaleMultiplierRef.current = scaleMultiplier;
            fitModelRef.current?.();
        }, [displayMode, scaleMultiplier]);

        useEffect(() => {
            const app = appRef.current;
            if (!app) return;

            app.ticker.maxFPS = maxFps > 0 ? maxFps : 0;
        }, [maxFps]);

        // Gaze tracking: model eyes follow cursor
        const handlePointerMove = useCallback((e: InteractionEvent) => {
            const model = modelRef.current;
            if (!model || !gazeTrackingRef.current) return;
            model.focus(e.data.global.x, e.data.global.y);
        }, []);

        useEffect(() => {
            const container = containerRef.current;
            if (!container) return;

            // Create PixiJS application
            let app: Application;
            try {
                app = new Application({
                    backgroundAlpha: backgroundAlpha,
                    resizeTo: fixedSize ? undefined : container,
                    width: fixedSize?.width,
                    height: fixedSize?.height,
                    antialias: true,
                    autoStart: true,
                    powerPreference: fixedSize ? "low-power" : "high-performance",
                });
                initFailures.current = 0;
            } catch (error) {
                // A replacement GPU process may not be ready to create contexts yet.
                console.warn("[Live2DViewer] Renderer unavailable", error);
                const delay = [1000, 3000, 8000][initFailures.current++];
                const retry = () => setRendererRevision(value => value + 1);
                if (delay !== undefined) {
                    const timer = window.setTimeout(retry, delay);
                    return () => window.clearTimeout(timer);
                }
                onModelError?.();
                window.addEventListener("focus", retry, { once: true });
                return () => window.removeEventListener("focus", retry);
            }
            app.ticker.maxFPS = maxFps > 0 ? maxFps : 0;
            appRef.current = app;
            container.appendChild(app.view as HTMLCanvasElement);

            // Enable interaction
            app.stage.interactive = true;
            app.stage.hitArea = app.screen;
            app.stage.on("pointermove", handlePointerMove);

            // Load the Live2D model
            let cancelled = false;
            let longPressTimer: ReturnType<typeof setTimeout> | null = null;
            const clearLongPress = () => {
                if (longPressTimer !== null) clearTimeout(longPressTimer);
                longPressTimer = null;
            };
            let tick: ((delta: number) => void) | null = null;
            const placement = new AbortController();
            const canvas = app.view as HTMLCanvasElement;
            const { signal } = placement;
            let lost = false;
            let rebuilding = false;
            let recoveryTimer: number | undefined;
            const rebuild = () => {
                if (cancelled || rebuilding || document.hidden || !lost) return;
                rebuilding = true;
                setRendererRevision(value => value + 1);
            };
            const resizeStage = () => {
                if (cancelled || lost || document.hidden || fixedSize) return;
                const { clientWidth: width, clientHeight: height } = container;
                if (width <= 0 || height <= 0) return;
                if (width !== app.screen.width || height !== app.screen.height || !canvas.width || !canvas.height) {
                    app.renderer.resize(width, height);
                    fitModelRef.current?.();
                }
            };
            const resumeStage = () => {
                if (cancelled) return;
                if (document.hidden) {
                    app.stop();
                    return;
                }
                if (lost) {
                    rebuild();
                    return;
                }
                // Re-arm the frame request even if the WebView suspended it
                // without ever reporting a hidden document.
                app.stop();
                resizeStage();
                app.start();
            };
            canvas.addEventListener("webglcontextlost", event => {
                event.preventDefault();
                if (lost) return;
                lost = true;
                app.stop();
                // Cubism textures belong to the old context. Some WebViews never
                // dispatch a restore event, so allow a fresh canvas after a delay.
                recoveryTimer = window.setTimeout(rebuild, 1500);
            }, { signal });
            canvas.addEventListener("webglcontextrestored", rebuild, { signal });
            document.addEventListener("visibilitychange", resumeStage, { signal });
            window.addEventListener("pageshow", resumeStage, { signal });
            window.addEventListener("focus", resumeStage, { signal });
            const observer = !fixedSize && typeof ResizeObserver !== "undefined"
                ? new ResizeObserver(resizeStage) : undefined;
            observer?.observe(container);
            resumeStage();

            // Clear PIXI texture cache to avoid stale error results from previous loads
            clearTextureCache();

            const loadModel = async () => {
                try {
                    const model = await Live2DModel.from(modelUrl, {
                        autoInteract: false, // We handle interaction manually via controller
                    });

                    if (cancelled || lost) {
                        model.destroy();
                        return;
                    }

                    modelRef.current = model;
                    const ctrl = getActiveController();
                    if (ctrl) {
                        if (usesPackageProfile) ctrl.setProfile(null);
                        ctrl.setModel(model);
                        if (usesPackageProfile) {
                            ctrl.setProfile({
                                version: 1,
                                model_path: modelPath ?? modelUrl,
                                available_expressions: ctrl.getAvailableExpressions(),
                                available_motion_groups: ctrl.getAvailableMotionGroupCounts(),
                                available_hit_areas: [],
                                cue_map: {},
                                semantic_cue_map: {},
                            });
                        }
                    }

                    // Capture original dimensions for consistent scaling
                    const originalWidth = model.width;
                    const originalHeight = model.height;
                    let fittedBase = CENTER_AVATAR;
                    let visible = CENTER_AVATAR;

                    const clampHorizontalOffset = (baseX: number, offset: number) => {
                        if (!positionOptions.current.enableHorizontalDrag) return 0;
                        if (app.screen.width <= 0 || model.width <= 0) return offset;

                        const minVisibleWidth = Math.min(
                            Math.max(app.screen.width * 0.12, 80),
                            model.width,
                            220
                        );
                        const minOffset = minVisibleWidth - model.width - baseX;
                        const maxOffset = app.screen.width - minVisibleWidth - baseX;
                        return Math.min(Math.max(offset, minOffset), maxOffset);
                    };

                    const preview = (offset: AvatarOffset) => {
                        requestedPosition.current = offset;
                        visible = {
                            x: clampHorizontalOffset(fittedBase.x, offset.x),
                            y: positionOptions.current.enableVerticalDrag
                                ? clampAvatarY(offset.y, app.screen.height, fittedBase.y, model.height) : 0,
                        };
                        model.x = fittedBase.x + visible.x;
                        model.y = fittedBase.y + visible.y;
                    };

                    const setModelBase = (y: number) => {
                        fittedBase = { x: (app.screen.width - model.width) / 2, y };
                        preview(requestedPosition.current);
                    };

                    // Scale model to fit container based on display mode
                    const fitModel = () => {
                        if (cancelled || lost || app.screen.width <= 0 || app.screen.height <= 0) return;
                        const scaleX = app.screen.width / originalWidth;
                        const scaleY = app.screen.height / originalHeight;

                        // Mode-specific scaling
                        let scale: number;

                        if (fixedSize) {
                            // Use model.width/height (not getBounds) to avoid animation padding
                            model.scale.set(1);
                            model.x = 0;
                            model.y = 0;
                            const naturalWidth = model.width;
                            const naturalHeight = model.height;
                            const fitScaleX = app.screen.width / naturalWidth;
                            const fitScaleY = app.screen.height / naturalHeight;
                            scale = Math.min(fitScaleX, fitScaleY) * scaleMultiplierRef.current;
                            model.scale.set(scale);
                            // Center both axes
                            setModelBase((app.screen.height - model.height) / 2);
                            return;
                        }

                        switch (displayModeRef.current) {
                            case "upper":
                                scale = Math.min(scaleX, scaleY) * 1.5 * scaleMultiplierRef.current;
                                model.scale.set(scale);
                                setModelBase(app.screen.height * 0.05);
                                break;
                            case "upper-thigh":
                                scale = Math.min(scaleX, scaleY) * 1.25 * scaleMultiplierRef.current;
                                model.scale.set(scale);
                                setModelBase(app.screen.height * 0.03);
                                break;
                            default:
                                scale = Math.min(scaleX, scaleY) * scaleMultiplierRef.current;
                                model.scale.set(scale);
                                setModelBase((app.screen.height - model.height) / 2);
                                break;
                        }
                    };
                    fitModelRef.current = fitModel;
                    fitModel();
                    if (!previewOnly && modelPath === BUILTIN_LIVE2D_MODEL_PATH && document.querySelector("[data-welcome]")) {
                        void ctrl?.playMotionGroupByName("Flick", 0, 3);
                    }

                    // Notify parent of model size (for pet window auto-sizing)
                    if (onModelLoaded) {
                        // Use the model's internal dimensions instead of getBounds()
                        // which includes extra space for animations
                        const modelWidth = model.width;
                        const modelHeight = model.height;

                        console.log("[Live2DViewer] Model dimensions:", {
                            width: modelWidth,
                            height: modelHeight,
                            scale: model.scale.x,
                            position: { x: model.x, y: model.y },
                            bounds: model.getBounds()
                        });

                        onModelLoaded({ width: modelWidth, height: modelHeight });
                    }

                    // Handle resize (only if not fixed size)
                    app.renderer.on('resize', fitModel);

                    model.interactive = true;

                    // ── Pointer-based gesture detection ──
                    // Replaces model.on("hit") with tap / long_press detection
                    const LONG_PRESS_MS = 600;
                    let pointerDownTime = 0;

                    const hitTestFirst = (globalX: number, globalY: number): string | null => {
                        // Level 1: Prefer model-defined HitAreas when available.
                        const hits = model.hitTest(globalX, globalY);
                        if (hits.length > 0) {
                            if (import.meta.env.DEV) {
                                console.log(`[HitTest] source=hitarea | hits=${hits.join(", ")}`);
                            }
                            return hits[0];
                        }

                        // Level 2: Drawable mesh hit test — front-most visible mesh wins.
                        // null = nothing hit; "unknown" = hit an unrecognised mesh (still on model).
                        const region = drawableHitTest(model, globalX, globalY, import.meta.env.DEV);
                        if (region !== null && region !== "unknown") {
                            if (import.meta.env.DEV) {
                                console.log(`[HitTest] source=drawable | region=${region}`);
                            }
                            return REGION_DESCRIPTIONS[region];
                        }

                        // Level 3: Y-coordinate estimation — only inside model bounds.
                        // This is also the fallback for drawable="unknown" hits.
                        const bounds = model.getBounds();
                        const inBounds =
                            globalX >= bounds.x && globalX <= bounds.x + bounds.width &&
                            globalY >= bounds.y && globalY <= bounds.y + bounds.height;
                        if (!inBounds) return null;

                        const fallback = estimateRegionByY(model, globalY);
                        if (import.meta.env.DEV) {
                            const source = region === "unknown" ? "drawable-unknown" : "geometry-fallback";
                            console.log(`[HitTest] source=${source} | region=${fallback}`);
                        }
                        return REGION_DESCRIPTIONS[fallback];
                    };

                    const handleGesture = (hitArea: string, gesture: GestureEvent["gesture"]) => {
                        if (previewOnly) return;
                        onHitAreaTap?.(hitArea);
                        const ctrl = getActiveController();
                        if (ctrl) {
                            const event: GestureEvent = {
                                hitArea,
                                gesture,
                                consecutiveTaps: 1,
                            };
                            interactionService.handleGesture(event, ctrl);
                        }
                    };

                    model.on("pointerdown", (e: InteractionEvent) => {
                        if (e.data.button !== 0) return; // 只处理左键
                        pointerDownTime = Date.now();
                        clearLongPress();
                        const { x, y } = e.data.global;

                        longPressTimer = setTimeout(() => {
                            longPressTimer = null;
                            const area = hitTestFirst(x, y);
                            if (area) handleGesture(area, "long_press");
                        }, LONG_PRESS_MS);
                    });

                    model.on("pointerup", (e: InteractionEvent) => {
                        if (e.data.button !== 0) return; // 只处理左键
                        if (longPressTimer === null) return; // Cancelled or already fired.
                        clearLongPress();
                        const elapsed = Date.now() - pointerDownTime;
                        if (elapsed < LONG_PRESS_MS) {
                            const { x, y } = e.data.global;
                            const area = hitTestFirst(x, y);
                            if (area) handleGesture(area, "tap");
                        }
                    });

                    model.on("pointerupoutside", clearLongPress);
                    model.on("pointercancel", clearLongPress);

                    const canvas = app.view as HTMLCanvasElement;
                    const clientToGlobal = (clientX: number, clientY: number) => {
                        const rect = canvas.getBoundingClientRect();
                        if (rect.width <= 0 || rect.height <= 0) {
                            return { x: 0, y: 0 };
                        }

                        return {
                            x: ((clientX - rect.left) / rect.width) * app.screen.width,
                            y: ((clientY - rect.top) / rect.height) * app.screen.height,
                        };
                    };
                    const isPointOnModel = (clientX: number, clientY: number) => {
                        const { x, y } = clientToGlobal(clientX, clientY);
                        const bounds = model.getBounds();
                        return (
                            x >= bounds.x &&
                            x <= bounds.x + bounds.width &&
                            y >= bounds.y &&
                            y <= bounds.y + bounds.height
                        );
                    };

                    const save = () => {
                        requestedPosition.current = visible;
                        saveAvatarOffset(positionOptions.current, visible);
                    };
                    bindAvatarPositionDrag({
                        container,
                        options: () => positionOptions.current,
                        hit: event => isPointOnModel(event.clientX, event.clientY),
                        getRequested: () => requestedPosition.current,
                        getVisible: () => visible,
                        preview, save,
                    }, placement.signal);

                    app.stage.addChild(model);

                    // Add update loop
                    tick = (delta: number) => {
                        const ctrl = getActiveController();
                        if (ctrl) {
                            ctrl.update(delta);
                        }
                    };
                    app.ticker.add(tick);

                    resumeStage();
                } catch (err) {
                    if (!cancelled && !lost) onModelError?.();
                    console.error("[Live2DViewer] Failed to load model:", err);
                }
            };

            loadModel();

            // Cleanup
            return () => {
                cancelled = true;
                clearLongPress();
                placement.abort();
                observer?.disconnect();
                window.clearTimeout(recoveryTimer);
                const model = modelRef.current;
                if (model) {
                    getActiveController()?.detachModel(model);
                    model.destroy();
                    modelRef.current = null;
                }
                fitModelRef.current = null;

                app.stage.off("pointermove", handlePointerMove);
                if (tick) {
                    app.ticker.remove(tick);
                }
                try {
                    app.destroy(true, { children: true, texture: true });
                } catch (e) {
                    // Ignore destroy errors
                }
                canvas.remove();
                appRef.current = null;
            };
        }, [rendererRevision, modelUrl, modelPath, previewOnly, onModelError, usesPackageProfile, backgroundAlpha, handlePointerMove, onHitAreaTap, getActiveController]);

        useEffect(() => {
            if (!fixedSize) return;

            const app = appRef.current;
            if (!app) return;

            app.renderer.resize(fixedSize.width, fixedSize.height);
        }, [fixedSize?.height, fixedSize?.width]);

        return (
            <div
                ref={containerRef}
                className={className}
                style={{ width: "100%", height: "100%", overflow: "hidden" }}
            />
        );
    }
);

Live2DViewer.displayName = "Live2DViewer";
export default Live2DViewer;
