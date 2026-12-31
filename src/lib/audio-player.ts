// pattern: Imperative Shell
import type { TtsAudioFormat } from "../core/types/mod";
import { readVisemes, visemeAt, type Viseme } from "./speech-visemes";
import type { createVisemeDetector } from "./viseme-detector";

export interface AudioAnalysis {
    viseme?: Viseme;
    /** RMS volume amplitude (0-1) */
    amplitude: number;
    /** Low-frequency energy ~200-800Hz (0-1) — wider/rounder mouth shapes */
    lowFreqEnergy: number;
    /** High-frequency energy ~1500-4000Hz (0-1) — narrower/tighter mouth shapes */
    highFreqEnergy: number;
    /** Energy between the two existing bands, for VRM vowel blending. */
    midFreqEnergy?: number;
}

export type AudioContainer = "mp3" | "wav" | "pcm_s16_le" | "unknown";

const MAX_PCM_QUEUED_SECONDS = 8;
const PCM_START_LEAD_SECONDS = 0.02;
const LIVE_PCM_RATE = 24_000;
const LIVE_PCM_WINDOW_FRAMES = 6000;
const LIVE_PCM_MAX_ITEMS = 64;
const MAX_WAV_QUEUED_SECONDS = 8;

export function detectAudioContainer(chunk: Uint8Array): AudioContainer {
    if (chunk.byteLength >= 12) {
        const isRiff = chunk[0] === 0x52 && chunk[1] === 0x49 && chunk[2] === 0x46 && chunk[3] === 0x46;
        const isWave = chunk[8] === 0x57 && chunk[9] === 0x41 && chunk[10] === 0x56 && chunk[11] === 0x45;
        if (isRiff && isWave) {
            return "wav";
        }
    }

    if (chunk.byteLength >= 3) {
        const hasId3 = chunk[0] === 0x49 && chunk[1] === 0x44 && chunk[2] === 0x33;
        if (hasId3) {
            return "mp3";
        }
    }

    if (chunk.byteLength >= 2) {
        const hasMpegSync = chunk[0] === 0xff && (chunk[1] & 0xe0) === 0xe0;
        if (hasMpegSync) {
            return "mp3";
        }
    }

    return "unknown";
}

export class AudioStreamManager {
    private audioContext: AudioContext;
    private analyser: AnalyserNode;
    private audioElement: HTMLAudioElement;
    private mediaElementSource: MediaElementAudioSourceNode;
    private appendQueue: Uint8Array[] = [];
    // Decoding may finish out of order; retain the arrival sequence until playback.
    private wavQueue = new Map<number, { buffer: AudioBuffer; cues: ReturnType<typeof readVisemes> }>();
    private timedSource?: { start: number; cues: NonNullable<ReturnType<typeof readVisemes>> };
    private visemeUsers = 0;
    private detector?: Awaited<ReturnType<typeof createVisemeDetector>>;
    private detectorRequested = false;
    private nextWavSequence = 0;
    private nextWavPlaybackSequence = 0;
    private mediaSource: MediaSource | null = null;
    private sourceBuffer: SourceBuffer | null = null;
    private objectUrl: string | null = null;
    private streamEnded = false;
    private playbackStarted = false;
    private wavSources = new Map<AudioBufferSourceNode, { start: number; cues: ReturnType<typeof readVisemes> }>();
    private nextWavStartTime = 0;
    private pcmSources = new Set<AudioBufferSourceNode>();
    private pcmRemainder = new Uint8Array(0);
    private nextPcmStartTime = 0;
    // Shared across output generations: old asynchronous work can still own a copy.
    private liveReservedFrames = 0;
    private liveReservations = 0;
    private liveSinkOwner: symbol | null = null;
    private playbackStopping = false;
    private streamMode: AudioContainer | null = null;
    private _isPlaying = false;
    private analysisListeners: ((data: AudioAnalysis) => void)[] = [];
    private playStateListeners: ((playing: boolean) => void)[] = [];
    private playbackErrorListeners: ((message: string) => void)[] = [];
    private animationFrameId?: number;
    private analysisActive = false;
    private playbackGeneration = 0;
    // Losing track of a source after a failed stop is not proof of silence.
    private cleanupCertain = true;

