// Offline VoiceSession contract. Deliberately uninstantiated by the application.
// F only admits injected simulations; there is no device, network, chat-submit,
// IPC, adapter registration or live tool execution here.
const MAX_FRAME_BYTES = 16_384;
const MAX_PENDING_BYTES = 1_000_000;
const MAX_PENDING_FRAMES = 64;
const MAX_DELEGATES = 16;
const MAX_TRACK_TOKENS = 64;
const OPEN_TIMEOUT_MS = 15_000;
const MEDIA_TIMEOUT_MS = 15_000;
const DELEGATE_TIMEOUT_MS = 30_000;
const PCM_FORMAT = Object.freeze({ codec: "pcm_s16_le", sample_rate: 24_000, channels: 1 } as const);

export interface VoiceScope {
    readonly session: string;
    readonly window: string;
    readonly character: string;
    readonly conversation: string;
    readonly selection: number;
}
export interface VoiceStamp {
    readonly session: string;
    readonly epoch: number;
}
interface Transcript {
    readonly revision: number;
    readonly text: string;
    readonly state: "partial" | "revision" | "final";
}

/** Normalized fixture, not a provider wire format or permission to run a tool.
 * Some services announce a task id without its text. Never complete it from a transcript. */
interface HostTaskNotice { readonly kind: "host-task"; readonly text?: string }
export interface FakeHostTask {
    readonly id: string;
    readonly stamp: VoiceStamp;
    readonly scope: VoiceScope;
    readonly text: string;
}
type HostReceipt = "completed" | "denied" | "unavailable";

// null = invalid; undefined = valid id-only notice. Only normalized JSON data
// is admitted; a provider cannot select a tool, originating role or permission.
function readHostTaskText(value: unknown): string | undefined | null {
    if (!value || typeof value !== "object") return null;
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && proto !== Object.prototype) return null;
    if (Object.getOwnPropertyDescriptor(value, "kind")?.value !== "host-task"
        || Reflect.ownKeys(value).some(key => key !== "kind" && key !== "text")) return null;
    const field = Object.getOwnPropertyDescriptor(value, "text");
    if (!field) return undefined;
    const text: unknown = field.value;
    return typeof text === "string" && text.length <= 2048 && text.trim().length > 0 ? text : null;
}

export type VoiceEvent = VoiceStamp & (
    | { kind: "closed" }
    | { kind: "error" }
    | { kind: "pcm"; output: number; seq: number; bytes: Uint8Array }
    | { kind: "track"; output: number; token: string }
    | ({ kind: "transcript" } & Transcript)
    | { kind: "delegate"; id: string; request: HostTaskNotice }
    | { kind: "cancel-delegate"; id: string }
);

/**
 * One fake transport attempt. Commands are scoped to their stamp. open may
 * finish late; close must synchronously invalidate the attempt, is idempotent,
 * and cannot affect another stamp. Actual I/O adapters are intentionally absent.
 * PCM is fixed synthetic mono 24kHz s16le, not format negotiation. Track is only
 * an opaque fixture token, not an actual browser MediaStreamTrack.
 */
