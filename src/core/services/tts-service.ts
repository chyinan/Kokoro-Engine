import { events } from "@/lib/generated/ipc";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { cancelTts, getLatestTtsRequestId, finishChatPlayback } from "../../lib/kokoro-bridge";
import { chatApplication, type ChatApplication } from "../../lib/chat/application";
import { chatEventMatchesView } from "../../lib/chat/projection";
import type { ChatPlaybackScope } from "../../lib/kokoro-bridge";
import type { TtsAudioFormat } from "../types/mod";
import { audioPlayer } from "../services";
import { VoiceInterruptService } from "./voice-interrupt-service";
import { stopBrowserSpeech, trackBrowserSpeech } from "./browser-speech-timing";

/**
 * Browser-native SpeechSynthesis wrapper.
 * Used as fallback when the Rust backend signals BrowserDelegate.
 */
class BrowserSpeechSynthesis {
    private generation = 0;
    private cleanupCertain = true;
    private synthesis: SpeechSynthesis | null;

    constructor() {
        this.synthesis = typeof window !== "undefined" ? window.speechSynthesis : null;
    }

    speak(
        text: string,
        voice: string | null | undefined,
        speed: number | null | undefined,
        pitch: number | null | undefined,
        onStart: () => void,
        onEnd: () => void,
        onError: (message: string) => void,
    ): void {
        if (!this.synthesis) {
            onError("Browser speech playback is unavailable.");
            return;
        }

        const utterance = new SpeechSynthesisUtterance(text);

        if (speed != null) utterance.rate = speed;
        if (pitch != null) utterance.pitch = pitch;
        const generation = this.generation;
        utterance.onstart = () => {
            if (generation !== this.generation) return;
            trackBrowserSpeech(utterance);
            onStart();
        };
        utterance.onend = () => { stopBrowserSpeech(utterance); onEnd(); };
        utterance.onerror = event => {
            stopBrowserSpeech(utterance);
            onError(`Browser speech playback failed: ${event.error}`);
        };

        // Try to find the requested voice
        if (voice) {
            const voices = this.synthesis.getVoices();
            const match = voices.find(
                v => v.name === voice || v.voiceURI === voice || v.lang.startsWith(voice)
            );
            if (match) utterance.voice = match;
        }

        this.synthesis.speak(utterance);
    }

    cancel(): void {
        this.generation++;
        stopBrowserSpeech();
        try {
            this.synthesis?.cancel();
            if (this.synthesis?.speaking || this.synthesis?.pending) this.cleanupCertain = false;
        } catch {
            this.cleanupCertain = false;
        }
    }

    get cleanupConfirmed(): boolean {
        return this.cleanupCertain;
    }

    get isAvailable(): boolean {
        return this.synthesis !== null;
    }

    get isSpeaking(): boolean {
        return this.synthesis?.speaking ?? false;
    }
}

const MAX_PENDING_TTS_AUDIO_BYTES = 1_000_000;
// Complete WAV responses from non-streaming providers are whole assets, not
// streaming backlog. The separate bounded allowance matches the backend's
// existing 12 MiB speech-alignment envelope.
const MAX_PENDING_WAV_BYTES = 12 * 1024 * 1024;

type PendingAudio = { stream: number; wav: number };
const emptyPendingAudio = (): PendingAudio => ({ stream: 0, wav: 0 });

function audioBudget(data: number[] | Uint8Array, format?: TtsAudioFormat | null): keyof PendingAudio {
    // Only a RIFF/WAVE asset whose header declares this complete event length
    // may use the WAV allowance. Never treat a large PCM/MP3 fragment as WAV.
    if ((!format || format.codec === "wav") && data.length >= 12
        && data[0] === 82 && data[1] === 73 && data[2] === 70 && data[3] === 70
        && data[8] === 87 && data[9] === 65 && data[10] === 86 && data[11] === 69
        && data[4] + data[5] * 256 + data[6] * 65_536 + data[7] * 16_777_216 === data.length - 8) {
        return "wav";
    }
    return "stream";
}

