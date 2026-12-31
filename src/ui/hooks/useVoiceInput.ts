import { openWebVoiceCapture, WebVoiceReleaseError, type WebVoiceCapture } from "../../lib/web-voice-capture";
import { commands, events, type TranscriptionResult_Serialize } from "@/lib/generated/ipc";
import { useState, useRef, useCallback, useEffect } from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { isTauriEnvironment } from "../../utils/env";
import { startNativeMic } from "../../lib/kokoro-bridge";

export type { TranscriptionSegment } from "@/lib/generated/ipc";

const SNAPSHOT_INTERVAL = 2000; // 2s: ultra-fast provisional feedback
const FLUSH_WINDOW = 25000;      // 25s: force commit
const RETAINED_TAIL_SECONDS = 1.0;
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

function recognizedText(result: TranscriptionResult_Serialize): string {
    // The provider's full transcript retains word spacing and punctuation that
    // token/segment text may not preserve.
    return result.text.trim() || result.segments.map(segment => segment.text).join("").trim();
}

function joinWindows(prefix: string, tail: string): string {
    if (!prefix || !tail) return prefix || tail;
    // Adjacent independently transcribed windows have already been trimmed.
    // Restore a word separator for space-delimited scripts, without inserting
    // spaces between Han/Kana characters in Chinese and Japanese.
    const separator = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Hangul}\p{N}.!?,;:]$/u.test(prefix)
        && /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Hangul}\p{N}]/u.test(tail) ? " " : "";
    return prefix + separator + tail;
}