export interface VoiceSessionTransport {
    readonly simulation: true;
    readonly delegation?: "host-task";
    readonly media: "pcm" | "track";
    open(stamp: VoiceStamp, emit: (event: VoiceEvent) => Promise<boolean>, signal: AbortSignal): Promise<void>;
    input(stamp: VoiceStamp, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
    stopOutput(stamp: VoiceStamp, generation: number): void;
    close(stamp: VoiceStamp): void;
    result?(stamp: VoiceStamp, id: string, result: HostReceipt): void;
}
interface ReservedPcm {
    queue(bytes: Uint8Array): Promise<void>;
    release(): void;
}
export interface VoiceOutputSink {
    /** Optional paired one-use graph ownership hooks; only bind after the lease. */
    activate?(): boolean;
    isCurrent?(): boolean;
    close?(): void;
    /** Graph-backed sinks must reserve before a frame is copied. */
    reservePcm?(frames: number): ReservedPcm | null;
    /** Only for offline sinks without a playout clock. */
    queue?(bytes: Uint8Array, format: typeof PCM_FORMAT): Promise<void>;
    attachOpaqueTrack?(token: string): void;
    /** Must synchronously invalidate queued/in-flight output for this lease. */
    stop(): void;
}
export interface FakeDelegateHost {
    approve(task: FakeHostTask, signal: AbortSignal): Promise<boolean>;
    execute(task: FakeHostTask, signal: AbortSignal): Promise<void>;
}
// A false result denies both admission and subsequent activity. Production
// integration must supply authoritative selection and policy; no caller exists here.
type SelectionCheck = (scope: VoiceScope) => boolean;

function isId(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= 128;
}
function isIndex(value: number): boolean {
    return Number.isSafeInteger(value) && value >= 0;
}
function isFrame(bytes: Uint8Array): boolean {
    return bytes instanceof Uint8Array && bytes.length > 0 &&
        bytes.length <= MAX_FRAME_BYTES && bytes.length % 2 === 0;
}
function selected(check: SelectionCheck, scope: VoiceScope): boolean {
    try { return check(scope) === true; } catch { return false; }
}

/** Test lease only, not a process-global or cross-WebView media arbiter. */
export class VoiceOutputLease {
    private owner: VoiceStamp | null = null;
    private epoch = 0;
    private degraded = false;
    get isHeld(): boolean { return this.owner !== null; }
    get isDegraded(): boolean { return this.degraded; }
    acquire(session: string): VoiceStamp | null {
        if (this.isHeld || this.degraded || !isId(session) || this.epoch >= Number.MAX_SAFE_INTEGER) return null;
        this.owner = Object.freeze({ session, epoch: ++this.epoch });
        return this.owner;
    }
    owns(stamp: VoiceStamp): boolean { return this.owner === stamp; }
    release(stamp: VoiceStamp, clean = true): void {
        if (!this.owns(stamp)) return;
        if (!clean) this.quarantine();
        this.owner = null;
    }
    quarantine(): void { this.degraded = true; }
}

class VoiceDeadline extends Error {}

// A deadline or cancellation settles the local wait even if a fixture is late.
// Cleanup contracts above still require synchronous revocation of underlying work.
async function bounded<T>(operation: () => Promise<T>, signal: AbortSignal, timeout: number): Promise<T> {
    if (signal.aborted) throw new Error("Voice session cancelled");
    let timer!: ReturnType<typeof setTimeout>;
    let abort!: () => void;
    const interrupted = new Promise<never>((_, reject) => {
        abort = () => reject(new Error("Voice session cancelled"));
        timer = setTimeout(() => reject(new VoiceDeadline("Voice session operation timed out")), timeout);
        signal.addEventListener("abort", abort, { once: true });
    });
    try {
        let pending: Promise<T>;
        try { pending = operation(); } catch (error) { pending = Promise.reject(error); }
        return await Promise.race([pending, interrupted]);
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
    }
}

interface PendingMedia { count: number; bytes: number }
function reserve(pending: PendingMedia, bytes: Uint8Array): boolean {
    if (!isFrame(bytes) || pending.count >= MAX_PENDING_FRAMES ||
        pending.bytes + bytes.length > MAX_PENDING_BYTES) return false;
    ++pending.count;
    pending.bytes += bytes.length;
    return true;
}
function release(pending: PendingMedia, bytes: number): void {
    --pending.count;
    pending.bytes -= bytes;
}

interface DelegateEntry {
    readonly text: string | undefined;
    readonly abort: AbortController;
    state: "pending" | "terminal" | "cancelled" | "unknown";
    executing: boolean;
}

export class VoiceSessions {
    private attempt: VoiceSession | null = null;
    constructor(private readonly lease: VoiceOutputLease) {}