function reserveAudio(pending: PendingAudio, budget: keyof PendingAudio, length: number): boolean {
    const limit = budget === "wav" ? MAX_PENDING_WAV_BYTES : MAX_PENDING_TTS_AUDIO_BYTES;
    if (length > limit - pending[budget]) return false;
    pending[budget] += length;
    return true;
}

export class TtsService {
    constructor(private readonly chats: Pick<ChatApplication, "getSnapshot" | "subscribe" | "refresh"> = chatApplication) {}

    private activeChatScope: ChatPlaybackScope | null = null;
    private startSequence = 0;
    private pendingStart: { requestId: string; lease: string | null; ready: Promise<void>; audio: PendingAudio } | null = null;
    private removeSelectionListener: (() => void) | null = null;
    private unlistenFunctions: (() => void)[] = [];
    private browserTTS = new BrowserSpeechSynthesis();
    private voiceInterrupt = new VoiceInterruptService();
    private interruptCleanup: (() => void) | null = null;
    /** Generation counter — incremented on each init/cleanup to invalidate stale async listeners */
    private generation = 0;
    /** Playback generation — invalidates audio that arrives after a stream is interrupted/ended. */
    private playbackGeneration = 0;
    private isStreamActive = false;
    private activeRequestId: string | null = null;
    private activeMediaLease: string | null = null;
    private latestMediaEpoch = 0n;
    private stoppedManualRequestId: string | null = null;
    private serverEnded = false;
    private browserPending = 0;
    private audioEventQueue: Promise<void> = Promise.resolve();
    private pendingAudio = emptyPendingAudio();
    private removePlayStateListener: (() => void) | null = null;
    private removePlaybackErrorListener: (() => void) | null = null;
    private removeStopEventListener: (() => void) | null = null;
    private removeReplacementEventListener: (() => void) | null = null;
    private removeInterruptSettingsListener: (() => void) | null = null;
    private interruptGeneration = 0;

    async init(): Promise<void> {
        // Tear down any previous listeners before re-registering
        this.cleanupListeners();
        this.removePlayStateListener?.();
        this.removePlaybackErrorListener?.();
        this.removeStopEventListener?.();
        this.removeReplacementEventListener?.();
        this.removeInterruptSettingsListener?.();
        const gen = ++this.generation; // unique id for THIS init() call
        // A default Any listener receives targeted events in every WebView.
        // Scope all playback listeners to the selected physical output window.
        const playbackWindow = getCurrentWindow();

        console.log(`[TTS] Initializing (gen=${gen})...`);

        this.removePlayStateListener = audioPlayer.onPlayStateChange((playing) => {
            if (this.generation !== gen || !this.isStreamActive) return;
            if (playing) {
                this.startVoiceInterrupt();
            } else {
                // Finishing an empty audio stream also emits false while Web Speech is still talking.
                if (this.browserPending === 0) this.stopVoiceInterrupt();
                this.finishIfDrained();
            }
        });
        this.removePlaybackErrorListener = audioPlayer.onPlaybackError(message => {
            this.failPlayback(this.activeRequestId, this.playbackGeneration, message);
        });
        if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
            const stopPlayback = (event: Event) => {
                const detail = (event as CustomEvent<{ request_id: string }>).detail;
                void this.stopPlayback(detail?.request_id);
            };
            window.addEventListener("kokoro-tts-stop", stopPlayback);
            this.removeStopEventListener = () => window.removeEventListener("kokoro-tts-stop", stopPlayback);

            const replacePlayback = (event: Event) => {
                const detail = (event as CustomEvent<{ replaced_request_id?: string | null }>).detail;
                const replacedId = detail?.replaced_request_id;
                if (replacedId && this.activeRequestId === replacedId) {
                    void this.stopPlayback(replacedId);
                }
            };
            window.addEventListener("kokoro-tts-replacing", replacePlayback);
            this.removeReplacementEventListener = () => window.removeEventListener("kokoro-tts-replacing", replacePlayback);

            const syncInterrupt = () => {
                if (localStorage.getItem("kokoro_voice_interrupt") !== "true") {
                    if (this.interruptCleanup) this.stopVoiceInterrupt();
                } else if (this.isStreamActive && (audioPlayer.isPlaying || this.browserTTS.isSpeaking)) {
                    this.startVoiceInterrupt();
                }
            };
            window.addEventListener("kokoro-stt-settings-changed", syncInterrupt);
            window.addEventListener("storage", syncInterrupt);
            this.removeInterruptSettingsListener = () => {
                window.removeEventListener("kokoro-stt-settings-changed", syncInterrupt);
                window.removeEventListener("storage", syncInterrupt);
            };
        }

