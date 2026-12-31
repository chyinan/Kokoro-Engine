// pattern: Imperative Shell

import { commands, events } from "@/lib/generated/ipc";
import { useRef, useCallback, useEffect, useState } from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { isTauriEnvironment } from "../../utils/env";

const SAMPLE_RATE = 16000;
const FRAME_SIZE = 1024;

const SPEECH_RMS_THRESHOLD = 0.01;
const SILENCE_RMS_THRESHOLD = 0.005;
const SPEECH_ONSET_FRAMES = 3;
const SILENCE_END_FRAMES = 24;
const MIN_SPEECH_FRAMES = 5;
const MAX_SPEECH_FRAMES = 125;

type WakeWordTransport = "web" | "native";
type DetectionMode = "wake_word" | "speech";

// Tauri unlisten can reject asynchronously. Stopping the microphone must still proceed.
async function releaseListener(unlisten: UnlistenFn) {
    try {
        await unlisten();
    } catch (error) {
        console.warn("[WakeWord] Failed to remove listener:", error);
    }
}

export interface WakeWordOptions {
    wakeWord?: string;
    enabled: boolean;
    /** Restart capture when the chat selection changes, even if listening stayed enabled. */
    sessionGeneration?: number;
    mode?: DetectionMode;
    onWakeWordDetected: (text?: string) => void;
}