    async open(scope: VoiceScope, transport: VoiceSessionTransport, sink: VoiceOutputSink,
        isSelected: SelectionCheck, host?: FakeDelegateHost): Promise<VoiceSession | null> {
        const media = transport.media;
        if (![scope.session, scope.window, scope.character, scope.conversation].every(isId) ||
            !isIndex(scope.selection) || transport.simulation !== true ||
            (media !== "pcm" && media !== "track") ||
            (!!sink.activate !== !!sink.close) || (!!sink.activate !== !!sink.isCurrent) ||
            (media === "pcm" && !sink.reservePcm && !sink.queue) ||
            (media === "track" && !sink.attachOpaqueTrack)) return null;
        const frozen = Object.freeze({ session: scope.session, window: scope.window, character: scope.character,
            conversation: scope.conversation, selection: scope.selection });
        if (!selected(isSelected, frozen)) return null;
        const stamp = this.lease.acquire(frozen.session);
        if (!stamp) return null;
        const session = new VoiceSession(frozen, stamp, this.lease, transport, media, sink, isSelected,
            transport.delegation === "host-task" ? host : undefined);
        this.attempt = session;
        if (await session.connect()) return session;
        if (this.attempt === session) this.attempt = null;
        return null;
    }
    /** A caller can revoke even a not-yet-ready opening attempt. */
    closeCurrent(): void {
        const attempt = this.attempt;
        this.attempt = null;
        attempt?.close();
    }
}

class VoiceSession {
    private started = false;
    // A synchronously reentrant cancellation must not release the local lease
    // until the one-use graph activation hook has actually settled.
    private activatingGraph = false;
    private graphAcquired = false;
    private ready = false;
    private closed = false;
    private capturing = false;
    private muted = false;
    private inputEpoch = 0;
    private outputEpoch = 0;
    private nextSeq = 0;
    private pcmFailure: "pcm-capacity" | null = null;
    private track: string | null = null;
    private readonly seenTracks = new Set<string>();
    private outputWork: Promise<void> = Promise.resolve();
    private currentTranscript: Transcript | null = null;
    private readonly cancel = new AbortController();
    private captureCancel = new AbortController();
    private readonly inputPending: PendingMedia = { count: 0, bytes: 0 };
    private readonly outputPending: PendingMedia = { count: 0, bytes: 0 };
    private readonly delegates = new Map<string, DelegateEntry>();

    constructor(private readonly scope: VoiceScope, readonly stamp: VoiceStamp,
        private readonly lease: VoiceOutputLease, private readonly transport: VoiceSessionTransport,
        private readonly media: VoiceSessionTransport["media"], private readonly sink: VoiceOutputSink, private readonly selection: SelectionCheck,
        private readonly host?: FakeDelegateHost) {}

    get isReady(): boolean { return this.ready && !this.closed; }
    get isClosed(): boolean { return this.closed; }
    get outputFailure(): "pcm-capacity" | null { return this.pcmFailure; }
    get outputGeneration(): number { return this.outputEpoch; }
    get transcript(): Transcript | null { return this.currentTranscript; }

    async connect(): Promise<boolean> {
        if (this.started || this.closed) return false;
        this.started = true;
        if (this.sink.activate) {
            this.activatingGraph = true;
            let accepted = false;
            try {
                const result: unknown = this.sink.activate();
                if (result !== true && result !== false) {
                    void Promise.resolve(result).catch(() => {});
                    throw new Error("Voice graph activation must be synchronous");
                }
                this.graphAcquired = accepted = result;
            } catch {
                // Hook failure may have acquired resources before throwing.
                this.graphAcquired = true;
                this.lease.quarantine();
            } finally {
                this.activatingGraph = false;
            }
            if (this.closed) { this.finishClose(); return false; }
            if (!accepted) { this.close(); return false; }
        }
        try {
            await bounded(async () => {
                try {
                    await this.transport.open(this.stamp, event => this.event(event), this.cancel.signal);
                } finally {
                    // A cancelled fixture may acquire a resource before a late
                    // resolve OR rejection. Close only its stale stamp again.
                    if (this.closed) this.closeTransport();
                }
            }, this.cancel.signal, OPEN_TIMEOUT_MS);
            if (!this.current()) { this.close(); return false; }
            this.ready = true;
            return true;
        } catch { this.close(); return false; }
    }

    private current(): boolean {
        try {
            return !this.closed && this.lease.owns(this.stamp) && !this.lease.isDegraded &&
                selected(this.selection, this.scope) && (!this.sink.isCurrent || this.sink.isCurrent() === true) &&
                !this.closed;
        } catch { return false; }
    }
    private active(): boolean {
        if (!this.current()) { this.close(); return false; }
        return this.ready;
    }

