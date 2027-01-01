// pattern: Imperative Shell

import { openWebVoiceCapture, WebVoiceReleaseError, type WebVoiceCapture } from "../../lib/web-voice-capture";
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
    const mediaStreamRef = useRef<WebVoiceCapture | null>(null);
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
    const suspendedRef = useRef(false);
    const startingRef = useRef(new Set<Promise<void>>());
    const stoppingRef = useRef(new Map<number, Promise<boolean>>());
    const unconfirmedNativeStops = useRef(new Set<number>());
    const webStopFailed = useRef(false);
    const startRef = useRef<(() => Promise<void>) | null>(null);
    const stopRef = useRef<(() => Promise<boolean>) | null>(null);
    const [error, setError] = useState<string | null>(null);
    const failureRef = useRef<string | null>(null);
    const failureCleanupRef = useRef<Promise<boolean> | null>(null);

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
        const capture = mediaStreamRef.current;
        const source = sourceRef.current, processor = processorRef.current, context = audioContextRef.current;
        mediaStreamRef.current = null;
        sourceRef.current = null;
        processorRef.current = null;
        audioContextRef.current = null;
        const stopping = capture?.stop();
        // Tracks stop synchronously; the native assignment must also acknowledge
        // the exact release before wake→manual handoff is called successful.
        try {
            source?.disconnect();
            processor?.disconnect();
            // The detached context does not own microphone tracks. Preserve the
            // existing fast handoff while awaiting the actual capture receipt.
            if (context) void context.close().catch(error => console.warn("[WakeWord] Audio context close failed:", error));
        } finally {
            await stopping;
        }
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
            unconfirmedNativeStops.current.delete(owner);
            return true;
        } catch (error) {
            unconfirmedNativeStops.current.add(owner);
            console.warn("[WakeWord] Failed to force-stop native wake word:", error);
            return false;
        }
    }, []);

    const stop = useCallback(async () => {
        const owner = startOwnerRef.current;
        const pendingStop = stoppingRef.current.get(owner);
        if (pendingStop) return pendingStop;
        if (!isRunningRef.current && !transportRef.current) {
            return !unconfirmedNativeStops.current.has(owner) && !webStopFailed.current;
        }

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
        const work = (async () => {
            if (transport === "native") {
                cleanupNativeCapture();
                return forceStopNativeCapture(owner);
            }
            try {
                await cleanupWebCapture();
                return true;
            } catch (error) {
                webStopFailed.current = true;
                console.warn("[WakeWord] Failed to stop web capture:", error);
                return false;
            }
        })();
        stoppingRef.current.set(owner, work);
        try {
            return await work;
        } finally {
            if (stoppingRef.current.get(owner) === work) stoppingRef.current.delete(owner);
        }
    }, [cleanupNativeCapture, cleanupWebCapture, forceStopNativeCapture]);

    const handleCaptureFailure = useCallback((message: string, owner: number) => {
        if (!enabledRef.current || suspendedRef.current || owner !== startOwnerRef.current) return;
        failureRef.current = message;
        setError(message);
        // Release the failed stream first. Retry cannot race the old owner's stop.
        const cleanup = stopRef.current?.().catch(error => {
            console.warn("[WakeWord] Failed to close capture:", error);
            return false;
        }) ?? Promise.resolve(false);
        failureCleanupRef.current = cleanup;
    }, []);

    const retry = useCallback(async () => {
        const owner = startOwnerRef.current;
        const retryCurrent = () => enabledRef.current && !suspendedRef.current
            && owner === startOwnerRef.current && !!failureRef.current;
        await failureCleanupRef.current;
        if (!retryCurrent()) return;
        await Promise.all([...startingRef.current, ...stoppingRef.current.values()]);
        if (!retryCurrent() || webStopFailed.current) return;
        // A failed stop is not release; retry only its owner-specific command.
        await Promise.all([...unconfirmedNativeStops.current].map(forceStopNativeCapture));
        if (!retryCurrent() || unconfirmedNativeStops.current.size > 0) return;
        await startRef.current?.();
    }, [forceStopNativeCapture]);
    const suspend = useCallback((): true | Promise<boolean> => {
        // Suppress detection/restart immediately, before React's next effect.
        suspendedRef.current = true;
        if (!isRunningRef.current && !transportRef.current && startingRef.current.size === 0
            && stoppingRef.current.size === 0 && unconfirmedNativeStops.current.size === 0 && !webStopFailed.current) {
            return true;
        }
        const retry = [...unconfirmedNativeStops.current].filter(owner => !stoppingRef.current.has(owner));
        // Unlike ordinary wake-selection changes, a foreground handoff waits
        // for every pending wake start/stop, including stale start compensation.
        return Promise.all([
            stop(),
            ...stoppingRef.current.values(),
            ...startingRef.current,
            ...retry.map(forceStopNativeCapture),
        ]).then(() => unconfirmedNativeStops.current.size === 0 && !webStopFailed.current);
    }, [stop, forceStopNativeCapture]);

    const triggerWakeWordDetected = useCallback(async (text: string | undefined, owner: number) => {
        // Stopping capture doesn't replace the owner when listening is disabled
        // or unmounted. Recheck both the lifecycle and the owner after each wait.
        const current = () => enabledRef.current && !suspendedRef.current && owner === startOwnerRef.current;
        if (!current() || detectionOwnerRef.current === owner) return;

        detectionOwnerRef.current = owner;
        let stopped = false;
        try {
            stopped = await stopRef.current?.() ?? false;
            if (stopped && current()) onWakeWordDetectedRef.current(text);
        } finally {
            if (detectionOwnerRef.current === owner) detectionOwnerRef.current = null;
            if (stopped && current() && modeRef.current === "speech") {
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
                const text: string = await commands.transcribeWakeWordAudio(samples, null);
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
            const text: string = await commands.transcribeWakeWordAudio(samples, wakeWordRef.current);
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
        const active = () => captureGeneration === captureGenerationRef.current && transportRef.current === "web";
        const capture = await openWebVoiceCapture({
            audio: {
                channelCount: 1,
                sampleRate: SAMPLE_RATE,
                echoCancellation: true,
                noiseSuppression: true,
            },
        }, active);
        if (!capture) return;
        if (!active()) {
            try { await capture.stop(); } catch (error) { webStopFailed.current = true; throw error; }
            return;
        }
        const stream = capture.stream;
        mediaStreamRef.current = capture;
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
                await capture.stop();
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
            try {
                await cleanupWebCapture();
            } catch (cleanupError) {
                webStopFailed.current = true;
                throw cleanupError;
            }
            throw error;
        }
    }, [cleanupWebCapture, handleCaptureFailure, processFrame]);

    const startNativeCapture = useCallback(async (owner: number, current: () => boolean) => {
        transportRef.current = "native";
        const active = () => current() && transportRef.current === "native";
        let dispatched = false;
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
            dispatched = true;
            await commands.startNativeWakeWord(wakeWordRef.current, modeRef.current === "speech", owner);
            // The stop request may have won the race while the native start
            // command was in flight.  Compensate after the command returns so
            // a late Rust worker cannot keep recording after this start dies.
            if (!active()) {
                await forceStopNativeCapture(owner);
            }
        } catch (error) {
            // A rejected in-flight start is not a stop acknowledgment.
            if (dispatched && !active()) await forceStopNativeCapture(owner);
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
        if (!enabledRef.current || suspendedRef.current || isRunningRef.current || transportRef.current
            || unconfirmedNativeStops.current.size > 0 || webStopFailed.current) return;

        const captureGeneration = captureGenerationRef.current;
        const owner = startOwnerRef.current + 1;
        startOwnerRef.current = owner;
        // Stop invalidates the generation even if there is no replacement owner.
        const current = () => enabledRef.current && !suspendedRef.current && startOwnerRef.current === owner
            && captureGenerationRef.current === captureGeneration;
        const phrase = modeRef.current === "speech" ? null : wakeWordRef.current;
        const authorized = async () => current() && await commands.canStartBackgroundStt(phrase) === true && current();
        const work = (async () => {
            try {
                // WebView flags are UI hints, not permission to open a microphone.
                if (!await authorized()) return;
                if (isTauriEnvironment()) {
                    try {
                        await startNativeCapture(owner, current);
                    } catch (error) {
                        if (!await authorized()) return;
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
                if (error instanceof WebVoiceReleaseError) webStopFailed.current = true;
                console.error("[WakeWord] Failed to start microphone:", error);
                if (current()) handleCaptureFailure(error instanceof Error ? error.message : String(error), owner);
            }
        })();
        startingRef.current.add(work);
        try {
            await work;
        } finally {
            startingRef.current.delete(work);
        }
    }, [handleCaptureFailure, startNativeCapture, startWebCapture]);

    const resume = useCallback(() => {
        suspendedRef.current = false;
        void start();
    }, [start]);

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

    return { stop, suspend, resume, error, retry };
}