        // Listen for Start
        const unlistenStart = await events.ttsStart(playbackWindow).listen((event) => {
            if (this.generation !== gen) return;
            const requestId = event.payload.request_id ?? getLatestTtsRequestId() ?? "legacy-tts-request";
            const lease = event.payload.media_lease ?? null;
            if (lease !== null) {
                if (!/^[1-9]\d{0,19}$/.test(lease)) return;
                // A replay of the current/pending Start must not clear or release
                // the actual owner. Other old Starts can only ACK their own epoch.
                if (lease === this.activeMediaLease || lease === this.pendingStart?.lease) return;
                const epoch = BigInt(lease);
                if (epoch <= this.latestMediaEpoch) {
                    void this.ackPlayback(requestId, lease).catch(() => {});
                    return;
                }
                this.latestMediaEpoch = epoch;
            } else if (this.activeMediaLease || this.pendingStart?.lease) {
                return; // an unstamped legacy event cannot replace a native lease
            }
            const latestRequestId = getLatestTtsRequestId();
            if (requestId === this.stoppedManualRequestId ||
                (!requestId.startsWith("chat_") && latestRequestId && requestId !== latestRequestId)) {
                // Rust records playback before emitting Start. Release only an explicit ID.
                if (event.payload.request_id) void this.ackPlayback(requestId, lease).catch(() => {});
                return;
            }
            if (this.pendingStart && (this.pendingStart.requestId !== requestId || this.pendingStart.lease !== lease)) {
                const pending = this.pendingStart;
                this.rejectStart(pending.requestId, pending.lease, pending.requestId !== requestId);
            }
            const sequence = ++this.startSequence;
            const scope = event.payload.chat_scope;
            if (!scope) {
                this.pendingStart = null;
                this.acceptStart(requestId, null, lease);
                return;
            }
            // Validate before replacing any current output. A late A start must
            // not clear a valid B/manual stream while its scope is being checked.
            const ready = this.chats.refresh().then(() => {
                if (this.generation !== gen || sequence !== this.startSequence) return;
                if (this.scopeMatchesView(scope)) this.acceptStart(requestId, scope, lease);
                else this.rejectStart(requestId, lease);
            }, () => {
                if (sequence === this.startSequence) this.rejectStart(requestId, lease);
            }).finally(() => {
                if (this.pendingStart?.ready === ready) this.pendingStart = null;
            });
            this.pendingStart = { requestId, lease, ready, audio: emptyPendingAudio() };
            return ready;
        });
        if (this.generation !== gen) { unlistenStart(); return; }
        this.unlistenFunctions.push(unlistenStart);

        // Listen for Audio Chunks (from Rust providers)
        const unlistenAudio = await events.ttsAudio(playbackWindow).listen(async (event) => {
            const { data, format } = event.payload;
            const budget = audioBudget(data, format);
            if (this.pendingStart && this.pendingStart.requestId === event.payload.request_id
                && this.pendingStart.lease === (event.payload.media_lease ?? null)) {
                const pending = this.pendingStart;
                if (!reserveAudio(pending.audio, budget, data.length)) {
                    ++this.startSequence;
                    this.pendingStart = null;
                    this.rejectStart(pending.requestId, pending.lease);
                    return;
                }
                await pending.ready;
            }
            if (this.generation !== gen || !this.isCurrentEvent(event.payload)) return;
            const playbackGeneration = this.playbackGeneration;
            if (!reserveAudio(this.pendingAudio, budget, data.length)) {
                this.failPlayback(this.activeRequestId, playbackGeneration, "Buffered audio exceeded the playback limit.");
                return;
            }
            this.audioEventQueue = this.audioEventQueue
                .then(async () => {
                    if (!this.isCurrentEvent(event.payload)
                        || playbackGeneration !== this.playbackGeneration) return;
                    await audioPlayer.queueAudio(data, format);
                })
                .catch(error => {
                    this.failPlayback(event.payload.request_id ?? this.activeRequestId, playbackGeneration,
                        error instanceof Error ? error.message : String(error));
                })
                .finally(() => {
                    if (playbackGeneration === this.playbackGeneration) {
                        this.pendingAudio[budget] = Math.max(0, this.pendingAudio[budget] - data.length);
                    }
                });
        });
        if (this.generation !== gen) { unlistenAudio(); return; }
        this.unlistenFunctions.push(unlistenAudio);