export function useWakeWord({ wakeWord = "", enabled, mode = "wake_word", sessionGeneration, onWakeWordDetected }: WakeWordOptions) {
    const audioContextRef = useRef<AudioContext | null>(null);
    const mediaStreamRef = useRef<MediaStream | null>(null);
    const processorRef = useRef<ScriptProcessorNode | null>(null);
    const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
    const nativeDetectedUnlisten = useRef<UnlistenFn | null>(null);
    const nativeErrorUnlisten = useRef<UnlistenFn | null>(null);
    const transportRef = useRef<WakeWordTransport | null>(null);
    const isRunningRef = useRef(false);
    const detectionOwnerRef = useRef<number | null>(null);
    const captureGenerationRef = useRef(0);
    const startOwnerRef = useRef(0);
    const enabledRef = useRef(enabled);
    const startRef = useRef<(() => Promise<void>) | null>(null);
    const stopRef = useRef<(() => Promise<void>) | null>(null);
    const [error, setError] = useState<string | null>(null);
    const failureRef = useRef<string | null>(null);
    const failureCleanupRef = useRef<Promise<void> | null>(null);

    const speechFramesRef = useRef(0);
    const silenceFramesRef = useRef(0);
    const isRecordingRef = useRef(false);
    const clipBufferRef = useRef<number[]>([]);

    const wakeWordRef = useRef(wakeWord);
    const modeRef = useRef<DetectionMode>(mode);
    const onWakeWordDetectedRef = useRef(onWakeWordDetected);
    useEffect(() => {
        wakeWordRef.current = wakeWord;
    }, [wakeWord]);
    useEffect(() => {
        modeRef.current = mode;
    }, [mode]);
    useEffect(() => {
        onWakeWordDetectedRef.current = onWakeWordDetected;
    }, [onWakeWordDetected]);

    const cleanupWebCapture = useCallback(async () => {
        mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
        sourceRef.current?.disconnect();
        processorRef.current?.disconnect();
        const context = audioContextRef.current;

        mediaStreamRef.current = null;
        sourceRef.current = null;
        processorRef.current = null;
        audioContextRef.current = null;
        // A new session can start before the old context finishes closing.
        if (context) await context.close();
    }, []);

    const cleanupNativeCapture = useCallback(() => {
        if (nativeDetectedUnlisten.current) {
            void releaseListener(nativeDetectedUnlisten.current);
            nativeDetectedUnlisten.current = null;
        }
        if (nativeErrorUnlisten.current) {
            void releaseListener(nativeErrorUnlisten.current);
            nativeErrorUnlisten.current = null;
        }
    }, []);

    // A stale native start must always send a stop command.  The normal stop
    // path can legitimately return early after another cleanup cleared the
    // transport ref, while the Rust worker may still be finishing its start.
    const forceStopNativeCapture = useCallback(async (owner: number) => {
        try {
            await commands.stopNativeWakeWord(owner);
        } catch (error) {
            console.warn("[WakeWord] Failed to force-stop native wake word:", error);
        }
    }, []);

    const stop = useCallback(async () => {
        if (!isRunningRef.current && !transportRef.current) {
            return;
        }
        const owner = startOwnerRef.current;

        // Invalidate any getUserMedia/AudioContext setup that is still awaiting.
        captureGenerationRef.current += 1;
        isRunningRef.current = false;
        isRecordingRef.current = false;
        speechFramesRef.current = 0;
        silenceFramesRef.current = 0;
        clipBufferRef.current = [];

        // Release this session's listeners before a new start can replace them.
        const transport = transportRef.current;
        transportRef.current = null;
        if (transport === "native") {
            cleanupNativeCapture();
            await forceStopNativeCapture(owner);
        } else {
            await cleanupWebCapture();
        }
    }, [cleanupNativeCapture, cleanupWebCapture, forceStopNativeCapture]);

    const handleCaptureFailure = useCallback((message: string, owner: number) => {
        if (!enabledRef.current || owner !== startOwnerRef.current) return;
        failureRef.current = message;
        setError(message);
        // Release the failed stream first. Retry cannot race the old owner's stop.
        const cleanup = stopRef.current?.().catch(error =>
            console.warn("[WakeWord] Failed to close capture:", error)) ?? Promise.resolve();
        failureCleanupRef.current = cleanup;
    }, []);

    const retry = useCallback(async () => {
        const owner = startOwnerRef.current;
        await failureCleanupRef.current;
        if (!enabledRef.current || owner !== startOwnerRef.current || !failureRef.current) return;
        await startRef.current?.();
    }, []);

    const triggerWakeWordDetected = useCallback(async (text: string | undefined, owner: number) => {
        // Stopping capture doesn't replace the owner when listening is disabled
        // or unmounted. Recheck both the lifecycle and the owner after each wait.
        const current = () => enabledRef.current && owner === startOwnerRef.current;
        if (!current() || detectionOwnerRef.current === owner) return;

        detectionOwnerRef.current = owner;
        try {
            await stopRef.current?.();
            if (current()) onWakeWordDetectedRef.current(text);
        } finally {
            if (detectionOwnerRef.current === owner) detectionOwnerRef.current = null;
            if (current() && modeRef.current === "speech") {
                setTimeout(() => {
                    if (current()) void startRef.current?.();
                }, 0);
            }
        }
    }, []);

    const checkWakeWord = useCallback(async (
        samples: number[],
        captureGeneration: number,
        captureOwner: number,
    ) => {
        try {
            if (modeRef.current === "speech") {
                const text: string = await commands.transcribeWakeWordAudio(samples);
                if (
                    captureGeneration !== captureGenerationRef.current
                    || captureOwner !== startOwnerRef.current
                ) return;
                const trimmed = text.trim();
                if (trimmed) {
                    await triggerWakeWordDetected(trimmed, captureOwner);
                }
                return;
            }
            const text: string = await commands.transcribeWakeWordAudio(samples);
            if (
                captureGeneration !== captureGenerationRef.current
                || captureOwner !== startOwnerRef.current
            ) return;
            if (!text) return;
            const normalized = text.toLowerCase().replace(/\s+/g, "");
            const keyword = wakeWordRef.current.toLowerCase().replace(/\s+/g, "");
            if (!keyword) return;
            if (normalized.includes(keyword)) {
                await triggerWakeWordDetected(undefined, captureOwner);
            }
        } catch (error) {
            console.warn("[WakeWord] Transcription failed:", error);
        }
    }, [triggerWakeWordDetected]);

    const processFrame = useCallback((
        frame: Float32Array,
        captureGeneration: number,
        captureOwner: number,
    ) => {
        if (
            captureGeneration !== captureGenerationRef.current
            || captureOwner !== startOwnerRef.current
        ) return;
        let sum = 0;
        for (let i = 0; i < frame.length; i++) {
            sum += frame[i] * frame[i];
        }
        const rms = Math.sqrt(sum / frame.length);

        if (!isRecordingRef.current) {
            if (rms > SPEECH_RMS_THRESHOLD) {
                speechFramesRef.current++;
                if (speechFramesRef.current >= SPEECH_ONSET_FRAMES) {
                    isRecordingRef.current = true;
                    silenceFramesRef.current = 0;
                    clipBufferRef.current = Array.from(frame);
                }
            } else {
                speechFramesRef.current = 0;
            }
            return;
        }

        clipBufferRef.current = clipBufferRef.current.concat(Array.from(frame));

        if (rms < SILENCE_RMS_THRESHOLD) {
            silenceFramesRef.current++;
        } else {
            silenceFramesRef.current = 0;
        }

        const totalFrames = clipBufferRef.current.length / FRAME_SIZE;
        const shouldEnd =
            silenceFramesRef.current >= SILENCE_END_FRAMES ||
            totalFrames >= MAX_SPEECH_FRAMES;

        if (!shouldEnd) {
            return;
        }

        const clip = clipBufferRef.current.slice();
        isRecordingRef.current = false;
        speechFramesRef.current = 0;
        silenceFramesRef.current = 0;
        clipBufferRef.current = [];

        if (totalFrames >= MIN_SPEECH_FRAMES) {
            void checkWakeWord(clip, captureGeneration, captureOwner);
        }
    }, [checkWakeWord]);

    const startWebCapture = useCallback(async () => {
        const captureGeneration = captureGenerationRef.current;
        const captureOwner = startOwnerRef.current;
        transportRef.current = "web";
        const stream = await navigator.mediaDevices.getUserMedia({
            audio: {
                channelCount: 1,
                sampleRate: SAMPLE_RATE,
                echoCancellation: true,
                noiseSuppression: true,
            },
        });
        if (
            captureGeneration !== captureGenerationRef.current
            || transportRef.current !== "web"
        ) {
            stream.getTracks().forEach((track) => track.stop());
            return;
        }
        mediaStreamRef.current = stream;
        for (const track of stream.getTracks()) {
            track.addEventListener?.("ended", () => {
                if (captureGeneration === captureGenerationRef.current && transportRef.current === "web") {
                    handleCaptureFailure("Microphone disconnected", captureOwner);
                }
            }, { once: true });
        }

        try {
            const context = new AudioContext({ sampleRate: SAMPLE_RATE });
            audioContextRef.current = context;
            if (
                captureGeneration !== captureGenerationRef.current
                || transportRef.current !== "web"
            ) {
                stream.getTracks().forEach((track) => track.stop());
                await context.close();
                return;
            }
            const source = context.createMediaStreamSource(stream);
            sourceRef.current = source;
            const processor = context.createScriptProcessor(FRAME_SIZE, 1, 1);
            processor.onaudioprocess = (event) => {
                if (!isRunningRef.current) return;
                processFrame(
                    event.inputBuffer.getChannelData(0),
                    captureGeneration,
                    captureOwner,
                );
            };

            source.connect(processor);
            processor.connect(context.destination);
            processorRef.current = processor;
        } catch (error) {
            stream.getTracks().forEach((track) => track.stop());
            await cleanupWebCapture();
            throw error;
        }
    }, [cleanupWebCapture, handleCaptureFailure, processFrame]);

    const startNativeCapture = useCallback(async (owner: number, current: () => boolean) => {
        transportRef.current = "native";
        const active = () => current() && transportRef.current === "native";
        try {
            const detectedUnlisten = await events.sttWakeWordDetected.listen((event) => {
                if (!active()) return;
                void triggerWakeWordDetected(event.payload, owner);
            });
            if (!active()) {
                void releaseListener(detectedUnlisten);
                return;
            }
            nativeDetectedUnlisten.current = detectedUnlisten;
            const errorUnlisten = await events.sttWakeWordError.listen((event) => {
                if (!active()) return;
                console.warn("[WakeWord] Native wake word error:", event.payload);
                handleCaptureFailure(event.payload, owner);
            });
            if (!active()) {
                void releaseListener(errorUnlisten);
                return;
            }
            nativeErrorUnlisten.current = errorUnlisten;
            await commands.startNativeWakeWord(wakeWordRef.current, modeRef.current === "speech", owner);
            // The stop request may have won the race while the native start
            // command was in flight.  Compensate after the command returns so
            // a late Rust worker cannot keep recording after this start dies.
            if (!active() && startOwnerRef.current === owner) {
                await forceStopNativeCapture(owner);
            }
        } catch (error) {
            if (startOwnerRef.current === owner) {
                cleanupNativeCapture();
                transportRef.current = null;
            }
            throw error;
        }
    }, [cleanupNativeCapture, forceStopNativeCapture, handleCaptureFailure, triggerWakeWordDetected]);

    const start = useCallback(async () => {
        const recovery = failureCleanupRef.current;
        if (recovery) {
            await recovery;
            if (failureCleanupRef.current === recovery) failureCleanupRef.current = null;
        }
        if (!enabledRef.current || isRunningRef.current || transportRef.current) return;

        const captureGeneration = captureGenerationRef.current;
        const owner = startOwnerRef.current + 1;
        startOwnerRef.current = owner;
        // Stop invalidates the generation even if there is no replacement owner.
        const current = () => enabledRef.current && startOwnerRef.current === owner
            && captureGenerationRef.current === captureGeneration;
        try {
            if (isTauriEnvironment()) {
                try {
                    await startNativeCapture(owner, current);
                } catch (error) {
                    if (!current()) return;
                    console.warn("[WakeWord] Native wake word start failed, falling back to WebRTC:", error);
                    await startWebCapture();
                }
            } else {
                await startWebCapture();
            }

            if (current()) {
                isRunningRef.current = true;
                failureRef.current = null;
                setError(null);
            }
        } catch (error) {
            console.error("[WakeWord] Failed to start microphone:", error);
            if (current()) handleCaptureFailure(error instanceof Error ? error.message : String(error), owner);
        }
    }, [handleCaptureFailure, startNativeCapture, startWebCapture]);

    useEffect(() => {
        startRef.current = start;
    }, [start]);

    useEffect(() => {
        stopRef.current = stop;
    }, [stop]);

    useEffect(() => {
        const devices = navigator.mediaDevices;
        const changed = () => { void retry(); };
        devices?.addEventListener?.("devicechange", changed);
        return () => devices?.removeEventListener?.("devicechange", changed);
    }, [retry]);

    useEffect(() => {
        enabledRef.current = enabled && (mode === "speech" || wakeWord.trim().length > 0);
        if (enabledRef.current) {
            void start();
        } else {
            failureRef.current = null;
            setError(null);
            void stop();
        }

        return () => {
            enabledRef.current = false;
            void stop();
        };
    }, [enabled, mode, sessionGeneration, start, stop, wakeWord]);

    return { stop, error, retry };
}
