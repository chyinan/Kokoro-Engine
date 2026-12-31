// pattern: Imperative Shell

import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { db } from "../../lib/db";
import { isBackgroundImage } from "../../lib/background-images";
import { DEFAULT_BACKGROUND_URL } from "../widgets/background-asset-url";

export type RotationMode = "sequential" | "random";
export type BackgroundMode = "slideshow" | "generated" | "static";

export interface BackgroundConfig {
    enabled: boolean;
    blur: boolean;
    blurAmount: number; // px
    interval: number;   // seconds
    rotation: RotationMode;
    mode: BackgroundMode;
}

export const DEFAULT_BACKGROUND_CONFIG: BackgroundConfig = {
    enabled: true,
    blur: false,
    blurAmount: 8,
    interval: 30,
    rotation: "sequential",
    mode: "static",
};

type StoredBackgroundImage = { id: number; url: string };

export function normalizeBackgroundConfigForImageCount(config: BackgroundConfig, imageCount: number | null): BackgroundConfig {
    if (imageCount === 0 && config.mode === "slideshow") {
        return { ...config, mode: "static" };
    }

    return config;
}

function loadConfig(): BackgroundConfig {
    try {
        const raw = localStorage.getItem("kokoro_bg_config");
        if (raw) return { ...DEFAULT_BACKGROUND_CONFIG, ...JSON.parse(raw) };
    } catch { /* ignore */ }
    return { ...DEFAULT_BACKGROUND_CONFIG };
}

function saveConfig(config: BackgroundConfig) {
    localStorage.setItem("kokoro_bg_config", JSON.stringify(config));
}