    public get cleanupConfirmed(): boolean {
        return this.cleanupCertain;
    }

    private attemptCleanup(cleanup: () => void): void {
        try { cleanup(); }
        catch { this.cleanupCertain = false; }
    }

    constructor() {
        this.audioContext = new AudioContext();
        this.analyser = this.audioContext.createAnalyser();
        this.analyser.fftSize = 256;

        this.audioElement = new Audio();
        this.audioElement.preload = "auto";
        this.audioElement.autoplay = false;
        this.audioElement.crossOrigin = "anonymous";

        this.mediaElementSource = this.audioContext.createMediaElementSource(this.audioElement);
        this.mediaElementSource.connect(this.analyser);
        this.analyser.connect(this.audioContext.destination);

        // This element is reused across MPEG streams, but its queued events
        // can arrive after stop() or after PCM/WAV has taken over the player.
        const currentMpeg = () => this.objectUrl !== null
            && this.audioElement.getAttribute("src") === this.objectUrl;
        this.audioElement.onplay = () => {
            if (!currentMpeg() || this.audioElement.paused || this.audioElement.ended) return;
            this._isPlaying = true;
            this.broadcastPlayState(true);
            this.startAnalysis();
        };

        this.audioElement.onpause = () => {
            if (!currentMpeg() || !this.audioElement.paused || this.audioElement.ended) return;
            this._isPlaying = false;
            this.stopAnalysis();
            this.broadcastPlayState(false);
        };

        this.audioElement.onended = () => {
            if (!currentMpeg() || !this.audioElement.ended) return;
            this.finishPlaybackState();
        };
        this.audioElement.onerror = () => {
            if (!currentMpeg() || !this.audioElement.error) return;
            this.failPlayback(this.audioElement.error?.message || "Failed to decode or play streaming audio.");
        };
    }

    /** Local graph capacity, not samples heard or a provider consumption ACK. */
    public get livePcmFrameCredit(): number {
        if (!this.cleanupCertain || this.audioContext.state === "closed" || this.streamEnded ||
            (this.streamMode !== null && this.streamMode !== "pcm_s16_le") || this.pcmRemainder.length ||
            this.pcmSources.size + this.liveReservations >= LIVE_PCM_MAX_ITEMS) return 0;
        const lead = Math.ceil(Math.max(PCM_START_LEAD_SECONDS,
            this.nextPcmStartTime - this.audioContext.currentTime) * LIVE_PCM_RATE);
        return Number.isFinite(lead) ? Math.max(0, LIVE_PCM_WINDOW_FRAMES - lead - this.liveReservedFrames) : 0;
    }

    /** One-use graph ownership; acquire only after the session lease is held. */
    public createLivePcmSink() {
        const token = Symbol("live PCM owner");
        let state: "fresh" | "active" | "retired" = "fresh";
        const hasToken = () => state === "active" && this.liveSinkOwner === token;
        const owns = () => hasToken() && !this.playbackStopping;
        const requireClean = () => {
            if (this.playbackStopping || !this.cleanupConfirmed) throw new Error("Live PCM cleanup is unconfirmed");
        };
        return {
            activate: () => {
                if (state !== "fresh") return false;
                state = "retired";
                // Never interrupt classic output or another sink just to claim it.
                if (this.playbackStopping || this.liveSinkOwner !== null || !this.cleanupConfirmed ||
                    this.audioContext.state === "closed" || this.streamMode !== null ||
                    this._isPlaying || this.hasPendingMediaPlayback) return false;
                this.liveSinkOwner = token;
                // Fence stale classic work that might still be awaiting resume.
                ++this.playbackGeneration;
                state = "active";
                return true;
            },
            isCurrent: owns,
            reservePcm: (frames: number) => owns() ? this.reserveLivePcm(token, frames) : null,
            stop: () => {
                if (!owns()) throw new Error("Stale Live PCM sink");
                this.stopPlayback(); // same owner, new output generation
                requireClean();
                if (!owns()) throw new Error("Stale Live PCM sink");
            },
            close: () => {
                const current = hasToken();
                state = "retired";
                if (current) {
                    this.liveSinkOwner = null;
                    this.stopPlayback();
                }
                // A stale close must not touch someone else's graph.
                requireClean();
            },
        };
    }