export function useVoiceInput(
    onFinalTranscription: (text: string, incomplete?: true) => void,
    onPartialTranscription?: (text: string) => void,
    enabled = true,
) {
    const [state, setState] = useState<VoiceState>(VoiceState.Idle);
    const [volume, setVolume] = useState(0);
    const [partialText, setPartialText] = useState("");
    const [deviceLost, setDeviceLost] = useState(false);
    const captureLost = useRef(false);

    // Committed windows never overlap. Only the current uncommitted window is
    // provisional and may be replaced by newer snapshots.
    const committedText = useRef("");
    const segmentPreview = useRef("");
    const lastPreview = useRef("");
    const committing = useRef<Promise<void> | null>(null);

    const audioContext = useRef<AudioContext | null>(null);
    const mediaStream = useRef<WebVoiceCapture | null>(null);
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
    const enabledRef = useRef(enabled);
    enabledRef.current = enabled;
    const cancelledGeneration = useRef(0);

    // VAD auto-stop state
    const autoStopRef = useRef(false);
    const speechDetected = useRef(false);
    const silenceSinceMsRef = useRef<number | null>(null);
    const stopRef = useRef<((discard?: boolean) => Promise<void>) | null>(null);
    const onStoppedRef = useRef<((released: boolean) => void) | undefined>(undefined);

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
        const capture = mediaStream.current;
        const source = sourceNode.current, proc = processor.current, context = audioContext.current;
        mediaStream.current = null;
        sourceNode.current = null;
        processor.current = null;
        audioContext.current = null;
        const stopping = capture?.stop();
        // Do not leave an unobserved rejection while the AudioContext closes.
        await Promise.all([
            stopping,
            (async () => {
                source?.disconnect();
                proc?.disconnect();
                await context?.close();
            })(),
        ]);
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

    const startWebCapture = useCallback(async (current: () => boolean) => {
        captureTransport.current = "web";
        const capture = await openWebVoiceCapture({
            audio: {
                channelCount: 1,
                sampleRate: SAMPLE_RATE,
                echoCancellation: true,
                noiseSuppression: true
            }
        }, current);
        if (!capture) return;
        if (!current()) { await capture.stop(); return; }
        const stream = capture.stream;
        mediaStream.current = capture;
        for (const track of stream.getAudioTracks()) {
            const onEnded = () => {
                if (mediaStream.current === capture) handleDeviceLost();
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
            if (!isRunning.current || mediaStream.current !== capture) return;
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
        if (!isRunning.current || committing.current) return;
        const generation = recordingGeneration.current;
        const sequence = ++snapshotSequence.current;
        const publish = (text: string) => {
            if (!text || !isRunning.current) return;
            lastPreview.current = text;
            setPartialText(text);
            onPartialTranscription?.(text);
        };

        // Commit the exact recognized prefix, not the live buffer after a slow
        // response. The backend holds the tail and audio captured during STT.
        const now = Date.now();
        if (now - lastFlushTime.current > FLUSH_WINDOW) {
            appliedSnapshotSequence.current = sequence;
            const task = (async () => {
                try {
                    const result = await commands.pruneAudioBuffer(RETAINED_TAIL_SECONDS);
                    if (generation !== recordingGeneration.current) return;
                    committedText.current = joinWindows(committedText.current, recognizedText(result));
                    segmentPreview.current = "";
                    lastPreview.current = committedText.current;
                    lastFlushTime.current = now;
                    publish(committedText.current);
                } catch (error) {
                    console.error("Committing transcription window failed:", error);
                }
            })();
            committing.current = task;
            await task;
            if (committing.current === task) committing.current = null;
            return;
        }

        try {
            const result = await commands.snapshotAudioStream();
            if (!isRunning.current || generation !== recordingGeneration.current
                || sequence <= appliedSnapshotSequence.current) return;
            const text = recognizedText(result);
            if (text) {
                appliedSnapshotSequence.current = sequence;
                segmentPreview.current = result.segments.length > 0 ? text : "";
                publish(joinWindows(committedText.current, text));
            }
        } catch (error) {
            console.error("Snapshot failed:", error);
        }
    }, [onPartialTranscription]);

    // ── Start/Stop Control ────────────────────────────────────────────

    const start = useCallback(async (opts?: {
        autoStopOnSilence?: boolean;
        canStart?: () => boolean;
        onStopped?: (released: boolean) => void;
        voiceInterrupt?: { isAllowed: () => boolean; onStarted: () => void };
    }) => {
        const generation = cancelledGeneration.current;
        const interrupt = opts?.voiceInterrupt;
        const captureCurrent = () => mounted.current && enabledRef.current
            && generation === cancelledGeneration.current;
        const canStart = () => captureCurrent() && (opts?.canStart?.() ?? true)
            && (!interrupt || interrupt.isAllowed());
        if (state !== VoiceState.Idle || starting.current || isRunning.current || !canStart()) return false;
        starting.current = true;
        captureLost.current = false;
        setDeviceLost(false);
        autoStopRef.current = opts?.autoStopOnSilence ?? false;
        let releasing = false;

        try {
            if (interrupt) {
                // Desktop interrupt capture needs the backend admission check at
                // stream start. WebRTC cannot share that lock.
                if (!isTauriEnvironment() || !await startNativeCapture(true, canStart)) return false;
            } else {
                await commands.discardAudioStream();
                if (!canStart()) return false;
                if (isTauriEnvironment()) {
                    try {
                        if (!await startNativeCapture(false, canStart)) return false;
                    } catch (nativeError) {
                        if (!canStart()) return false;
                        console.warn("[STT] Native mic start failed, falling back to WebRTC:", nativeError);
                        captureLost.current = false;
                        setDeviceLost(false);
                        await startWebCapture(canStart);
                    }
                } else {
                    await startWebCapture(canStart);
                }
            }
            if (!canStart()) {
                releasing = true;
                await stopCapture();
                releasing = false;
                captureTransport.current = null;
                // #136 cancellation discards stale capture; #155 also discards
                // abandoned manual starts. An interrupt admission failure alone
                // keeps its original no-extra-discard contract.
                if (!captureCurrent() || opts?.canStart) await commands.discardAudioStream();
                return false;
            }

            // Reset State
            interrupt?.onStarted();
            onStoppedRef.current = opts?.onStopped;
            isRunning.current = true;
            lastFlushTime.current = Date.now();
            speechDetected.current = false;
            silenceSinceMsRef.current = null;
            setState(VoiceState.Listening);
            setPartialText("");
            committedText.current = "";
            segmentPreview.current = "";
            lastPreview.current = "";

            // Start Snapshot Loop
            snapshotTimer.current = window.setInterval(performSnapshot, SNAPSHOT_INTERVAL);
            if (captureLost.current) void stopRef.current?.();
            return true;

        } catch (err) {
            console.error("Failed to start mic:", err);
            // Never retry an unconfirmed, ownerless native stop. A delayed stop
            // could affect another recording. The coordinator keeps wake paused.
            if (releasing || err instanceof WebVoiceReleaseError) throw err;
            await stopCapture();
            captureTransport.current = null;
            // Startup failure must leave the control retryable.  The old Error
            // state was not handled by stop(), so a denied permission or a
            // missing device permanently locked the microphone button.
            setState(VoiceState.Idle);
            return false;
        } finally {
            starting.current = false;
        }
    }, [state, performSnapshot, startNativeCapture, startWebCapture, stopCapture]);

    const stop = useCallback(async (discard = false) => {
        if (!isRunning.current) return; // Guard against double-stop
        const generation = cancelledGeneration.current;
        const mayFinalize = () => !discard && enabledRef.current && generation === cancelledGeneration.current;
        const interrupted = captureLost.current;
        const onStopped = onStoppedRef.current;
        onStoppedRef.current = undefined;
        isRunning.current = false;
        if (interrupted) {
            setState(VoiceState.Processing);
            setVolume(0);
        }

        // cleanup timers
        if (snapshotTimer.current) {
            clearInterval(snapshotTimer.current);
            snapshotTimer.current = null;
        }

        let released = false;
        try {
            await stopCapture();
            released = true;
        } catch (e) {
            console.error("Failed to stop capture transport:", e);
        }
        const incomplete = interrupted || !released;

        // The commit may already have removed its prefix on the backend.
        // Wait for its text before draining remaining audio unless disabled.
        if (mayFinalize()) await committing.current;
        recordingGeneration.current++;
        committing.current = null;
        try {
            if (!mayFinalize()) {
                // Invalidate the abandoned commit's backend revision.
                await commands.discardAudioStream();
            } else {
                const result = await commands.completeAudioStream();
                const tail = recognizedText(result) || segmentPreview.current;
                const fullText = joinWindows(committedText.current, tail);
                const retained = incomplete && !tail ? lastPreview.current || fullText : fullText;
                if (retained && mayFinalize()) {
                    if (incomplete) onFinalTranscription(retained, true);
                    else onFinalTranscription(retained);
                }
            }
        } catch (error) {
            console.error("Final transcription failed:", error);
            // Keep confirmed prefixes, but never send stale or incomplete audio.
            const retained = incomplete ? lastPreview.current || committedText.current : committedText.current;
            if (retained && mayFinalize()) onFinalTranscription(retained, true);
        }

        captureTransport.current = null;
        speechDetected.current = false;
        silenceSinceMsRef.current = null;

        setState(VoiceState.Idle);
        setVolume(0);
        setPartialText("");
        committedText.current = "";
        segmentPreview.current = "";
        lastPreview.current = "";

        // A device lost during startup may finish in the same React batch as
        // the Listening update. Report the real terminal release once, not a
        // transient UI state transition.
        onStopped?.(released);
    }, [onFinalTranscription, stopCapture]);

    // Keep stopRef in sync so VAD auto-stop can call the latest stop()
    useEffect(() => {
        stopRef.current = stop;
    }, [stop]);

    // Disabling STT is cancellation, not a request to transcribe/send the
    // captured audio. A pending device start or final response is invalidated.
    useEffect(() => {
        if (!enabled) {
            cancelledGeneration.current++;
            void stopRef.current?.(true);
        }
    }, [enabled]);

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
