import { commands, events, type TranscriptionSegment } from "@/lib/generated/ipc";
import { useState, useRef, useCallback, useEffect } from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { isTauriEnvironment } from "../../utils/env";
import { startNativeMic } from "../../lib/kokoro-bridge";

export type { TranscriptionSegment } from "@/lib/generated/ipc";

const SNAPSHOT_INTERVAL = 2000; // 2s: ultra-fast provisional feedback
const FLUSH_WINDOW = 25000;      // 25s: force commit
const OVERLAP_SECONDS = 1.0;
const SAMPLE_RATE = 16000;
const SILENCE_MS_TO_STOP = 2500;
const SPEECH_RMS_THRESHOLD = 0.02;
type CaptureTransport = "web" | "native";

export enum VoiceState {
    Idle = "idle",
    Listening = "listening", // Active, streaming audio
    Processing = "processing", // Performing transient update
    Speaking = "speaking", // TTS active (used by UI for visualization)
    Error = "error"
}

export function useVoiceInput(
    onFinalTranscription: (text: string, incomplete?: true) => void,
    onPartialTranscription?: (text: string) => void,
) {
    const [state, setState] = useState<VoiceState>(VoiceState.Idle);
    const [volume, setVolume] = useState(0);
    const [partialText, setPartialText] = useState("");
    const [deviceLost, setDeviceLost] = useState(false);
    const captureLost = useRef(false);

    // Store confirmed segments (history) + current active segments
    const segmentsRef = useRef<TranscriptionSegment[]>([]);
    const lastPreview = useRef("");

    const audioContext = useRef<AudioContext | null>(null);
    const mediaStream = useRef<MediaStream | null>(null);
    const processor = useRef<ScriptProcessorNode | null>(null);
    const sourceNode = useRef<MediaStreamAudioSourceNode | null>(null);
    const nativeVolumeUnlisten = useRef<UnlistenFn | null>(null);
    const nativeAutoStopUnlisten = useRef<UnlistenFn | null>(null);
    const nativeDeviceLostUnlisten = useRef<UnlistenFn | null>(null);
    const nativeCaptureGeneration = useRef(0);
    const captureTransport = useRef<CaptureTransport | null>(null);

    const snapshotTimer = useRef<number | null>(null);
    const recordingGeneration = useRef(0);
    const snapshotSequence = useRef(0);
    const appliedSnapshotSequence = useRef(0);
    const lastFlushTime = useRef<number>(0);
    const isRunning = useRef(false);
    const starting = useRef(false);
    const mounted = useRef(false);

    // VAD auto-stop state
    const autoStopRef = useRef(false);
    const speechDetected = useRef(false);
    const silenceSinceMsRef = useRef<number | null>(null);
    const stopRef = useRef<(() => Promise<void>) | null>(null);

    const handleDeviceLost = useCallback(() => {
        if (!mounted.current || captureLost.current || (!starting.current && !isRunning.current)) return;
        captureLost.current = true;
        setDeviceLost(true);
        // A loss during startup is finalized once capture ownership has been established.
        if (isRunning.current) void stopRef.current?.();
    }, []);

    // ── Audio Processing Loop ─────────────────────────────────────────

    const handleSpeechActivity = useCallback((isSpeech: boolean) => {
        if (!autoStopRef.current) {
            return;
        }

        if (isSpeech) {
            speechDetected.current = true;
            silenceSinceMsRef.current = null;
            return;
        }

        if (!speechDetected.current) {
            return;
        }

        const now = Date.now();
        if (silenceSinceMsRef.current === null) {
            silenceSinceMsRef.current = now;
            return;
        }

        if (now - silenceSinceMsRef.current >= SILENCE_MS_TO_STOP) {
            speechDetected.current = false;
            silenceSinceMsRef.current = null;
            setTimeout(() => stopRef.current?.(), 0);
        }
    }, []);

    const processAudioChunk = useCallback((inputData: Float32Array) => {
        // 1. Calculate Volume for UI
        let sum = 0;
        // Optimization: sample every 8th point for RMS
        for (let i = 0; i < inputData.length; i += 8) {
            sum += inputData[i] * inputData[i];
        }
        const rms = Math.sqrt(sum / (inputData.length / 8));
        const db = 20 * Math.log10(rms);
        const vol = Math.max(0, (db + 60) * 2);
        setVolume(vol);

        // 2. VAD auto-stop
        handleSpeechActivity(rms > SPEECH_RMS_THRESHOLD);

        // 3. Send to Backend
        commands.processAudioChunk(Array.from(inputData))
            .catch(err => console.warn("Audio drop:", err));
    }, [handleSpeechActivity]);

    const cleanupWebCapture = useCallback(async () => {
        const stream = mediaStream.current;
        mediaStream.current = null;
        if (stream) {
            stream.getTracks().forEach(t => t.stop());
        }
        if (sourceNode.current) sourceNode.current.disconnect();
        if (processor.current) processor.current.disconnect();
        if (audioContext.current) {
            await audioContext.current.close();
        }

        mediaStream.current = null;
        sourceNode.current = null;
        processor.current = null;
        audioContext.current = null;
    }, []);

    const cleanupNativeCapture = useCallback(async () => {
        nativeCaptureGeneration.current++;
        if (nativeDeviceLostUnlisten.current) {
            nativeDeviceLostUnlisten.current();
            nativeDeviceLostUnlisten.current = null;
        }
        if (nativeVolumeUnlisten.current) {
            nativeVolumeUnlisten.current();
            nativeVolumeUnlisten.current = null;
        }
        if (nativeAutoStopUnlisten.current) {
            nativeAutoStopUnlisten.current();
            nativeAutoStopUnlisten.current = null;
        }
    }, []);

    const stopCapture = useCallback(async () => {
        if (captureTransport.current === "native") {
            try {
                await commands.stopNativeMic();
            } finally {
                await cleanupNativeCapture();
            }
            return;
        }

        await cleanupWebCapture();
    }, [cleanupNativeCapture, cleanupWebCapture]);

    const startWebCapture = useCallback(async () => {
        captureTransport.current = "web";
        const stream = await navigator.mediaDevices.getUserMedia({
            audio: {
                channelCount: 1,
                sampleRate: SAMPLE_RATE,
                echoCancellation: true,
                noiseSuppression: true
            }
        });

        mediaStream.current = stream;
        for (const track of stream.getAudioTracks()) {
            const onEnded = () => {
                if (mediaStream.current === stream) handleDeviceLost();
            };
            track.addEventListener("ended", onEnded, { once: true });
            if (track.readyState === "ended") onEnded();
        }
        const ctx = new window.AudioContext({ sampleRate: SAMPLE_RATE });
        audioContext.current = ctx;

        const src = ctx.createMediaStreamSource(stream);
        sourceNode.current = src;

        // Use ScriptProcessor (buffer 4096 ~= 256ms)
        const proc = ctx.createScriptProcessor(4096, 1, 1);
        proc.onaudioprocess = (e) => {
            if (!isRunning.current) return;
            processAudioChunk(e.inputBuffer.getChannelData(0));
        };

        src.connect(proc);
        proc.connect(ctx.destination);
        processor.current = proc;
    }, [handleDeviceLost, processAudioChunk]);

    const startNativeCapture = useCallback(async (onlyWhenChatIdle: boolean, canStart?: () => boolean) => {
        const generation = ++nativeCaptureGeneration.current;
        try {
            nativeDeviceLostUnlisten.current = await events.sttMicDeviceLost.listen(() => {
                if (nativeCaptureGeneration.current === generation) handleDeviceLost();
            });
            nativeAutoStopUnlisten.current = await events.sttMicAutoStop.listen(() => {
                if (!isRunning.current || !autoStopRef.current) return;
                setTimeout(() => stopRef.current?.(), 0);
            });
            nativeVolumeUnlisten.current = await events.sttMicVolume.listen((event) => {
                const payload = event.payload;
                const nextVolume =
                    typeof payload === "number"
                        ? payload
                        : typeof payload?.volume === "number"
                            ? payload.volume
                            : 0;
                setVolume(nextVolume);
            });
            if (mounted.current && (!canStart || canStart())) {
                if (await startNativeMic(autoStopRef.current, onlyWhenChatIdle)) {
                    captureTransport.current = "native";
                    return true;
                }
            }
            await cleanupNativeCapture();
            return false;
        } catch (error) {
            await cleanupNativeCapture();
            throw error;
        }
    }, [cleanupNativeCapture, handleDeviceLost]);

    // ── Streaming Logic ───────────────────────────────────────────────

    const performSnapshot = useCallback(async () => {
        if (!isRunning.current) return;

        try {
            // A new recording may already be running when this snapshot returns.
            const generation = recordingGeneration.current;
            const sequence = ++snapshotSequence.current;
            const result = await commands.snapshotAudioStream();
            // Slow requests can also be overtaken within the same recording.
            if (generation !== recordingGeneration.current || sequence <= appliedSnapshotSequence.current) return;
            // An empty result didn't update the preview. An earlier request may
            // still provide useful text if no newer transcript was applied.
            if (result.segments.length > 0 || result.text.trim()) {
                appliedSnapshotSequence.current = sequence;
            }

            // Merge logic:
            // 1. We have existing `segmentsRef.current`.
            // 2. We receive `result.segments` which has absolute timestamps (thanks to backend fix).
            // 3. We identify where the new segments start relative to our history.
            //    Since backend prunes, `result.segments` might start at t=50.0s.
            //    Our history might have segments up to t=55.0s.
            //    We should replace overlapping history with the new (likely more accurate) result.

            if (result.segments.length > 0) {
                const newSegments = result.segments;
                const firstNewStart = newSegments[0].start ?? 0;

                // Keep history that ends *before* the new segments start
                // (Give a small margin for float precision / overlap adjustment if needed)
                const keepHistory = segmentsRef.current.filter(s => (s.end ?? 0) < firstNewStart + 0.05);

                // Concatenate
                segmentsRef.current = [...keepHistory, ...newSegments];

                // Reconstruct full text
                const fullText = segmentsRef.current
                    .map(s => s.text)
                    .join("")
                    .trim();

                if (fullText) {
                    lastPreview.current = fullText;
                    setPartialText(fullText);
                    if (onPartialTranscription) {
                        onPartialTranscription(fullText);
                    }
                }
            } else if (result.text.trim()) {
                const fallbackText = result.text.trim();
                lastPreview.current = fallbackText;
                setPartialText(fallbackText);
                if (onPartialTranscription) {
                    onPartialTranscription(fallbackText);
                }
            }

            // Check if we need to flush (commit)
            const now = Date.now();
            if (now - lastFlushTime.current > FLUSH_WINDOW) {
                // Time to prune backend!
                // We DON'T clear our local segmentsRef, because we need to accumulate text.
                // We just tell backend to discard old raw audio to save RAM.
                await commands.pruneAudioBuffer(OVERLAP_SECONDS);
                if (generation === recordingGeneration.current) lastFlushTime.current = now;
            }

        } catch (e) {
            console.error("Snapshot failed:", e);
        }
    }, [onPartialTranscription]);

    // ── Start/Stop Control ────────────────────────────────────────────

    const start = useCallback(async (opts?: {
        autoStopOnSilence?: boolean;
        voiceInterrupt?: { isAllowed: () => boolean; onStarted: () => void };
    }) => {
        if (state !== VoiceState.Idle || starting.current || isRunning.current) return;
        const interrupt = opts?.voiceInterrupt;
        starting.current = true;
        captureLost.current = false;
        setDeviceLost(false);
        autoStopRef.current = opts?.autoStopOnSilence ?? false;

        try {
            if (interrupt) {
                // Desktop interrupt capture needs the backend admission check at
                // stream start. WebRTC cannot share that lock.
                if (!isTauriEnvironment() || !interrupt.isAllowed()
                    || !await startNativeCapture(true, interrupt.isAllowed)) return;
            } else {
                await commands.discardAudioStream();
                if (!mounted.current) return;
                if (isTauriEnvironment()) {
                    try {
                        if (!await startNativeCapture(false)) return;
                    } catch (nativeError) {
                        if (!mounted.current) return;
                        console.warn("[STT] Native mic start failed, falling back to WebRTC:", nativeError);
                        captureLost.current = false;
                        setDeviceLost(false);
                        await startWebCapture();
                    }
                } else {
                    await startWebCapture();
                }
            }
            if (!mounted.current || (interrupt && !interrupt.isAllowed())) {
                await stopCapture();
                captureTransport.current = null;
                return;
            }

            // Reset State
            interrupt?.onStarted();
            isRunning.current = true;
            lastFlushTime.current = Date.now();
            speechDetected.current = false;
            silenceSinceMsRef.current = null;
            setState(VoiceState.Listening);
            setPartialText("");
            segmentsRef.current = []; // Reset history
            lastPreview.current = "";

            // Start Snapshot Loop
            snapshotTimer.current = window.setInterval(performSnapshot, SNAPSHOT_INTERVAL);
            if (captureLost.current) void stopRef.current?.();

        } catch (err) {
            console.error("Failed to start mic:", err);
            await stopCapture().catch(() => undefined);
            captureTransport.current = null;
            // Startup failure must leave the control retryable.  The old Error
            // state was not handled by stop(), so a denied permission or a
            // missing device permanently locked the microphone button.
            setState(VoiceState.Idle);
        } finally {
            starting.current = false;
        }
    }, [state, performSnapshot, startNativeCapture, startWebCapture, stopCapture]);

    const stop = useCallback(async () => {
        if (!isRunning.current) return; // Guard against double-stop
        const interrupted = captureLost.current;
        isRunning.current = false;
        if (interrupted) {
            setState(VoiceState.Processing);
            setVolume(0);
        }
        recordingGeneration.current++;

        // cleanup timers
        if (snapshotTimer.current) {
            clearInterval(snapshotTimer.current);
            snapshotTimer.current = null;
        }

        try {
            await stopCapture();
        } catch (e) {
            console.error("Failed to stop capture transport:", e);
        }

        // Finalize: get last bit
        try {
            const result = await commands.completeAudioStream();

            // Same merge logic one last time
            if (result.segments.length > 0) {
                const newSegments = result.segments;
                const firstNewStart = newSegments[0].start ?? 0;
                const keepHistory = segmentsRef.current.filter(s => (s.end ?? 0) < firstNewStart + 0.05);
                segmentsRef.current = [...keepHistory, ...newSegments];
            }

            const fullText =
                segmentsRef.current.map(s => s.text).join("").trim() || result.text.trim();
            const retained = fullText || (interrupted ? lastPreview.current : "");
            if (retained) {
                if (interrupted) onFinalTranscription(retained, true);
                else onFinalTranscription(retained);
            }
        } catch (e) {
            console.error("Final transcription failed:", e);
            if (interrupted && lastPreview.current) {
                onFinalTranscription(lastPreview.current, true);
            }
        }

        captureTransport.current = null;
        speechDetected.current = false;
        silenceSinceMsRef.current = null;

        setState(VoiceState.Idle);
        setVolume(0);
        setPartialText("");
        segmentsRef.current = [];
        lastPreview.current = "";

    }, [onFinalTranscription, stopCapture]);

    // Keep stopRef in sync so VAD auto-stop can call the latest stop()
    useEffect(() => {
        stopRef.current = stop;
    }, [stop]);

    // Cleanup on unmount
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            if (isRunning.current) {
                stopRef.current?.();
            } else {
                cleanupNativeCapture();
            }
        };
    }, [cleanupNativeCapture]);

    return {
        state,
        volume,
        partialText,
        deviceLost,
        start,
        stop,
        isListening: state === VoiceState.Listening
    };
}