    private reserveLivePcm(owner: symbol, frames: number) {
        if (!Number.isSafeInteger(frames) || frames <= 0 || frames > this.livePcmFrameCredit) return null;
        this.liveReservedFrames += frames;
        ++this.liveReservations;
        const generation = this.playbackGeneration;
        let state: "reserved" | "submitting" | "released" = "reserved";
        const refund = () => {
            state = "released";
            this.liveReservedFrames -= frames;
            --this.liveReservations;
        };
        return {
            release: () => { if (state === "reserved") refund(); },
            queue: async (bytes: Uint8Array) => {
                if (state !== "reserved") throw new Error("Live PCM reservation already used");
                state = "submitting";
                try {
                    if (this.liveSinkOwner !== owner || generation !== this.playbackGeneration ||
                        bytes.byteLength !== frames * 2)
                        throw new Error("Stale or mismatched Live PCM reservation");
                    await this.queueAudioInternal(bytes, { codec: "pcm_s16_le", sample_rate: LIVE_PCM_RATE, channels: 1 });
                    // Classic queueAudio intentionally resolves early after a stop;
                    // a reserved Live submission must not report this as scheduled.
                    if (this.liveSinkOwner !== owner || generation !== this.playbackGeneration)
                        throw new Error("Stale Live PCM reservation");
                } finally { refund(); }
            },
        };
    }

    public async resume() {
        if (this.audioContext.state === "suspended") {
            await this.audioContext.resume();
        }
    }

    public async queueAudio(data: Uint8Array | number[], format?: TtsAudioFormat | null) {
        if (this.liveSinkOwner !== null) throw new Error("Live PCM graph is already owned");
        return this.queueAudioInternal(data, format);
    }

    private async queueAudioInternal(data: Uint8Array | number[], format?: TtsAudioFormat | null) {
        const chunk = data instanceof Uint8Array ? data : new Uint8Array(data);
        if (chunk.byteLength === 0) {
            return;
        }

        const generation = this.playbackGeneration;
        const sequence = this.nextWavSequence++;
        await this.resume();
        if (generation !== this.playbackGeneration) return;

        const declaredMode: AudioContainer | null = format?.codec ?? null;
        if (!this.streamMode) {
            this.streamMode = declaredMode ?? detectAudioContainer(chunk);
        }

        if (this.streamMode === "pcm_s16_le" && format?.codec === "pcm_s16_le") {
            await this.queuePcmChunk(chunk, format, generation);
            return;
        }

        if (this.streamMode === "wav") {
            await this.queueWavChunk(chunk, generation, sequence);
            return;
        }

        this.ensureMpegStream();
        this.appendQueue.push(chunk);
        this.flushAppendQueue();
    }

    public finishStream() {
        // This is a classic stream completion, not a Live turn/stream marker.
        if (this.liveSinkOwner !== null) return;
        this.streamEnded = true;

        if (this.streamMode === "pcm_s16_le") {
            if (this.pcmRemainder.length > 0) {
                console.warn("[Audio] Dropping an incomplete PCM sample at end of stream");
                this.pcmRemainder = new Uint8Array(0);
            }
            if (this.pcmSources.size === 0) {
                this.finishPlaybackState();
            }
            return;
        }

        if (this.streamMode === "wav") {
            if (!this.wavSources.size && this.wavQueue.size === 0) {
                this._isPlaying = false;
                this.stopAnalysis();
                this.broadcastAnalysis({ amplitude: 0, lowFreqEnergy: 0, highFreqEnergy: 0 });
                this.broadcastPlayState(false);
            }
            return;
        }

        if (!this.streamMode) {
            this.finishPlaybackState();
            return;
        }

        this.tryEndStream();
    }