export function useBackgroundSlideshow() {
    const [config, setConfigState] = useState<BackgroundConfig>(loadConfig);
    const [storedImages, setStoredImages] = useState<StoredBackgroundImage[]>([]);
    const storedImagesRef = useRef<StoredBackgroundImage[]>([]);
    const [imagesLoaded, setImagesLoaded] = useState(false);
    const library = useRef<{ pending: Promise<unknown> } | null>(null);

    // Derived URL string array for consumption
    const images = useMemo(() => storedImages.map(img => img.url), [storedImages]);

    const [currentIndex, setCurrentIndex] = useState(0);
    const [currentUrl, setCurrentUrl] = useState<string | null>(null);
    const currentUrlRef = useRef<string | null>(null);
    const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const indexRef = useRef(0);

    // Load images from DB on mount
    useEffect(() => {
        let active = true;

        async function loadImages() {
            try {
                const items = await db.getAllImages();
                if (!active) return;

                const loaded = items.map(item => ({
                    id: item.id,
                    url: URL.createObjectURL(item.blob)
                }));
                storedImagesRef.current = loaded;
                setStoredImages(loaded);
                setImagesLoaded(true);

                if (loaded.length === 0) {
                    setConfigState(prev => {
                        const next = normalizeBackgroundConfigForImageCount(prev, 0);
                        if (next === prev) return prev;
                        saveConfig(next);
                        return next;
                    });
                }
            } catch (error) {
                // A failed read cannot tell us that the library is empty.
                // Keep the saved mode until we have a successful image count.
                console.error("Failed to load background images:", error);
            }
        }

        library.current = { pending: loadImages() };

        return () => {
            active = false;
            library.current = null;
            storedImagesRef.current.forEach(img => URL.revokeObjectURL(img.url));
            storedImagesRef.current = [];
        };
    }, []);

    useEffect(() => {
        currentUrlRef.current = currentUrl;
    }, [currentUrl]);

    // A partial list after a failed read cannot establish that the library is empty.
    const imageCount = imagesLoaded ? images.length : null;

    // Persist config changes
    const setConfig = useCallback((update: Partial<BackgroundConfig>) => {
        setConfigState(prev => {
            const merged = { ...prev, ...update };
            const next = normalizeBackgroundConfigForImageCount(merged, imageCount);
            saveConfig(next);
            return next;
        });
    }, [imageCount]);

    // Keep clear and import in click order, even if the previous batch failed.
    const enqueueBatch = useCallback(<T,>(operation: (active: () => boolean) => Promise<T>) => {
        const current = library.current;
        const run = () => operation(() => current !== null && current === library.current);
        if (!current) return run();
        const result = current.pending.then(run, run);
        current.pending = result;
        return result;
    }, []);

    const importFiles = useCallback((fileList: FileList | readonly File[]) => {
        // Copy before the first await, since WebView2 can clear the file input.
        const files = Array.from(fileList).filter(isBackgroundImage);
        return enqueueBatch(async active => {
            const added: { id: number; file: File }[] = [];
            for (const file of files) {
                if (!active()) break;
                try {
                    const id = await db.addImage(file);
                    added.push({ id, file });
                } catch (e) {
                    console.error("Failed to save image to DB:", e);
                }
            }
            if (added.length && active()) {
                const items = added.map(({ id, file }) => ({ id, url: URL.createObjectURL(file) }));
                storedImagesRef.current = [...storedImagesRef.current, ...items];
                setStoredImages(storedImagesRef.current);
            }
            return added.length;
        });
    }, [enqueueBatch]);

    // Remove a single image
    const removeImage = useCallback(async (index: number) => {
        const item = storedImagesRef.current[index];
        if (!item) {
            throw new Error(`Image not found at index ${index}`);
        }

        try {
            await db.deleteImage(item.id);
            // Other removals may have completed while IndexedDB was busy.
            const currentImages = storedImagesRef.current;
            const removedIndex = currentImages.findIndex(image => image.id === item.id);
            if (removedIndex < 0) return;
            URL.revokeObjectURL(item.url);

            const remainingImages = currentImages.filter((_, i) => i !== removedIndex);
            storedImagesRef.current = remainingImages;
            setStoredImages(remainingImages);

            const wasCurrent = currentUrlRef.current === item.url;
            let nextIndex = indexRef.current;
            if (remainingImages.length === 0) {
                indexRef.current = 0;
                setCurrentIndex(0);
                currentUrlRef.current = null;
                setCurrentUrl(null);
            } else {
                if (wasCurrent) {
                    nextIndex = Math.min(removedIndex, remainingImages.length - 1);
                } else if (removedIndex < nextIndex) {
                    nextIndex -= 1;
                }
                indexRef.current = nextIndex;
                setCurrentIndex(nextIndex);
                if (wasCurrent) {
                    currentUrlRef.current = remainingImages[nextIndex].url;
                    setCurrentUrl(remainingImages[nextIndex].url);
                }
            }

            if (imagesLoaded && remainingImages.length === 0) {
                setConfigState(prev => {
                    const next = normalizeBackgroundConfigForImageCount(prev, 0);
                    if (next === prev) return prev;
                    saveConfig(next);
                    return next;
                });
            }
        } catch (e) {
            console.error("Failed to delete image:", e);
            throw e;
        }
    }, [imagesLoaded]);

    // Clear all images
    const clearImages = useCallback(() => enqueueBatch(async active => {
        if (!active()) return;
        try {
            await db.clearAll();
            if (!active()) return;
            storedImagesRef.current.forEach(img => URL.revokeObjectURL(img.url));
            storedImagesRef.current = [];
            setStoredImages([]);
            setImagesLoaded(true);
            indexRef.current = 0;
            setCurrentIndex(0);
            currentUrlRef.current = null;
            setCurrentUrl(null);
            setConfigState(prev => {
                const next = normalizeBackgroundConfigForImageCount(prev, 0);
                if (next === prev) return prev;
                saveConfig(next);
                return next;
            });
        } catch (e) {
            console.error("Failed to clear images:", e);
            throw e;
        }
    }), [enqueueBatch]);

    // Pick next image
    const nextImage = useCallback(() => {
        if (images.length === 0) {
            setCurrentUrl(null);
            return;
        }

        if (images.length === 1) {
            setCurrentUrl(images[0]);
            return;
        }

        let nextIdx: number;
        if (config.rotation === "random") {
            // Avoid showing the same image twice in a row
            do {
                nextIdx = Math.floor(Math.random() * images.length);
            } while (nextIdx === indexRef.current && images.length > 1);
        } else {
            nextIdx = (indexRef.current + 1) % images.length;
        }

        indexRef.current = nextIdx;
        setCurrentIndex(nextIdx);
        setCurrentUrl(images[nextIdx]);
    }, [images, config.rotation]);

    // Set initial image when images change
    useEffect(() => {
        if (images.length > 0 && !currentUrl) {
            const startIdx = config.rotation === "random"
                ? Math.floor(Math.random() * images.length)
                : 0;
            indexRef.current = startIdx;
            setCurrentIndex(startIdx);
            setCurrentUrl(images[startIdx]);
        } else if (images.length === 0) {
            setCurrentUrl(null);
        }
    }, [images.length]);

    // Slideshow timer
    useEffect(() => {
        if (timerRef.current) {
            clearInterval(timerRef.current);
            timerRef.current = null;
        }

        if (config.enabled && config.mode === "slideshow" && images.length > 1 && config.interval > 0) {
            timerRef.current = setInterval(nextImage, config.interval * 1000);
        }

        return () => {
            if (timerRef.current) clearInterval(timerRef.current);
        };
    }, [config.enabled, config.mode, config.interval, images.length, nextImage]);

    return {
        config,
        setConfig,
        images,
        currentUrl: config.enabled ? (currentUrl ?? DEFAULT_BACKGROUND_URL) : null,
        currentIndex,
        importFiles,
        removeImage,
        clearImages,
        nextImage,
        imageCount: images.length,
        imagesLoaded,
    };
}