    private invalidateInput(): void {
        const previous = this.captureCancel;
        this.captureCancel = new AbortController();
        ++this.inputEpoch;
        previous.abort();
    }
    startInput(): boolean {
        if (!this.active()) return false;
        const changed = !this.capturing || this.muted;
        this.capturing = true;
        this.muted = false;
        if (changed) this.invalidateInput();
        return true;
    }
    muteInput(value: boolean): boolean {
        if (!this.active() || !this.capturing) return false;
        const changed = value !== this.muted;
        this.muted = value;
        if (changed) this.invalidateInput();
        return true;
    }
    stopInput(): void {
        const changed = this.capturing;
        this.capturing = false;
        if (changed) this.invalidateInput();
    }
    async sendInput(bytes: Uint8Array): Promise<boolean> {
        if (!this.active() || !this.capturing || this.muted) return false;
        if (!reserve(this.inputPending, bytes)) { this.close(); return false; }
        const own = bytes.slice(), epoch = this.inputEpoch, capture = this.captureCancel.signal;
        try {
            // Revoke cooperative capture on mute/stop. The local wait only
            // races session cancellation/deadline, so a noncooperative old
            // send cannot escape pending accounting by repeated mute cycles.
            await bounded(() => this.transport.input(this.stamp, own, capture),
                this.cancel.signal, MEDIA_TIMEOUT_MS);
            return this.active() && epoch === this.inputEpoch && this.capturing && !this.muted;
        } catch (error) {
            if (error instanceof VoiceDeadline) {
                this.lease.quarantine();
                this.close();
            } else if (epoch === this.inputEpoch) this.close();
            return false;
        } finally { release(this.inputPending, own.length); }
    }
    stopOutput(): boolean {
        if (!this.active()) return false;
        if (this.outputEpoch === Number.MAX_SAFE_INTEGER) { this.close(); return false; }
        ++this.outputEpoch;
        this.nextSeq = 0;
        this.track = null;
        this.outputWork = Promise.resolve();
        try {
            this.synchronous(() => this.sink.stop()); // revoke local playback before notifying driver
            this.synchronous(() => this.transport.stopOutput(this.stamp, this.outputEpoch));
            return true;
        } catch { this.close(); return false; }
    }
    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.ready = false;
        this.capturing = false;
        this.muted = true;
        this.track = null;
        this.outputWork = Promise.resolve();
        this.currentTranscript = null;
        this.captureCancel.abort();
        this.cancel.abort();
        for (const entry of this.delegates.values()) this.cancelDelegate(entry);
        this.delegates.clear();
        this.seenTracks.clear();
        if (!this.activatingGraph) this.finishClose();
    }

    private finishClose(): void {
        let clean = true;
        if (this.lease.owns(this.stamp) && (!this.sink.activate || this.graphAcquired)) {
            try { this.synchronous(() => this.sink.close ? this.sink.close() : this.sink.stop()); } catch { clean = false; }
        }
        if (!this.closeTransport()) clean = false;
        this.lease.release(this.stamp, clean);
    }
    private closeTransport(): boolean {
        try { this.synchronous(() => this.transport.close(this.stamp)); return true; }
        catch { this.lease.quarantine(); return false; }
    }

    private synchronous(operation: () => void): void {
        // TS void permits async implementations structurally. Such a return
        // cannot prove cleanup; observe any rejection and quarantine the lease.
        const result: unknown = operation();
        if (result !== undefined) {
            void Promise.resolve(result).catch(() => {});
            this.lease.quarantine();
            throw new Error("Simulation control must be synchronous");
        }
    }