    public useSpeechVisemes() {
        this.visemeUsers++;
        if (!this.detectorRequested && this.audioContext.audioWorklet && typeof AudioWorkletNode !== "undefined") {
            this.detectorRequested = true;
            void import("./viseme-detector")
                .then(({ createVisemeDetector }) => createVisemeDetector(this.audioContext, this.analyser))
                .then(node => { this.detector = node; this.syncDetector(); })
                .catch(() => console.warn("[VRM] Using spectrum-based mouth animation"));
        }
        this.syncDetector();
        return () => { this.visemeUsers--; this.syncDetector(); };
    }

    private syncDetector() {
        this.detector?.enable(this.visemeUsers > 0 && this.analysisActive && !this.timedSource);
    }

    public addAmplitudeListener(callback: (data: AudioAnalysis) => void) {
        this.analysisListeners.push(callback);
    }

    public removeAmplitudeListener(callback: (data: AudioAnalysis) => void) {
        this.analysisListeners = this.analysisListeners.filter(l => l !== callback);
    }

    public onPlayStateChange(callback: (playing: boolean) => void): () => void {
        this.playStateListeners.push(callback);
        return () => {
            this.playStateListeners = this.playStateListeners.filter(l => l !== callback);
        };
    }

    public onPlaybackError(callback: (message: string) => void): () => void {
        this.playbackErrorListeners.push(callback);
        return () => {
            this.playbackErrorListeners = this.playbackErrorListeners.filter(listener => listener !== callback);
        };
    }

    public get isPlaying(): boolean {
        return this._isPlaying;
    }

    public get hasPendingMediaPlayback(): boolean {
        // The provider can finish before MediaSource opens or play() settles.
        return this.mediaSource !== null && !this.audioElement.ended;
    }

    public stop() {
        this.liveSinkOwner = null;
        this.stopPlayback();
    }

    private stopPlayback() {
        if (this.playbackStopping) return;
        this.playbackStopping = true;
        try { this.resetPlayback(); }
        finally { this.playbackStopping = false; }
    }

    private resetPlayback() {
        // Invalidate pending resume/decode operations before tearing down playback.
        this.playbackGeneration++;
        this.attemptCleanup(() => this.audioElement.pause());
        if (this.objectUrl) {
            const url = this.objectUrl;
            this.attemptCleanup(() => this.audioElement.removeAttribute("src"));
            this.attemptCleanup(() => this.audioElement.load());
            this.attemptCleanup(() => URL.revokeObjectURL(url));
            this.objectUrl = null;
        }

        if (this.mediaSource) {
            try {
                if (this.mediaSource.readyState === "open") {
                    this.mediaSource.endOfStream();
                }
            } catch {
                // Ignore end-of-stream errors during teardown.
            }
        }

        for (const source of [...this.wavSources.keys(), ...this.pcmSources]) {
            // Always attempt both operations, even when one fails. A later
            // clear of the now-empty set must not turn uncertainty into proof.
            this.attemptCleanup(() => source.stop());
            this.attemptCleanup(() => source.disconnect());
        }
        this.wavSources.clear();
        this.nextWavStartTime = 0;
        this.pcmSources.clear();
        this.pcmRemainder = new Uint8Array(0);
        this.nextPcmStartTime = this.audioContext.currentTime;

        this.mediaSource = null;
        this.sourceBuffer = null;
        this.appendQueue = [];
        this.wavQueue.clear();
        this.timedSource = undefined;
        this.nextWavSequence = 0;
        this.nextWavPlaybackSequence = 0;
        this.streamEnded = false;
        this.playbackStarted = false;
        this.streamMode = null;
        this._isPlaying = false;

        this.stopAnalysis();

        this.broadcastAnalysis({ amplitude: 0, lowFreqEnergy: 0, highFreqEnergy: 0 });
        this.broadcastPlayState(false);
    }

    public clearQueue() {
        this.stop();
    }