        // Listen for Browser Delegate (frontend handles TTS)
        const unlistenBrowserDelegate = await events.ttsBrowserDelegate(playbackWindow).listen(async (event) => {
                if (this.pendingStart && this.pendingStart.requestId === event.payload.request_id
                && this.pendingStart.lease === (event.payload.media_lease ?? null)) await this.pendingStart.ready;
                if (this.generation !== gen || !this.isCurrentEvent(event.payload)) return;
                const { text, voice, speed, pitch } = event.payload;
                const requestId = this.activeRequestId;
                const playbackGeneration = this.playbackGeneration;
                this.browserPending++;
                try {
                    this.browserTTS.speak(
                        text,
                        voice,
                        speed,
                        pitch,
                        () => {
                            if (requestId && this.isCurrentRequest(requestId)
                                && playbackGeneration === this.playbackGeneration) {
                                this.startVoiceInterrupt();
                            }
                        },
                        () => this.onBrowserUtteranceEnd(requestId, playbackGeneration),
                        message => this.failPlayback(requestId, playbackGeneration, message),
                    );
                } catch (error) {
                    this.failPlayback(requestId, playbackGeneration, error instanceof Error ? error.message : String(error));
                }
            });
        if (this.generation !== gen) { unlistenBrowserDelegate(); return; }
        this.unlistenFunctions.push(unlistenBrowserDelegate);

        // Listen for End
        const unlistenError = await events.ttsError(playbackWindow).listen(async (event) => {
            if (this.pendingStart && this.pendingStart.requestId === event.payload.request_id
                && this.pendingStart.lease === (event.payload.media_lease ?? null)) await this.pendingStart.ready;
            if (this.generation !== gen || !this.isCurrentEvent(event.payload)) return;
            console.warn("[TTS] Synthesis request failed:", event.payload.error);
        });
        if (this.generation !== gen) { unlistenError(); return; }
        this.unlistenFunctions.push(unlistenError);

