import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { clsx } from "clsx";
import { AlertTriangle, Loader2, Video } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Select } from "@/components/ui/select";

type CameraPreviewIssue = "no_devices" | "permission_denied" | "unsupported" | "unavailable";

function getCameraPreviewIssue(error: unknown): CameraPreviewIssue {
    const name = error instanceof DOMException ? error.name : "";
    if (name === "NotFoundError" || name === "DevicesNotFoundError") return "no_devices";
    if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
        return "permission_denied";
    }
    return "unavailable";
}

interface VisionCameraPreviewProps {
    isActive: boolean;
    enabled: boolean;
    preferredDeviceId: string | null;
    onDeviceChange: (deviceId: string | null) => void;
}

export function VisionCameraPreview({ isActive, enabled, preferredDeviceId, onDeviceChange }: VisionCameraPreviewProps) {
    const { t } = useTranslation();
    const [cameraDevices, setCameraDevices] = useState<MediaDeviceInfo[]>([]);
    // Match CameraWatcher's exact device selection. Replacing an offline camera is explicit.
    const selectedDeviceId = preferredDeviceId || cameraDevices[0]?.deviceId || "";
    const showDevicePicker = cameraDevices.length > 1
        || (cameraDevices.length === 1 && cameraDevices[0].deviceId !== selectedDeviceId);
    const [cameraDevicesLoaded, setCameraDevicesLoaded] = useState(false);
    const [cameraPreviewLoading, setCameraPreviewLoading] = useState(false);
    const [cameraPreviewReady, setCameraPreviewReady] = useState(false);
    const [cameraPreviewIssue, setCameraPreviewIssue] = useState<CameraPreviewIssue | null>(null);
    const previewVideoRef = useRef<HTMLVideoElement>(null);
    const previewStreamRef = useRef<MediaStream | null>(null);
    const previewRequestIdRef = useRef(0);
    const enumerateRequestIdRef = useRef(0);
    // SettingsPanel keeps visited tabs mounted. Only the visible tab owns a preview.
    const previewEnabled = isActive && enabled;

    useEffect(() => {
        if (!previewEnabled) {
            previewRequestIdRef.current++;
            enumerateRequestIdRef.current++;
            stopPreview();
            setCameraDevicesLoaded(false);
            setCameraPreviewLoading(false);
            setCameraPreviewReady(false);
            setCameraPreviewIssue(null);
            return;
        }
        void enumerateDevices();
    }, [previewEnabled]);

    useEffect(() => {
        if (!previewEnabled) return;
        if (!cameraDevicesLoaded || cameraDevices.length === 0) return;
        void startPreview(selectedDeviceId);
    }, [selectedDeviceId, previewEnabled, cameraDevicesLoaded, cameraDevices.length]);

    async function enumerateDevices() {
        const requestId = ++enumerateRequestIdRef.current;
        stopPreview();
        setCameraDevicesLoaded(false);
        setCameraPreviewLoading(true);
        setCameraPreviewReady(false);
        setCameraPreviewIssue(null);

        if (!navigator.mediaDevices?.getUserMedia || !navigator.mediaDevices?.enumerateDevices) {
            if (requestId !== enumerateRequestIdRef.current) return;
            setCameraDevices([]);
            setCameraPreviewIssue("unsupported");
            setCameraPreviewLoading(false);
            setCameraDevicesLoaded(true);
            return;
        }

        try {
            // Request permission first so labels are populated
            const stream = await navigator.mediaDevices.getUserMedia({ video: true });
            stream.getTracks().forEach(t => t.stop());
            if (requestId !== enumerateRequestIdRef.current) return;
            const devices = await navigator.mediaDevices.enumerateDevices();
            if (requestId !== enumerateRequestIdRef.current) return;
            const videoDevices = devices.filter(d => d.kind === "videoinput");
            setCameraDevices(videoDevices);
            if (videoDevices.length === 0) setCameraPreviewIssue("no_devices");
        } catch (err) {
            if (requestId !== enumerateRequestIdRef.current) return;
            console.error("[VisionCameraPreview] enumerateDevices failed:", err);
            setCameraDevices([]);
            setCameraPreviewIssue(getCameraPreviewIssue(err));
        } finally {
            if (requestId === enumerateRequestIdRef.current) {
                setCameraPreviewLoading(false);
                setCameraDevicesLoaded(true);
            }
        }
    }

    async function startPreview(deviceId: string) {
        const requestId = ++previewRequestIdRef.current;
        stopPreview();
        setCameraPreviewLoading(true);
        setCameraPreviewReady(false);
        setCameraPreviewIssue(null);

        if (!navigator.mediaDevices?.getUserMedia) {
            if (requestId !== previewRequestIdRef.current) return;
            setCameraPreviewIssue("unsupported");
            setCameraPreviewLoading(false);
            return;
        }

        try {
            const constraints = deviceId
                ? { video: { deviceId: { exact: deviceId } } }
                : { video: true };
            const stream = await navigator.mediaDevices.getUserMedia(constraints);
            if (requestId !== previewRequestIdRef.current) {
                stream.getTracks().forEach(t => t.stop());
                return;
            }
            previewStreamRef.current = stream;
            if (previewVideoRef.current) {
                previewVideoRef.current.srcObject = stream;
                await previewVideoRef.current.play();
            }
            if (requestId === previewRequestIdRef.current) setCameraPreviewReady(true);
        } catch (err) {
            if (requestId !== previewRequestIdRef.current) return;
            console.error("[VisionCameraPreview] preview failed:", err);
            setCameraPreviewIssue(getCameraPreviewIssue(err));
            stopPreview();
        } finally {
            if (requestId === previewRequestIdRef.current) {
                setCameraPreviewLoading(false);
            }
        }
    }

    function stopPreview() {
        previewStreamRef.current?.getTracks().forEach(t => t.stop());
        previewStreamRef.current = null;
        if (previewVideoRef.current) previewVideoRef.current.srcObject = null;
    }

    // Also invalidate pending requests when the settings panel unmounts.
    useEffect(() => {
        return () => {
            previewRequestIdRef.current++;
            enumerateRequestIdRef.current++;
            stopPreview();
        };
    }, []);

    // Ensure preview stream remains attached to video element if stream is active
    useEffect(() => {
        if (
            previewVideoRef.current &&
            previewStreamRef.current &&
            previewVideoRef.current.srcObject !== previewStreamRef.current
        ) {
            previewVideoRef.current.srcObject = previewStreamRef.current;
            previewVideoRef.current.play().catch(() => {});
        }
    });

    return (
        <AnimatePresence>
            {enabled && (
                <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    exit={{ opacity: 0, height: 0 }}
                    className="space-y-2 pl-7"
                >
                    {/* Device picker */}
                    {showDevicePicker && (
                        <div className="space-y-1 pt-1">
                            <div className="flex items-center gap-2">
                                <Video size={14} strokeWidth={1.5} className="text-[var(--color-text-muted)]" />
                                <label className="text-sm text-[var(--color-text-primary)]">
                                    {t("settings.vision.camera.device.label")}
                                </label>
                            </div>
                            <Select
                                value={selectedDeviceId}
                                placeholder={t("settings.vision.camera.device.label")}
                                onChange={deviceId => onDeviceChange(deviceId || null)}
                                options={cameraDevices.map((d, index) => ({
                                    value: d.deviceId,
                                    label: d.label || `Camera ${index + 1}`,
                                }))}
                            />
                        </div>
                    )}

                    {/* Live preview */}
                    <div className="relative rounded-lg overflow-hidden border border-[var(--color-border)] bg-black aspect-video w-full mt-2">
                        <video
                            ref={previewVideoRef}
                            className={clsx(
                                "w-full h-full object-cover",
                                !cameraPreviewReady && "invisible"
                            )}
                            muted
                            playsInline
                        />
                        {!cameraPreviewReady && (
                            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[var(--color-bg-surface)] px-4 text-center">
                                {cameraPreviewLoading ? (
                                    <Loader2 size={20} className="animate-spin text-[var(--color-accent)]" />
                                ) : (
                                    <AlertTriangle size={20} className="text-[var(--color-warning)]" />
                                )}
                                <p className="text-sm font-heading font-semibold text-[var(--color-text-primary)]">
                                    {cameraPreviewLoading
                                        ? t("settings.vision.camera.feedback.loading")
                                        : t(`settings.vision.camera.feedback.${cameraPreviewIssue ?? "unavailable"}`)}
                                </p>
                            </div>
                        )}
                    </div>
                </motion.div>
            )}
        </AnimatePresence>
    );
}