    private ensureMpegStream() {
        if (this.mediaSource) return;
        if (!("MediaSource" in window) || !MediaSource.isTypeSupported("audio/mpeg")) {
            throw new Error("MediaSource audio/mpeg is not supported in this environment");
        }

        const mediaSource = new MediaSource();
        this.mediaSource = mediaSource;
        this.objectUrl = URL.createObjectURL(mediaSource);
        this.audioElement.src = this.objectUrl;

        mediaSource.addEventListener("sourceopen", () => {
            if (this.mediaSource !== mediaSource || this.sourceBuffer) {
                return;
            }

            try {
                this.sourceBuffer = mediaSource.addSourceBuffer("audio/mpeg");
                this.sourceBuffer.mode = "sequence";
                this.sourceBuffer.addEventListener("error", () => {
                    if (this.mediaSource === mediaSource) this.failPlayback("Failed to decode streaming audio data.");
                });
                this.sourceBuffer.addEventListener("updateend", () => {
                    if (this.mediaSource === mediaSource) this.flushAppendQueue();
                });
                this.flushAppendQueue();
            } catch (error) {
                this.failPlayback(error instanceof Error ? error.message : String(error));
            }
        }, { once: true });
    }

    private async queueWavChunk(chunk: Uint8Array, generation: number, sequence: number) {
        let decoded: AudioBuffer;
        try {
            const buffer = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
            decoded = await this.audioContext.decodeAudioData(buffer);
        } catch (error) {
            if (generation !== this.playbackGeneration) return;
            console.error("[Audio] Failed to decode WAV chunk:", error);
            this.failPlayback("Failed to decode WAV audio.");
            return;
        }
        if (generation !== this.playbackGeneration) return;
        // Complete WAV assets may exceed the normal short-chunk queue horizon.
        // Let a single long asset play, but backpressure subsequent decoding/
        // scheduling instead of accumulating minutes of decoded speech.
        while (generation === this.playbackGeneration && this.wavSources.size > 0
            && Math.max(0, this.nextWavStartTime - this.audioContext.currentTime) + decoded.duration > MAX_WAV_QUEUED_SECONDS) {
            await new Promise<void>(resolve => window.setTimeout(resolve, 25));
        }
        if (generation !== this.playbackGeneration) return;
        this.wavQueue.set(sequence, { buffer: decoded, cues: readVisemes(chunk) });
        this.scheduleWav();
    }

    private async queuePcmChunk(
        chunk: Uint8Array,
        format: Extract<TtsAudioFormat, { codec: "pcm_s16_le" }>,
        generation: number,
    ): Promise<void> {
        const { sample_rate: sampleRate, channels } = format;
        if (!Number.isFinite(sampleRate) || sampleRate <= 0 || !Number.isInteger(channels) || channels <= 0) {
            throw new Error("Invalid PCM audio format metadata");
        }

        const combined = new Uint8Array(this.pcmRemainder.length + chunk.length);
        combined.set(this.pcmRemainder);
        combined.set(chunk, this.pcmRemainder.length);
        const bytesPerFrame = channels * 2;
        const completeBytes = combined.length - (combined.length % bytesPerFrame);
        this.pcmRemainder = combined.slice(completeBytes);
        if (completeBytes === 0) return;

        const frameCount = completeBytes / bytesPerFrame;
        const maxFramesPerBuffer = Math.max(1, Math.floor(sampleRate * 2));
        for (let frameOffset = 0; frameOffset < frameCount; frameOffset += maxFramesPerBuffer) {
            const segmentFrames = Math.min(maxFramesPerBuffer, frameCount - frameOffset);
            const segmentDuration = segmentFrames / sampleRate;
            await this.waitForPcmCapacity(segmentDuration, generation);
            if (generation !== this.playbackGeneration) return;

            // BufferSource resamples to AudioContext.sampleRate without changing duration or pitch.
            const buffer = this.audioContext.createBuffer(channels, segmentFrames, sampleRate);
            const outputChannels = Array.from({ length: channels }, (_, channel) => buffer.getChannelData(channel));
            for (let frame = 0; frame < segmentFrames; frame++) {
                for (let channel = 0; channel < channels; channel++) {
                    const offset = (frameOffset + frame) * bytesPerFrame + channel * 2;
                    const sample = combined[offset] | (combined[offset + 1] << 8);
                    const signedSample = sample >= 0x8000 ? sample - 0x10000 : sample;
                    outputChannels[channel][frame] = signedSample / 32768;
                }
            }

            const source = this.audioContext.createBufferSource();
            source.buffer = buffer;
            source.connect(this.analyser);
            const now = this.audioContext.currentTime;
            const scheduledStart = Math.max(
                this.nextPcmStartTime,
                now + (this.pcmSources.size === 0 ? PCM_START_LEAD_SECONDS : 0),
            );
            this.nextPcmStartTime = scheduledStart + segmentDuration;
            this.pcmSources.add(source);
            const sourceGeneration = generation;
            source.onended = () => {
                if (sourceGeneration !== this.playbackGeneration) return;
                this.pcmSources.delete(source);
                if (this.pcmSources.size === 0) {
                    this.nextPcmStartTime = this.audioContext.currentTime;
                    if (this.streamEnded) {
                        this.finishPlaybackState();
                    } else {
                        this._isPlaying = false;
                        this.stopAnalysis();
                        this.broadcastAnalysis({ amplitude: 0, lowFreqEnergy: 0, highFreqEnergy: 0 });
                        this.broadcastPlayState(false);
                    }
                }
            };

            source.start(scheduledStart);
            if (!this._isPlaying) {
                this._isPlaying = true;
                this.broadcastPlayState(true);
            }
            this.startAnalysis();
        }
    }