        const unlistenEnd = await events.ttsEnd(playbackWindow).listen(async (event) => {
            if (this.pendingStart && this.pendingStart.requestId === event.payload.request_id
                && this.pendingStart.lease === (event.payload.media_lease ?? null)) await this.pendingStart.ready;
            if (this.generation !== gen) return;
            if (!this.isCurrentEvent(event.payload)) return;
            if (event.payload.status === "cancelled") {
                // Invalidate pending audio before it can report an error for this cancelled request.
                await this.stopPlayback(event.payload.request_id ?? this.activeRequestId);
                return;
            }
            const playbackGeneration = this.playbackGeneration;
            await this.audioEventQueue;
            if (playbackGeneration !== this.playbackGeneration || !this.isCurrentEvent(event.payload)) return;
            this.serverEnded = true;
            audioPlayer.finishStream();
            this.finishIfDrained();
        });
        if (this.generation !== gen) { unlistenEnd(); return; }
        this.unlistenFunctions.push(unlistenEnd);
    }

    private acceptStart(requestId: string, scope: ChatPlaybackScope | null, lease: string | null): void {
        const replaced = this.activeRequestId !== requestId || this.activeMediaLease !== lease ? this.activeRequestId : null;
        const replacedLease = this.activeMediaLease;
        this.playbackGeneration++;
        this.activeRequestId = requestId;
        this.activeMediaLease = lease;
        this.activeChatScope = scope;
        this.isStreamActive = true;
        this.serverEnded = false;
        this.browserPending = 0;
        this.audioEventQueue = Promise.resolve();
        this.pendingAudio = emptyPendingAudio();
        audioPlayer.clearQueue();
        this.browserTTS.cancel();
        // Backend release now authorizes a future Live call in another window.
        // Acknowledge only after both local output paths are stopped/fenced.
        if (replaced) void this.ackPlayback(replaced, replacedLease, undefined, this.localPlaybackCleanupConfirmed()).catch(() => {});
        if (scope) {
            this.removeSelectionListener ??= this.chats.subscribe(() => {
                if (this.activeChatScope && !this.scopeMatchesView()) void this.stopPlayback(this.activeRequestId);
            });
        }
    }

    private localPlaybackCleanupConfirmed(): boolean {
        return audioPlayer.cleanupConfirmed && this.browserTTS.cleanupConfirmed;
    }

    private ackPlayback(requestId: string, lease: string | null, error?: string, clean = true): Promise<void> {
        return lease !== null ? finishChatPlayback(requestId, error, lease, clean)
            : error === undefined ? finishChatPlayback(requestId) : finishChatPlayback(requestId, error);
    }

    private rejectStart(requestId: string, lease: string | null, cancel = true): void {
        if (cancel) void cancelTts(requestId).catch(() => {});
        void this.ackPlayback(requestId, lease).catch(() => {});
    }

    private cleanupListeners() {
        ++this.startSequence;
        if (this.pendingStart) this.rejectStart(this.pendingStart.requestId, this.pendingStart.lease);
        this.pendingStart = null;
        this.removeSelectionListener?.();
        this.removeSelectionListener = null;
        this.unlistenFunctions.forEach(fn => fn());
        this.unlistenFunctions = [];
    }

    cleanup() {
        this.generation++; // invalidate any in-flight init()
        this.cleanupListeners();
        this.removePlayStateListener?.();
        this.removePlayStateListener = null;
        this.removePlaybackErrorListener?.();
        this.removePlaybackErrorListener = null;
        this.removeStopEventListener?.();
        this.removeStopEventListener = null;
        this.removeReplacementEventListener?.();
        this.removeReplacementEventListener = null;
        this.removeInterruptSettingsListener?.();
        this.removeInterruptSettingsListener = null;
        void this.stopPlayback();
    }

    private failPlayback(requestId: string | null, generation: number, message: string): void {
        if (!requestId || generation !== this.playbackGeneration || !this.isCurrentRequest(requestId)) return;
        void this.stopPlayback(requestId, message);
        // Settings previews also use this event to report errors.
        void Promise.resolve(events.ttsPlaybackError.emit({ request_id: requestId, error: message }))
            .catch(error => console.warn("[TTS] Failed to report playback error:", error));
    }

    async stopPlayback(requestId?: string | null, error?: string): Promise<void> {
        const pending = this.pendingStart;
        const stoppedPending = pending && (!requestId || pending.requestId === requestId);
        if (stoppedPending) {
            ++this.startSequence;
            this.rejectStart(pending.requestId, pending.lease);
            this.pendingStart = null;
        }
        // Stop can precede delivery of a manual Start already emitted by Rust.
        // Older manual IDs are rejected by the latest-request check on Start.
        const latestManualId = getLatestTtsRequestId();
        if (latestManualId && (!requestId || requestId === latestManualId)) {
            this.stoppedManualRequestId = latestManualId;
        }
        if (requestId && requestId !== this.activeRequestId) {
            // A pending/stale preview does not own the current player's audio.
            if (!stoppedPending) await this.cancelPlaybackRequests([requestId]);
            return;
        }
        const finishingId = this.activeRequestId;
        const finishingLease = this.activeMediaLease;
        const requestIdsToCancel = requestId
            ? [requestId]
            : [...new Set([this.activeRequestId, latestManualId].filter((id): id is string => Boolean(id)))];
        this.playbackGeneration++;
        this.activeRequestId = null;
        this.activeMediaLease = null;
        this.activeChatScope = null;
        this.isStreamActive = false;
        this.serverEnded = false;
        this.browserPending = 0;
        this.pendingAudio = emptyPendingAudio();
        this.audioEventQueue = Promise.resolve();
        audioPlayer.stop();
        this.browserTTS.cancel();
        this.stopVoiceInterrupt();
        if (finishingId) {
            const finishing = this.ackPlayback(finishingId, finishingLease, error, this.localPlaybackCleanupConfirmed());
            void finishing.catch(reportError => {
                if (error) console.warn("[TTS] Failed to record playback error:", reportError);
            });
        }
        await this.cancelPlaybackRequests(requestIdsToCancel);
    }

    private async cancelPlaybackRequests(requestIds: string[]): Promise<void> {
        for (const requestToCancel of requestIds) {
            try {
                await cancelTts(requestToCancel);
            } catch (error) {
                // Cancellation is best-effort and should never be surfaced as a network alert.
                console.warn("[TTS] Backend cancellation request failed:", error);
            }
        }
    }

    // ── Voice Interruption ─────────────────────────────

    private startVoiceInterrupt(): void {
        const enabled = localStorage.getItem("kokoro_voice_interrupt") === "true";
        if (!enabled) return;

        if (this.interruptCleanup) return;
        const requestId = this.activeRequestId;
        const generation = ++this.interruptGeneration;
        this.interruptCleanup = this.voiceInterrupt.onInterrupt(() => {
            if (generation !== this.interruptGeneration || !requestId || !this.isCurrentRequest(requestId)
                || localStorage.getItem("kokoro_voice_interrupt") !== "true") return;
            console.log("[TTS] Voice interrupt triggered — stopping playback");
            void this.stopPlayback(requestId);

            // Bridge to STT: emit event so ChatPanel can start listening
            const sttEnabled = localStorage.getItem("kokoro_stt_enabled") === "true";
            if (sttEnabled) {
                events.voiceInterruptStt.emit({});
            }
        });

        this.voiceInterrupt.start().catch(err => {
            console.warn("[TTS] Failed to start voice interrupt:", err);
        });
    }

    private stopVoiceInterrupt(): void {
        ++this.interruptGeneration;
        this.voiceInterrupt.stop();
        this.interruptCleanup?.();
        this.interruptCleanup = null;
    }

    private scopeMatchesView(scope = this.activeChatScope): boolean {
        if (!scope) return true; // Explicit manual speech has no chat-view lifetime.
        const view = this.chats.getSnapshot();
        return view.generation === scope.selection_generation && chatEventMatchesView(view, scope);
    }

    private isCurrentEvent(event: { request_id?: string | null; media_lease?: string | null }): boolean {
        return (event.media_lease ?? null) === this.activeMediaLease && this.isCurrentRequest(event.request_id);
    }

    private isCurrentRequest(requestId?: string | null): boolean {
        return this.isStreamActive
            && this.scopeMatchesView()
            && (requestId == null || this.activeRequestId === requestId);
    }

    private onBrowserUtteranceEnd(requestId: string | null, playbackGeneration: number): void {
        if (!requestId || !this.isCurrentRequest(requestId)
            || playbackGeneration !== this.playbackGeneration) return;
        this.browserPending = Math.max(0, this.browserPending - 1);
        if (this.browserPending === 0) this.stopVoiceInterrupt();
        this.finishIfDrained();
    }

    private finishIfDrained(): void {
        if (!this.serverEnded || this.browserPending > 0 || audioPlayer.isPlaying
            || audioPlayer.hasPendingMediaPlayback || this.browserTTS.isSpeaking) {
            return;
        }
        if (this.activeRequestId) void this.ackPlayback(this.activeRequestId, this.activeMediaLease, undefined, this.localPlaybackCleanupConfirmed()).catch(() => {});
        this.isStreamActive = false;
        this.serverEnded = false;
        this.activeRequestId = null;
        this.activeMediaLease = null;
        this.activeChatScope = null;
        this.playbackGeneration++;
        this.stopVoiceInterrupt();
    }
}

export const ttsService = new TtsService();
