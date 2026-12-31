import { commands, events } from "@/lib/generated/ipc";
import { useSpeechPlayback } from "@/ui/hooks/useIdleFrameLimit";
import { ttsService } from "../core/services";
// pattern: Imperative Shell

import { useState, useEffect, useRef, useCallback, useMemo, useSyncExternalStore } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { getCurrentWindow, PhysicalPosition } from "@tauri-apps/api/window";
import { AvatarStage, type AvatarModel } from "../features/avatar/AvatarStage";
import PetContextMenu from "../features/pet/PetContextMenu";
import { usePetChat } from "../features/pet/usePetChat";
import { live2dUrl } from "../lib/utils";
import { getCommittedCharacterRuntime } from "../lib/kokoro-bridge";
import { distribution } from "../lib/distribution";
import { APP_SETTING_KEYS, readBooleanSetting, readStringSetting } from "../lib/app-settings";
import { resolveFrontendAssetSource } from "../features/characters/character-runtime-profile";
import { BUILTIN_LIVE2D_MODEL_PATH, mapLive2dModelUrl } from "../features/live2d/live2d-model-url";
import { selectPetModelSelection } from "./pet-runtime-selection";

type ResizeDirection = "East" | "North" | "NorthEast" | "NorthWest" | "South" | "SouthEast" | "SouthWest" | "West";