    private async waitForPcmCapacity(incomingDuration: number, generation: number): Promise<void> {
        while (generation === this.playbackGeneration) {
            const queuedSeconds = Math.max(0, this.nextPcmStartTime - this.audioContext.currentTime);
            if (queuedSeconds + incomingDuration <= MAX_PCM_QUEUED_SECONDS) {
                return;
            }
            await new Promise<void>(resolve => window.setTimeout(resolve, 25));
        }
    }

    private scheduleWav() {
        // Schedule consecutive decoded chunks on the audio clock, independent of UI callback latency.
        while (this.wavQueue.has(this.nextWavPlaybackSequence)) {
            const { buffer, cues } = this.wavQueue.get(this.nextWavPlaybackSequence)!;
            this.wavQueue.delete(this.nextWavPlaybackSequence++);
            const source = this.audioContext.createBufferSource();
            source.buffer = buffer;
            source.connect(this.analyser);
            const start = Math.max(this.audioContext.currentTime, this.nextWavStartTime);
            this.wavSources.set(source, { start, cues });
            this.nextWavStartTime = start + buffer.duration;
            source.onended = () => {
                if (!this.wavSources.delete(source)) return;
                source.disconnect();
                if (!this.wavSources.size) {
                    this.timedSource = undefined;
                    this.finishPlaybackState();
                }
            };
            try {
                source.start(start);
            } catch (error) {
                this.failPlayback(error instanceof Error ? error.message : String(error));
                return;
            }
            if (!this._isPlaying) {
                this._isPlaying = true;
                this.broadcastPlayState(true);
                this.startAnalysis();
            }
        }
    }

    private syncWavTiming() {
        let current;
        for (const item of this.wavSources.values()) {
            if (item.start > this.audioContext.currentTime) break;
            current = item;
        }
        if (current?.cues === this.timedSource?.cues && (!current?.cues || current.start === this.timedSource?.start)) return;
        this.timedSource = current?.cues ? { start: current.start, cues: current.cues } : undefined;
        this.syncDetector();
    }

    private flushAppendQueue() {
        if (!this.sourceBuffer || this.sourceBuffer.updating) {
            return;
        }

        if (!this.mediaSource || this.mediaSource.readyState !== "open") {
            return;
        }

        const chunk = this.appendQueue.shift();
        if (!chunk) {
            this.tryEndStream();
            return;
        }

        try {
            this.sourceBuffer.appendBuffer(chunk);
            this.startPlaybackIfNeeded();
        } catch (error) {
            console.error("[Audio] Failed to append streaming chunk:", error);
            this.failPlayback("Failed to append streaming audio data.");
        }
    }

    private startPlaybackIfNeeded() {
        if (this.playbackStarted) {
            return;
        }

        this.playbackStarted = true;
        const generation = this.playbackGeneration;
        this.audioElement.play().catch(error => {
            if (generation !== this.playbackGeneration) return;
            this.failPlayback(error instanceof Error ? error.message : String(error));
        });
    }

