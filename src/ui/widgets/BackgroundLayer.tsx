import { createRef, useEffect, useMemo, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { clsx } from "clsx";
import type { BackgroundLight } from "@/features/avatar/AvatarStage";
import { DEFAULT_BACKGROUND_URL } from "./background-asset-url";

interface BackgroundLayerProps {
    imageUrl: string | null;
    blur: boolean;
    blurAmount: number;
    onLightSample?: (sample: BackgroundLight | null) => void;
}

function sampleBackground(image: HTMLImageElement) {
    try {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 8;
        const context = canvas.getContext("2d");
        if (!context) return null;
        context.drawImage(image, 0, 0, 8, 8);
        const { data } = context.getImageData(0, 0, 8, 8);
        let red = 0, green = 0, blue = 0, weight = 0;
        for (let i = 0; i < data.length; i += 4) {
            const alpha = data[i + 3];
            red += data[i] * alpha;
            green += data[i + 1] * alpha;
            blue += data[i + 2] * alpha;
            weight += 255 * alpha;
        }
        return weight ? { red: red / weight, green: green / weight, blue: blue / weight } : null;
    } catch {
        // Cross-origin images can be displayed even when pixel reads are blocked.
        return null;
    }
}

export default function BackgroundLayer({ imageUrl, blur, blurAmount, onLightSample }: BackgroundLayerProps) {
    // Keep the requested identity separate from the displayed fallback. A
    // failed image must not reselect itself on an unrelated render.
    const [presentation, setPresentation] = useState({ requested: imageUrl, url: imageUrl, fadeKey: 0 });
    const { requested, url: displayUrl, fadeKey } = presentation;
    // Outgoing and incoming images coexist during the crossfade.
    const imageRef = useMemo(() => createRef<HTMLImageElement>(), [fadeKey]);

    useEffect(() => {
        setPresentation(current => current.requested === imageUrl ? current : {
            requested: imageUrl, url: imageUrl, fadeKey: current.fadeKey + 1,
        });
    }, [imageUrl]);

    function handleImageError() {
        setPresentation(current => {
            // An outgoing crossfade may complete or fail after the new scene.
            if (current.fadeKey !== fadeKey || current.requested !== imageUrl || !current.url) return current;
            return {
                ...current,
                url: current.url === DEFAULT_BACKGROUND_URL ? null : DEFAULT_BACKGROUND_URL,
                fadeKey: current.fadeKey + 1,
            };
        });
    }

    useEffect(() => {
        if (!onLightSample || requested !== imageUrl) return;
        const image = imageRef.current;
        if (!image) {
            onLightSample(null);
            return;
        }
        const sample = () => onLightSample(sampleBackground(image));
        const reset = () => onLightSample(null);
        if (image.complete) {
            if (image.naturalWidth) sample();
            else reset();
            return;
        }
        image.addEventListener("load", sample);
        image.addEventListener("error", reset);
        return () => {
            image.removeEventListener("load", sample);
            image.removeEventListener("error", reset);
        };
    }, [displayUrl, imageUrl, requested, imageRef, onLightSample]);

    if (!displayUrl) return null;

    // Tauri serves packaged character backgrounds from a separate, CORS-enabled
    // asset origin. Leave ordinary remote images in their original display mode.
    const localAsset = /^(?:https?:\/\/asset\.localhost|asset:\/\/localhost)\//i.test(displayUrl);
    return (
        <div className="absolute inset-0 z-0 overflow-hidden">
            <AnimatePresence mode="sync">
                <motion.div
                    key={fadeKey}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 1.2, ease: "easeInOut" }}
                    className="absolute inset-0"
                >
                    <img
                        ref={imageRef}
                        crossOrigin={onLightSample && localAsset ? "anonymous" : undefined}
                        src={displayUrl}
                        onError={handleImageError}
                        alt=""
                        className={clsx(
                            "w-full h-full object-cover",
                            blur && "transition-[filter] duration-500"
                        )}
                        style={{
                            filter: blur ? `blur(${blurAmount}px)` : "none",
                            // Scale up slightly when blurred to hide edge artifacts
                            transform: blur ? "scale(1.05)" : "scale(1)",
                        }}
                        draggable={false}
                    />
                    {/* Keep UI readable without making the default scene feel muddy. */}
                    <div className="absolute inset-0 bg-black/25" />
                </motion.div>
            </AnimatePresence>
        </div>
    );
}
