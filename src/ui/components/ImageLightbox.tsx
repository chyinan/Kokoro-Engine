// pattern: Imperative Shell
import { useState, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { X, ZoomIn, ZoomOut, RotateCw, RotateCcw } from "lucide-react";
import { useTranslation } from "react-i18next";

export interface ImageLightboxProps {
    imageUrl: string | null;
    onClose: () => void;
}

export function ImageLightbox({ imageUrl, onClose }: ImageLightboxProps) {
    const { t } = useTranslation();
    const dialog = useRef<HTMLDialogElement>(null);
    const closeButton = useRef<HTMLButtonElement>(null);
    const viewport = useRef<HTMLDivElement>(null);
    const [scale, setScale] = useState(1);
    const [rotation, setRotation] = useState(0);
    const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
    const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
    const drag = useRef<{ pointer: number; x: number; y: number; left: number; top: number } | null>(null);

    const reset = () => {
        setScale(1);
        setRotation(0);
    };

    useLayoutEffect(() => {
        if (!imageUrl) return;
        reset();
        setNaturalSize({ width: 0, height: 0 });
        drag.current = null;
        const modal = dialog.current!;
        const area = viewport.current!;
        const trigger = document.activeElement;
        if (typeof modal.showModal === "function") modal.showModal();
        else modal.setAttribute("open", "");
        closeButton.current?.focus({ preventScroll: true });
        const measure = () => setViewportSize({ width: area.clientWidth, height: area.clientHeight });
        measure();
        const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
        observer?.observe(area);
        const zoomWheel = (event: WheelEvent) => {
            if (!event.deltaY) return;
            event.preventDefault();
            setScale(prev => Math.max(0.5, Math.min(3.5, prev + (event.deltaY < 0 ? 0.15 : -0.15))));
        };
        area.addEventListener("wheel", zoomWheel, { passive: false });
        window.addEventListener("resize", measure);
        return () => {
            area.removeEventListener("wheel", zoomWheel);
            observer?.disconnect();
            window.removeEventListener("resize", measure);
            if (modal.open) {
                if (typeof modal.close === "function") modal.close();
                else modal.removeAttribute("open");
            }
            if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
        };
    }, [imageUrl]);

    // Size the layout box in the rotated coordinate space, not just its
    // painted transform. Scrollbars then reach every edge at any zoom.
    const swapped = rotation % 180 !== 0;
    const orientedWidth = swapped ? naturalSize.height : naturalSize.width;
    const orientedHeight = swapped ? naturalSize.width : naturalSize.height;
    const fit = orientedWidth && orientedHeight
        ? Math.min(1, viewportSize.width / orientedWidth, viewportSize.height / orientedHeight)
        : 0;
    const width = Math.floor(naturalSize.width * fit * scale);
    const height = Math.floor(naturalSize.height * fit * scale);
    const frameWidth = swapped ? height : width;
    const frameHeight = swapped ? width : height;
    const canPan = frameWidth > viewportSize.width || frameHeight > viewportSize.height;

    useLayoutEffect(() => {
        if (viewport.current) {
            const area = viewport.current;
            area.scrollLeft = Math.max(0, (area.scrollWidth - area.clientWidth) / 2);
            area.scrollTop = Math.max(0, (area.scrollHeight - area.clientHeight) / 2);
        }
    }, [frameWidth, frameHeight]);

    if (!imageUrl) return null;

    return createPortal(
        <dialog
            ref={dialog}
            data-testid="image-lightbox-backdrop"
            aria-label={t("chat.image.preview")}
            className="fixed inset-0 m-0 w-[100vw] h-[100dvh] max-w-none max-h-none overflow-hidden border-0 bg-black/90 p-4 text-white select-none"
            onClick={e => { if (e.target === e.currentTarget) onClose(); }}
            onCancel={e => { e.preventDefault(); onClose(); }}
            onKeyDown={e => {
                if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
                e.preventDefault();
                e.stopPropagation();
                if (!e.repeat) onClose();
            }}
        >
            <div className="flex h-full min-h-0 flex-col gap-2">
                <div className="flex shrink-0 items-center justify-end">
                    <div className="flex items-center gap-2 rounded-full border border-white/10 bg-slate-900/80 px-3 py-1.5 text-white/80">
                        <button type="button" onClick={() => setScale(prev => Math.min(prev + 0.25, 3.5))}
                            className="rounded-full p-1 hover:bg-white/10 hover:text-white"
                            title={t("chat.image.zoom_in", "放大")}>
                            <ZoomIn size={16} />
                        </button>
                        <button type="button" onClick={() => setScale(prev => Math.max(prev - 0.25, 0.5))}
                            className="rounded-full p-1 hover:bg-white/10 hover:text-white"
                            title={t("chat.image.zoom_out", "缩小")}>
                            <ZoomOut size={16} />
                        </button>
                        <button type="button" onClick={() => setRotation(prev => (prev + 90) % 360)}
                            className="rounded-full p-1 hover:bg-white/10 hover:text-white"
                            title={t("chat.image.rotate", "旋转")}>
                            <RotateCw size={16} />
                        </button>
                        <button type="button" onClick={reset}
                            className="rounded-full p-1 hover:bg-white/10 hover:text-white"
                            title={t("chat.image.reset", "重置")}>
                            <RotateCcw size={16} />
                        </button>
                        <span className="my-auto h-4 w-px bg-white/20" />
                        <button type="button" ref={closeButton} onClick={onClose}
                            className="rounded-full p-1 hover:bg-white/10 hover:text-red-400"
                            title={t("chat.actions.cancel", "关闭")}>
                            <X size={16} />
                        </button>
                    </div>
                </div>
                <div
                    ref={viewport}
                    data-testid="image-lightbox-viewport"
                    tabIndex={0}
                    aria-label={t("chat.image.preview")}
                    className="min-h-0 flex-1 overflow-auto"
                >
                    <div className="grid h-max min-h-full w-max min-w-full place-items-center"
                        onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
                        <div data-testid="image-lightbox-frame" style={{ width: frameWidth, height: frameHeight }}
                            className="relative">
                            <img
                                key={imageUrl}
                                src={imageUrl}
                                alt={t("chat.image.preview")}
                                draggable={false}
                                onLoad={e => setNaturalSize({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
                                style={{ width, height, transform: `translate(-50%, -50%) rotate(${rotation}deg)` }}
                                className={`absolute left-1/2 top-1/2 max-w-none object-contain ${canPan ? "cursor-grab active:cursor-grabbing" : ""}`}
                                data-testid="image-lightbox-img"
                                onPointerDown={e => {
                                    const area = viewport.current;
                                    if (!area || !canPan || e.button !== 0) return;
                                    drag.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, left: area.scrollLeft, top: area.scrollTop };
                                    e.currentTarget.setPointerCapture(e.pointerId);
                                }}
                                onPointerMove={e => {
                                    const area = viewport.current;
                                    const start = drag.current;
                                    if (!area || start?.pointer !== e.pointerId) return;
                                    area.scrollLeft = start.left + start.x - e.clientX;
                                    area.scrollTop = start.top + start.y - e.clientY;
                                }}
                                onLostPointerCapture={() => { drag.current = null; }}
                            />
                        </div>
                    </div>
                </div>
            </div>
        </dialog>,
        document.body
    );
}