    private failPlayback(message: string): void {
        const generation = this.playbackGeneration;
        this.broadcastPlaybackError(message);
        if (generation === this.playbackGeneration) this.stop();
    }

    private tryEndStream() {
        if (!this.streamEnded || !this.mediaSource || !this.sourceBuffer) {
            return;
        }

        if (this.appendQueue.length > 0 || this.sourceBuffer.updating) {
            return;
        }

        try {
            if (this.mediaSource.readyState === "open") {
                this.mediaSource.endOfStream();
            }
        } catch (error) {
            console.warn("[Audio] Failed to finalize media stream:", error);
        }
    }

    private startAnalysis() {
        if (this.analysisActive) {
            return;
        }

        this.analysisActive = true;
        this.syncDetector();
        const timeDomain = new Uint8Array(this.analyser.frequencyBinCount);
        const freqDomain = new Uint8Array(this.analyser.frequencyBinCount);
        const sampleRate = this.audioContext.sampleRate;
        const binCount = this.analyser.frequencyBinCount;
        const binHz = sampleRate / (binCount * 2);

        const lowStart = Math.floor(200 / binHz);
        const lowEnd = Math.min(Math.ceil(800 / binHz), binCount - 1);
        const highStart = Math.floor(1500 / binHz);
        const highEnd = Math.min(Math.ceil(4000 / binHz), binCount - 1);

        const update = () => {
            if (!this.analysisActive) {
                this.animationFrameId = undefined;
                return;
            }

            if (this.audioContext.state === "suspended") {
                this.animationFrameId = requestAnimationFrame(update);
                return;
            }

            this.analyser.getByteTimeDomainData(timeDomain);
            let sum = 0;
            for (let i = 0; i < timeDomain.length; i++) {
                const v = (timeDomain[i] - 128) / 128.0;
                sum += v * v;
            }
            const rms = Math.sqrt(sum / timeDomain.length);
            const amplitude = Math.min(rms * 4.0, 1.0);

            this.analyser.getByteFrequencyData(freqDomain);

            let lowSum = 0;
            let lowCount = 0;
            for (let i = lowStart; i <= lowEnd; i++) {
                lowSum += freqDomain[i];
                lowCount++;
            }

            let highSum = 0;
            let highCount = 0;
            for (let i = highStart; i <= highEnd; i++) {
                highSum += freqDomain[i];
                highCount++;
            }

            const lowFreqEnergy = lowCount > 0 ? Math.min((lowSum / lowCount) / 180, 1.0) : 0;
            const highFreqEnergy = highCount > 0 ? Math.min((highSum / highCount) / 180, 1.0) : 0;

            let midSum = 0;
            for (let i = lowEnd + 1; i < highStart; i++) midSum += freqDomain[i];
            const midFreqEnergy = Math.min(midSum / (180 * Math.max(1, highStart - lowEnd - 1)), 1);
            if (this.wavSources.size) this.syncWavTiming();
            const timing = this.timedSource;
            const viseme = timing
                ? visemeAt(timing.cues, (this.audioContext.currentTime - timing.start) * 1000)
                : this.detector?.read();
            this.broadcastAnalysis({ amplitude, lowFreqEnergy, midFreqEnergy, highFreqEnergy, viseme });
            this.animationFrameId = requestAnimationFrame(update);
        };

        update();
    }

    private stopAnalysis() {
        this.analysisActive = false;
        this.syncDetector();

        if (this.animationFrameId !== undefined) {
            cancelAnimationFrame(this.animationFrameId);
            this.animationFrameId = undefined;
        }
    }

    private broadcastAnalysis(data: AudioAnalysis) {
        this.analysisListeners.forEach(listener => listener(data));
    }

    private broadcastPlayState(playing: boolean) {
        this.playStateListeners.forEach(listener => listener(playing));
    }

    private broadcastPlaybackError(message: string): void {
        this.playbackErrorListeners.forEach(listener => listener(message));
    }

    private finishPlaybackState(): void {
        this._isPlaying = false;
        this.stopAnalysis();
        this.broadcastAnalysis({ amplitude: 0, lowFreqEnergy: 0, highFreqEnergy: 0 });
        this.broadcastPlayState(false);
    }
}