function subscribeGazeTracking(onChange: () => void) {
    const onStorage = (event: StorageEvent) => {
        if (event.key === APP_SETTING_KEYS.gazeTracking || event.key === null) onChange();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
}

export default function PetWindow() {
    const { t } = useTranslation();
    useEffect(() => { void ttsService.init(); return () => ttsService.cleanup(); }, []);
    // Get window reference once at module load, not on every render
    const currentWindowRef = useRef(getCurrentWindow());
    const currentWindow = currentWindowRef.current;

    const [model, setModelSelection] = useState<AvatarModel>();
    const [selectionReady, setSelectionReady] = useState(false);
    const gazeTracking = useSyncExternalStore(
        subscribeGazeTracking,
        () => readBooleanSetting(APP_SETTING_KEYS.gazeTracking, true),
    );

    // Subscribe before recovering the initial snapshot so we cannot miss a
    // model change while this auxiliary window is starting.
    useEffect(() => {
        let disposed = false;
        let modelUpdateRevision = 0;
        let lastCommittedRevision: number | null = null;
        const applyCommittedSelection = (committed: Awaited<ReturnType<typeof getCommittedCharacterRuntime>>) => {
            const vrmModel = committed?.runtime.vrm_model;
            if (vrmModel) {
                setModelSelection({ kind: "vrm", id: vrmModel });
                return;
            }
            if (!distribution.allowCustomLive2d) {
                setModelSelection(undefined);
                return;
            }
            // Match the main stage's fallback: user model choices survive a
            // character without a model, unlike the previous package's assets.
            const modelPath = readStringSetting(APP_SETTING_KEYS.customModelPath, "") || null;
            const marker = readStringSetting(APP_SETTING_KEYS.characterLive2dSource, "");
            const userModel = resolveFrontendAssetSource(marker, modelPath) === "user" ? modelPath : null;
            const next = selectPetModelSelection(committed, BUILTIN_LIVE2D_MODEL_PATH, userModel);
            setModelSelection({
                kind: "live2d",
                path: next.modelPath,
                url: mapLive2dModelUrl(next.modelPath, next.source, convertFileSrc, live2dUrl),
                source: next.source,
            });
        };
        const registrations = [
            ...(distribution.allowCustomLive2d ? [events.live2dModelSelectionUpdated.listen((event) => {
                if (disposed) return;
                modelUpdateRevision++;
                setSelectionReady(true);
                lastCommittedRevision = null; // Display selections can precede their commit.
                setModelSelection({
                    kind: "live2d",
                    path: event.payload.modelPath,
                    url: event.payload.modelUrl,
                    source: event.payload.modelSource ?? (event.payload.customModelPath ? "user" : "builtin"),
                });
            })] : []),
            events.characterRuntimeCommitted.listen((event) => {
                if (disposed) return;
                modelUpdateRevision++;
                setSelectionReady(true);
                lastCommittedRevision = event.payload.revision;
                applyCommittedSelection(event.payload);
            }),
        ].map(registration => registration.catch(error => {
            if (!disposed) console.warn("[PetWindow] failed to subscribe to model updates", error);
        }));

        void Promise.all(registrations).then(async () => {
            if (disposed) return;
            const startedAt = modelUpdateRevision;
            const committed = await getCommittedCharacterRuntime();
            if (disposed || startedAt !== modelUpdateRevision) return;
            // Do not overrule an unversioned display selection, or a committed
            // event that is at least as new as this snapshot.
            if (startedAt === 0 || (lastCommittedRevision !== null && committed && committed.revision > lastCommittedRevision)) {
                applyCommittedSelection(committed);
            }
        }).catch(error => {
            if (!disposed) console.warn("[PetWindow] failed to recover committed character runtime", error);
        }).finally(() => {
            if (!disposed) setSelectionReady(true);
        });

        return () => {
            disposed = true;
            for (const registration of registrations) {
                void registration.then(stop => stop?.()).catch(console.error);
            }
        };
    }, []);
    const [isDragMode, setIsDragMode] = useState(false);
    const [isResizeMode, setIsResizeMode] = useState(false);
    const [contextMenu, setContextMenu] = useState<{ visible: boolean; x: number; y: number }>({
        visible: false, x: 0, y: 0,
    });
    const [chatInputVisible, setChatInputVisible] = useState(false);
    const [chatInput, setChatInput] = useState("");
    const [canvasSize, setCanvasSize] = useState<{ width: number; height: number } | null>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const isDragModeRef = useRef(false);
    const isResizeModeRef = useRef(false);
    const rightClickStartRef = useRef<{ x: number; y: number } | null>(null);
    const userScaleMultiplierRef = useRef(1);
    // Zero means this window still needs its first fit. Native resize events
    // claim their revision before the asynchronous physical-to-logical conversion.
    const sizeRevision = useRef(0);
    const geometryWrite = useRef(Promise.resolve());
    const pendingScale = useRef<{ model_scale: number } | null>(null);
    const configRevision = useRef(0);
    const scaleRevision = useRef(0);
    const [configLoaded, setConfigLoaded] = useState(false);
    const [scaleMultiplier, setScaleMultiplier] = useState(1);
    const [renderFps, setRenderFps] = useState(60);
    const { isStreaming, sendMessage } = usePetChat();

    const speaking = useSpeechPlayback();
    const [stageState, setStageState] = useState<"visible" | "hidden" | "released">("visible");
    const [hovered, setHovered] = useState(false);
    const active = speaking || hovered || isStreaming || isDragMode || isResizeMode || chatInputVisible || contextMenu.visible;
    const frameLimit = active || renderFps <= 0 ? renderFps : Math.min(renderFps, 30);

    // On mount: restore saved window size from config
    useEffect(() => {
        let disposed = false;
        commands.getPetConfig().then(cfg => {
            if (disposed) return;
            if (sizeRevision.current === 0 && typeof cfg.window_width === "number" && cfg.window_width >= 100
                && typeof cfg.window_height === "number" && cfg.window_height >= 100) {
                sizeRevision.current++;
                setCanvasSize({ width: cfg.window_width, height: cfg.window_height });
                commands.resizePetWindow(cfg.window_width, cfg.window_height).catch(console.error);
            }
            const savedMultiplier = cfg.model_scale && cfg.model_scale > 0 ? cfg.model_scale : 1;
            userScaleMultiplierRef.current = savedMultiplier;
            setScaleMultiplier(savedMultiplier);
            setRenderFps(typeof cfg.render_fps === "number" ? cfg.render_fps : 60);
            setConfigLoaded(true);
        }).catch(() => {
            if (!disposed) setConfigLoaded(true); // 即使失败也要允许渲染
        });
        return () => { disposed = true; };
    }, []);

    useEffect(() => {
        // A hidden native WebView can still report document.hidden === false.
        // Keep the window and chat draft, but release the renderer after a short toggle.
        let visibilityRevision = 0;
        let disposed = false;
        let releaseTimer: number | undefined;
        const syncVisibility = () => {
            if (disposed) return;
            const revision = ++visibilityRevision;
            void currentWindow.isVisible().then(visible => {
                if (disposed || revision !== visibilityRevision) return;
                if (visible) {
                    window.clearTimeout(releaseTimer);
                    releaseTimer = undefined;
                    setStageState("visible");
                } else if (releaseTimer === undefined) {
                    setHovered(false);
                    setStageState("hidden");
                    releaseTimer = window.setTimeout(() => setStageState("released"), 5000);
                }
            }).catch(console.error);
        };
        window.addEventListener("focus", syncVisibility);
        const unlisten = events.petConfigUpdated.listen((event) => {
            syncVisibility();
            const cfg = event.payload;

            configRevision.current++;
            if (!pendingScale.current && typeof cfg.model_scale === "number" && cfg.model_scale > 0) {
                const revision = ++scaleRevision.current;
                // Native saves precede broadcasts, but JS may receive a previous
                // f32 scale after a later save has already resolved.
                if (Math.fround(cfg.model_scale) !== Math.fround(userScaleMultiplierRef.current)) {
                    void commands.getPetConfig().then(({ model_scale }) => {
                        if (revision !== scaleRevision.current || !model_scale || model_scale <= 0) return;
                        userScaleMultiplierRef.current = model_scale;
                        setScaleMultiplier(model_scale);
                    }).catch(console.error);
                }
            }

            if (typeof cfg.render_fps === "number") {
                setRenderFps(cfg.render_fps);
            }
        });

        void unlisten.then(syncVisibility).catch(console.error);
        return () => {
            disposed = true;
            window.clearTimeout(releaseTimer);
            window.removeEventListener("focus", syncVisibility);
            scaleRevision.current++;
            unlisten.then(fn => fn()).catch(console.error);
        };
    }, [currentWindow]);

    // savePetConfig replaces the whole snapshot. Serialize read + write, not just
    // the write, and discard reads overtaken by a newer gesture or settings event.
    const saveGeometry = useCallback((
        patch: { model_scale: number } | { window_width: number; window_height: number } | { position_x: number; position_y: number },
        current: () => boolean,
    ) => {
        geometryWrite.current = geometryWrite.current.then(async () => {
            while (current()) {
                const revision = configRevision.current;
                const cfg = await commands.getPetConfig();
                if (!current()) return;
                if (revision !== configRevision.current) continue;
                await commands.savePetConfig({ ...cfg, ...patch });
                return;
            }
        }).catch(error => console.error("[PetWindow] Failed to save geometry:", error));
        return geometryWrite.current;
    }, []);

    const saveSize = useCallback((revision: number, width: number, height: number) =>
        saveGeometry({ window_width: width, window_height: height }, () => revision === sizeRevision.current),
    [saveGeometry]);

    const handleModelLoaded = useCallback(async (bounds: { width: number; height: number }) => {
        if (sizeRevision.current !== 0) return;
        const revision = ++sizeRevision.current;
        const width = Math.ceil(bounds.width + 30);
        const height = Math.ceil(bounds.height + 30);
        setCanvasSize({ width, height });
        try {
            await commands.resizePetWindow(width, height);
            void saveSize(revision, width, height);
        } catch (error) {
            if (revision === sizeRevision.current) sizeRevision.current = 0;
            console.error("[PetWindow] Failed to resize window:", error);
        }
    }, [saveSize]);

    // Keep ref in sync for use in native event listeners
    useEffect(() => {
        isDragModeRef.current = isDragMode;
        isResizeModeRef.current = isResizeMode;
    }, [isDragMode, isResizeMode]);

    // Resize mode: drag edges to resize window + Ctrl+Wheel to fine-tune model scale
    useEffect(() => {
        if (!isResizeMode) return;
        currentWindow.setResizable(true).catch(console.error);

        const EDGE_SIZE = 10; // px from edge to detect resize

        const detectEdge = (e: MouseEvent): 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw' | null => {
            const rect = document.body.getBoundingClientRect();
            const x = e.clientX;
            const y = e.clientY;

            const nearTop = y < EDGE_SIZE;
            const nearBottom = y > rect.height - EDGE_SIZE;
            const nearLeft = x < EDGE_SIZE;
            const nearRight = x > rect.width - EDGE_SIZE;

            if (nearTop && nearLeft) return 'nw';
            if (nearTop && nearRight) return 'ne';
            if (nearBottom && nearLeft) return 'sw';
            if (nearBottom && nearRight) return 'se';
            if (nearTop) return 'n';
            if (nearBottom) return 's';
            if (nearLeft) return 'w';
            if (nearRight) return 'e';
            return null;
        };

        const getCursor = (edge: ReturnType<typeof detectEdge>): string => {
            if (!edge) return 'default';
            const cursors = {
                n: 'ns-resize',
                s: 'ns-resize',
                e: 'ew-resize',
                w: 'ew-resize',
                ne: 'nesw-resize',
                nw: 'nwse-resize',
                se: 'nwse-resize',
                sw: 'nesw-resize',
            };
            return cursors[edge];
        };

        const getResizeDirection = (edge: NonNullable<ReturnType<typeof detectEdge>>): ResizeDirection => {
            const directions: Record<NonNullable<ReturnType<typeof detectEdge>>, ResizeDirection> = {
                n: "North", s: "South", e: "East", w: "West",
                ne: "NorthEast", nw: "NorthWest", se: "SouthEast", sw: "SouthWest",
            };
            return directions[edge];
        };

        const handleMouseMove = (e: MouseEvent) => {
            const edge = detectEdge(e);
            document.body.style.cursor = getCursor(edge);
        };

        const handleMouseDown = async (e: MouseEvent) => {
            const edge = detectEdge(e);
            if (edge) {
                e.preventDefault();
                try {
                    await currentWindow.startResizeDragging(getResizeDirection(edge));
                } catch (err) {
                    console.error("[PetWindow] startResizeDragging failed:", err);
                }
            }
        };

        const handleMouseUp = () => {
            document.body.style.cursor = 'default';
        };

        const handleWheel = (e: WheelEvent) => {
            if (e.ctrlKey) {
                e.preventDefault();

                const delta = e.deltaY > 0 ? -0.02 : 0.02;
                const nextMultiplier = Math.max(0.5, Math.min(2.5, userScaleMultiplierRef.current + delta));
                scaleRevision.current++;
                userScaleMultiplierRef.current = nextMultiplier;
                setScaleMultiplier(nextMultiplier);

                const patch = { model_scale: nextMultiplier };
                pendingScale.current = patch;
                void saveGeometry(patch, () => pendingScale.current === patch).then(() => {
                    if (pendingScale.current === patch) pendingScale.current = null;
                });
            }
        };

        document.addEventListener('mousemove', handleMouseMove);
        document.addEventListener('mousedown', handleMouseDown);
        document.addEventListener('mouseup', handleMouseUp);
        document.addEventListener('wheel', handleWheel, { passive: false });

        return () => {
            currentWindow.setResizable(false).catch(console.error);
            document.removeEventListener('mousemove', handleMouseMove);
            document.removeEventListener('mousedown', handleMouseDown);
            document.removeEventListener('mouseup', handleMouseUp);
            document.removeEventListener('wheel', handleWheel);
            document.body.style.cursor = 'default';
        };
    }, [currentWindow, isResizeMode, saveGeometry]);

    // Save window size after native resize completes
    useEffect(() => {
        if (!isResizeMode) return;

        let closed = false;
        let saveTimer: ReturnType<typeof setTimeout> | undefined;
        let pendingSave: (() => void) | undefined;
        const flush = () => {
            clearTimeout(saveTimer);
            pendingSave?.();
            pendingSave = undefined;
        };

        let unlisten: (() => void) | undefined;
        currentWindow.onResized(({ payload: size }) => {
            if (closed) return;
            const revision = ++sizeRevision.current;
            void currentWindow.scaleFactor().then(factor => {
                if (revision !== sizeRevision.current) return;
                const logicalSize = size.toLogical(factor);
                const width = Math.round(logicalSize.width);
                const height = Math.round(logicalSize.height);
                setCanvasSize({ width, height });
                pendingSave = () => { void saveSize(revision, width, height); };
                clearTimeout(saveTimer);
                // The last native event may finish converting after mode exit.
                if (closed) flush();
                else saveTimer = setTimeout(flush, 150);
            }).catch(error => {
                console.error("[PetWindow] Failed to convert resized window size to logical pixels:", error);
            });
        }).then(stop => {
            if (closed) stop();
            else unlisten = stop;
        }).catch(console.error);

        return () => {
            closed = true;
            flush();
            unlisten?.();
        };
    }, [currentWindow, isResizeMode, saveSize]);

    // Right-click: short click for menu, drag for window move
    useEffect(() => {
        let dragStartPos: { x: number; y: number; scale: number; position: Promise<PhysicalPosition | null> } | null = null;
        let windowStartPos: PhysicalPosition | null = null;
        let latestDrop = 0;
        let hasMoved = false;
        let pendingWindowPos: { x: number; y: number } | null = null;
        let moveRafId: number | null = null;
        let moveInFlight = false;

        const flushWindowMove = async () => {
            moveRafId = null;
            if (!pendingWindowPos || moveInFlight) return;

            const nextPos = pendingWindowPos;
            pendingWindowPos = null;
            moveInFlight = true;

            try {
                await currentWindow.setPosition(new PhysicalPosition(nextPos.x, nextPos.y));
            } catch (e) {
                console.error("[PetWindow] Failed to set position:", e);
            } finally {
                moveInFlight = false;
                if (pendingWindowPos && isDragModeRef.current && moveRafId === null) {
                    moveRafId = requestAnimationFrame(() => {
                        void flushWindowMove();
                    });
                }
            }
        };

        const scheduleWindowMove = (x: number, y: number) => {
            pendingWindowPos = { x, y };
            if (moveRafId !== null || moveInFlight) return;

            moveRafId = requestAnimationFrame(() => {
                void flushWindowMove();
            });
        };

        const handleMouseDown = async (e: MouseEvent) => {
            if (e.button === 2) { // Right button
                e.preventDefault();
                e.stopPropagation();
                const start = {
                    x: e.screenX, y: e.screenY,
                    // MouseEvent screen coordinates are CSS pixels; the native
                    // window position uses physical pixels. Keep the gesture
                    // in its starting webview's scale, including the final drop.
                    scale: window.devicePixelRatio,
                    position: currentWindow.outerPosition().catch(error => {
                        console.error("[PetWindow] Failed to get window position:", error);
                        return null;
                    }),
                };
                dragStartPos = start;
                windowStartPos = null;
                hasMoved = false;
                rightClickStartRef.current = { x: e.clientX, y: e.clientY };

                const pos = await start.position;
                if (!pos || dragStartPos !== start) return;
                windowStartPos = pos;

                // Enter drag mode
                setIsDragMode(true);
                isDragModeRef.current = true;
            }
        };

        const handleMouseMove = (e: MouseEvent) => {
            if (dragStartPos) {
                const dx = e.screenX - dragStartPos.x;
                const dy = e.screenY - dragStartPos.y;

                // If moved more than 5px, consider it a drag
                if (Math.abs(dx) > 5 || Math.abs(dy) > 5) {
                    hasMoved = true;
                    if (!windowStartPos) return;

                    // Move window
                    const newX = windowStartPos.x + Math.round(dx * dragStartPos.scale);
                    const newY = windowStartPos.y + Math.round(dy * dragStartPos.scale);
                    scheduleWindowMove(newX, newY);
                }
            }
        };

        const handleMouseUp = async (e: MouseEvent) => {
            if (e.button === 2) {
                e.preventDefault();
                e.stopPropagation();

                const start = dragStartPos;
                const click = rightClickStartRef.current;
                if (!start || !click) return;

                // Release this gesture before any IPC. A new press may arrive
                // while the origin or final window position is still pending.
                setIsDragMode(false);
                isDragModeRef.current = false;
                dragStartPos = null;
                windowStartPos = null;
                pendingWindowPos = null;
                rightClickStartRef.current = null;
                if (moveRafId !== null) {
                    cancelAnimationFrame(moveRafId);
                    moveRafId = null;
                }

                if (!hasMoved) {
                    setContextMenu({ visible: true, x: click.x, y: click.y });
                    return;
                }

                const drop = ++latestDrop;
                const origin = await start.position;
                if (!origin || drop !== latestDrop || dragStartPos) return;
                const finalX = origin.x + Math.round((e.screenX - start.x) * start.scale);
                const finalY = origin.y + Math.round((e.screenY - start.y) * start.scale);
                try {
                    await currentWindow.setPosition(new PhysicalPosition(finalX, finalY));
                    if (drop !== latestDrop) return;
                    await saveGeometry({ position_x: finalX, position_y: finalY }, () => drop === latestDrop);
                } catch (error) {
                    console.error("[PetWindow] Failed to finalize position:", error);
                }
            }
        };

        const handleContextMenu = (e: MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
        };

        // Use capture phase to intercept before canvas
        document.addEventListener("mousedown", handleMouseDown, true);
        document.addEventListener("mousemove", handleMouseMove, true);
        document.addEventListener("mouseup", handleMouseUp, true);
        document.addEventListener("contextmenu", handleContextMenu, true);

        return () => {
            dragStartPos = null;
            pendingWindowPos = null;
            latestDrop++;
            if (moveRafId !== null) {
                cancelAnimationFrame(moveRafId);
            }
            document.removeEventListener("mousedown", handleMouseDown, true);
            document.removeEventListener("mousemove", handleMouseMove, true);
            document.removeEventListener("mouseup", handleMouseUp, true);
            document.removeEventListener("contextmenu", handleContextMenu, true);
        };
    }, [currentWindow, saveGeometry]);

    // Native pointerup for drag exit — removed, now handled in enterDragMode
    // useEffect(() => {
    //     const handler = () => {
    //         if (isDragModeRef.current) {
    //             setTimeout(exitDragMode, 100);
    //         }
    //     };
    //     document.addEventListener("pointerup", handler);
    //     return () => document.removeEventListener("pointerup", handler);
    // }, []);

    // Make PIXI canvas transparent via CSS injection + disable canvas pointer events for right-click
    useEffect(() => {
        const style = document.createElement("style");
        style.textContent = `
            * { margin: 0; padding: 0; box-sizing: border-box; }
            html, body, #root {
                width: 100%;
                height: 100%;
                background: transparent !important;
                overflow: hidden;
            }
            canvas {
                pointer-events: none;
                background: transparent !important;
                display: block;
            }
        `;
        document.head.appendChild(style);

        return () => {
            document.head.removeChild(style);
        };
    }, []);

    // Focus when the input has actually mounted, for both the public menu
    // entry and the existing inter-window event.
    useEffect(() => {
        if (chatInputVisible && !isStreaming) inputRef.current?.focus();
    }, [chatInputVisible, isStreaming]);

    // Keep the existing cross-window toggle for compatible callers.
    useEffect(() => {
        const unlisten = events.toggleChatInput.listen(() => {
            setChatInputVisible(v => !v);
        });
        return () => { unlisten.then(fn => fn()); };
    }, []);

    // exitDragMode removed — now handled inline in long press handler

    const handleSendChat = useCallback(async () => {
        if (!chatInput.trim()) return;
        setChatInput("");
        setChatInputVisible(false);
        await sendMessage(chatInput);
    }, [chatInput, sendMessage]);

    const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") void handleSendChat();
        if (e.key === "Escape") setChatInputVisible(false);
    }, [handleSendChat]);

    const contextMenuItems = useMemo(() => [
        { id: "pet-open-chat", label: t("chat.actions.open"), onClick: () => setChatInputVisible(true) },
        {
            label: isResizeMode ? "退出调整大小模式" : "调整窗口大小",
            onClick: () => {
                setIsResizeMode(!isResizeMode);
                setContextMenu(m => ({ ...m, visible: false }));
            }
        },
        { label: "隐藏悬浮模型", onClick: () => commands.hidePetWindow().catch(console.error) },
        {
            label: "打开主界面",
            onClick: () => events.showMainWindow.emit().catch(console.error),
        },
    ], [isResizeMode, t]);

    return (
        <div style={{ width: "100vw", height: "100vh", position: "relative", overflow: "hidden", background: "transparent" }}>
            {/* Drag overlay — always present but only visible in drag mode */}
            <div
                data-tauri-drag-region
                style={{
                    position: "absolute",
                    inset: 0,
                    zIndex: isDragMode ? 100 : -1,
                    pointerEvents: isDragMode ? "auto" : "none",
                    cursor: isDragMode ? "grab" : "default",
                    background: "transparent",
                }}
            >
                {isDragMode && (
                    <div style={{
                        position: "absolute",
                        bottom: "16px",
                        left: "50%",
                        transform: "translateX(-50%)",
                        background: "rgba(0,0,0,0.6)",
                        color: "#fff",
                        borderRadius: "8px",
                        padding: "6px 14px",
                        fontSize: "12px",
                        backdropFilter: "blur(8px)",
                        pointerEvents: "none",
                    }}>
                        拖动中 · 松手退出
                    </div>
                )}
            </div>

            {/* Resize mode indicator and border */}
            {isResizeMode && (
                <>
                    {/* Red border overlay */}
                    <div style={{
                        position: "absolute",
                        inset: 0,
                        border: "2px solid rgba(255, 0, 0, 0.6)",
                        pointerEvents: "none",
                        zIndex: 150,
                    }} />

                    {/* Instruction tooltip */}
                    <div style={{
                        position: "absolute",
                        top: "16px",
                        left: "50%",
                        transform: "translateX(-50%)",
                        background: "rgba(0,0,0,0.7)",
                        color: "#fff",
                        borderRadius: "8px",
                        padding: "8px 16px",
                        fontSize: "12px",
                        backdropFilter: "blur(8px)",
                        pointerEvents: "none",
                        zIndex: 200,
                        textAlign: "center",
                    }}>
                        <div>调整大小模式</div>
                        <div style={{ fontSize: "11px", marginTop: "4px", opacity: 0.8 }}>
                            拖动边缘调整窗口大小 · Ctrl+滚轮微调模型
                        </div>
                    </div>
                </>
            )}

            {/* Wait for the saved scale before mounting the avatar. */}
            <div
                hidden={stageState !== "visible"}
                onPointerEnter={() => setHovered(true)}
                onPointerLeave={() => setHovered(false)}
                style={{ position: "absolute", inset: 0, pointerEvents: isDragMode ? "none" : "auto" }}
            >
                {configLoaded && selectionReady && stageState !== "released" && <AvatarStage
                    model={model}
                    backgroundAlpha={0}
                    displayMode="full"
                    gazeTracking={gazeTracking}
                    fixedSize={canvasSize ?? (model?.kind === "vrm"
                        ? { width: window.innerWidth, height: window.innerHeight }
                        : undefined)}
                    scaleMultiplier={scaleMultiplier}
                    maxFps={frameLimit}
                    idle={!active && renderFps > 0}
                    onModelLoaded={handleModelLoaded}
                />}
            </div>

            {/* Chat input overlay */}
            {chatInputVisible && (
                <div
                    style={{
                        position: "fixed", inset: 0, zIndex: 60,
                        display: "flex", alignItems: "flex-end",
                        justifyContent: "center", paddingBottom: "20px",
                    }}
                    onClick={(e) => { if (e.target === e.currentTarget) setChatInputVisible(false); }}
                >
                    <div style={{
                        display: "flex", gap: "8px",
                        width: "calc(100% - 24px)",
                        background: "rgba(20,20,30,0.92)", borderRadius: "12px",
                        padding: "10px", border: "1px solid rgba(255,255,255,0.12)",
                        backdropFilter: "blur(12px)", boxSizing: "border-box",
                    }}>
                        <input
                            id="pet-chat-input"
                            ref={inputRef}
                            value={chatInput}
                            onChange={e => setChatInput(e.target.value)}
                            onKeyDown={handleKeyDown}
                            placeholder={t("chat.input.placeholder")}
                            disabled={isStreaming}
                            style={{
                                flex: 1, minWidth: 0, background: "transparent", border: "none", outline: "none",
                                color: "#fff", fontSize: "13px",
                            }}
                        />
                        <button
                            onClick={handleSendChat}
                            disabled={isStreaming || !chatInput.trim()}
                            style={{
                                flexShrink: 0,
                                background: "rgba(255,255,255,0.15)", border: "none", borderRadius: "8px",
                                color: "#fff", padding: "4px 12px", cursor: "pointer", fontSize: "12px",
                            }}
                        >
                            {t("settings.pet.send_message")}
                        </button>
                    </div>
                </div>
            )}

            {/* Context menu */}
            <PetContextMenu
                visible={contextMenu.visible}
                x={contextMenu.x}
                y={contextMenu.y}
                onClose={() => setContextMenu(m => ({ ...m, visible: false }))}
                items={contextMenuItems}
            />
        </div>
    );
}