    private async event(event: VoiceEvent): Promise<boolean> {
        if (!event || event.session !== this.stamp.session || event.epoch !== this.stamp.epoch) return false;
        if (!this.current()) { this.close(); return false; }
        if (event.kind === "closed" || event.kind === "error") { this.close(); return true; }
        if (!this.ready) return false;
        if (event.kind === "transcript") {
            if (!isIndex(event.revision) || typeof event.text !== "string" || event.text.length > 8192 ||
                !["partial", "revision", "final"].includes(event.state)) { this.close(); return false; }
            if (!this.currentTranscript || event.revision > this.currentTranscript.revision)
                this.currentTranscript = Object.freeze({ revision: event.revision, text: event.text, state: event.state });
            // Display-only provisional metadata: no durable or synthetic final.
            return true;
        }
        if (event.kind === "delegate") return this.delegate(event.id, event.request);
        if (event.kind === "cancel-delegate") {
            const entry = this.delegates.get(event.id);
            return entry ? this.cancelDelegate(entry) : false;
        }
        // Distinct generation for the output, not the input or delegate ledger.
        if (event.output !== this.outputEpoch) return false;
        if (event.kind === "track" && this.media === "track") {
            if (!isId(event.token)) { this.close(); return false; }
            if (this.seenTracks.has(event.token)) return false;
            if (this.track !== null || this.seenTracks.size >= MAX_TRACK_TOKENS) { this.close(); return false; }
            this.seenTracks.add(event.token);
            this.track = event.token;
            try {
                this.synchronous(() => this.sink.attachOpaqueTrack!(event.token));
                return this.active() && event.output === this.outputEpoch;
            } catch { this.close(); return false; }
        }
        if (event.kind !== "pcm" || this.media !== "pcm" || !isIndex(event.seq)) {
            this.close(); return false;
        }
        if (event.seq < this.nextSeq) return false;
        if (event.seq !== this.nextSeq || !reserve(this.outputPending, event.bytes)) {
            this.close(); return false;
        }
        ++this.nextSeq;
        const epoch = this.outputEpoch, length = event.bytes.length;
        let reservation: ReservedPcm | null | undefined;
        let own: Uint8Array;
        try {
            reservation = this.sink.reservePcm?.(length / 2);
            if (reservation === null) {
                this.pcmFailure = "pcm-capacity";
                release(this.outputPending, length);
                this.close();
                return false;
            }
            own = event.bytes.slice();
        } catch {
            reservation?.release();
            release(this.outputPending, length);
            this.close();
            return false;
        }
        // The existing PCM player awaits AudioContext.resume/capacity. Preserve
        // arrival order within the output generation while input remains independent.
        const work = this.outputWork.then(async () => {
            if (!this.active() || epoch !== this.outputEpoch) return false;
            try {
                if (reservation) await reservation.queue(own);
                else await this.sink.queue!(own, PCM_FORMAT);
                return this.active() && epoch === this.outputEpoch;
            } catch {
                // A settled stale error must not stop a replacement generation.
                if (epoch === this.outputEpoch) this.close();
                return false;
            }
        }).finally(() => reservation?.release()); // underlying work, not the cancelled/deadline wait
        this.outputWork = work.then(() => undefined, () => undefined);
        try {
            return await bounded(() => work, this.cancel.signal, MEDIA_TIMEOUT_MS);
        } catch (error) {
            if (error instanceof VoiceDeadline) {
                // Even old-generation timed-out work may still retain resources.
                // Do not repeatedly admit more generations or sessions on this lease.
                this.lease.quarantine();
                this.close();
            }
            return false;
        } finally { release(this.outputPending, own.length); }
    }

    private cancelDelegate(entry: DelegateEntry): boolean {
        if (entry.state !== "pending") return false;
        // Cancellation cannot establish that an executing external effect didn't happen.
        entry.state = entry.executing ? "unknown" : "cancelled";
        entry.abort.abort();
        return true;
    }
    private async delegate(id: string, notice: HostTaskNotice): Promise<boolean> {
        const text = readHostTaskText(notice);
        if (!isId(id) || text === null ||
            !this.host || !this.transport.result) { this.close(); return false; }
        const previous = this.delegates.get(id);
        if (previous) {
            if (previous.text !== text) this.close();
            return false;
        }
        // Retain terminal identities for the session rather than allowing eviction/replay.
        if (this.delegates.size >= MAX_DELEGATES) { this.close(); return false; }
        const entry: DelegateEntry = { text, abort: new AbortController(), state: "pending", executing: false };
        this.delegates.set(id, entry);
        const current = () => this.active() && entry.state === "pending";
        try {
            let result: HostReceipt = "unavailable";
            if (text !== undefined) {
                const task = Object.freeze({ scope: this.scope, stamp: this.stamp, id, text });
                const allowed = await bounded(() => this.host!.approve(task, entry.abort.signal),
                    entry.abort.signal, DELEGATE_TIMEOUT_MS);
                if (!current()) return false;
                result = "denied";
                if (allowed === true) {
                    entry.executing = true;
                    await bounded(() => this.host!.execute(task, entry.abort.signal),
                        entry.abort.signal, DELEGATE_TIMEOUT_MS);
                    result = "completed";
                }
            }
            if (!current()) return false;
            // Commit one local result attempt before delivery. Unknown receipts
            // are not retried; this is not end-to-end exactly-once execution.
            entry.state = "terminal";
            this.synchronous(() => this.transport.result!(this.stamp, id, result));
            return true;
        } catch {
            if (this.active() && entry.state !== "cancelled" && entry.state !== "unknown") {
                entry.state = "unknown";
                this.close();
            }
            return false;
        }
    }
}
