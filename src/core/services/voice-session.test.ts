import { afterEach, describe, expect, it, vi } from "vitest";
import {
    VoiceOutputLease, VoiceSessions, type VoiceScope, type VoiceStamp,
    type VoiceSessionTransport, type VoiceEvent, type VoiceOutputSink, type FakeDelegateHost,
} from "./voice-session";

type EventBody = VoiceEvent extends infer E ? E extends VoiceStamp ? Omit<E, keyof VoiceStamp> : never : never;
const frame = new Uint8Array([0, 128, 255, 127]);
const scope: VoiceScope = { session: "s", window: "main", character: "role", conversation: "conv", selection: 1 };
function hold() {
    let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; });
    return { promise, release };
}
class FakeTransport implements VoiceSessionTransport {
    readonly simulation = true;
    delegation?: "host-task" = "host-task";
    stamp!: VoiceStamp;
    handler!: (event: VoiceEvent) => Promise<boolean>;
    inputs: Uint8Array[] = [];
    stops: number[] = [];
    results: [string, string][] = [];
    inputGate?: ReturnType<typeof hold>;
    failedResult = false;
    opens = 0;
    closes = 0;
    constructor(readonly media: "pcm" | "track" = "pcm") {}
    async open(stamp: VoiceStamp, emit: (event: VoiceEvent) => Promise<boolean>) {
        this.opens++;
        this.stamp = stamp;
        this.handler = emit;
    }
    async input(_stamp: VoiceStamp, bytes: Uint8Array, _signal: AbortSignal) {
        this.inputs.push(bytes);
        if (this.inputGate) await this.inputGate.promise;
    }
    stopOutput(_stamp: VoiceStamp, generation: number) { this.stops.push(generation); }
    close() { this.closes++; }
    result(_stamp: VoiceStamp, id: string, result: string) {
        this.results.push([id, result]);
        if (this.failedResult) throw new Error("unknown receipt");
    }
    emit(body: EventBody) { return this.handler({ ...this.stamp, ...body } as VoiceEvent); }
}
class FakeSink implements VoiceOutputSink {
    bytes: Uint8Array[] = [];
    tracks: string[] = [];
    gate?: ReturnType<typeof hold>;
    generation = 0;
    async queue(bytes: Uint8Array) {
        const g = this.generation;
        if (this.gate) await this.gate.promise;
        if (g === this.generation) this.bytes.push(bytes);
    }
    attachOpaqueTrack(token: string) { this.tracks.push(token); }
    stop() { ++this.generation; this.bytes = []; this.tracks = []; }
}
async function boot(media: "pcm" | "track" = "pcm", host?: FakeDelegateHost) {
    const lease = new VoiceOutputLease(), sessions = new VoiceSessions(lease);
    const transport = new FakeTransport(media), sink = new FakeSink();
    let selected = 1;
    const matches = (s: VoiceScope) => s.selection === selected;
    const session = await sessions.open(scope, transport, sink, matches, host);
    if (!session) throw new Error("fixture open failed");
    return { lease, sessions, transport, sink, session, matches, select: (n: number) => { selected = n; } };
}
const pcm = (output = 0, seq = 0, bytes = frame): EventBody => ({ kind: "pcm", output, seq, bytes });
const delegate = (id = "d", payload = "fixture"): EventBody => ({ kind: "delegate", id, request: { kind: "host-task", text: payload } });

afterEach(() => vi.useRealTimers());
describe("offline voice session contract", () => {
    it("does not serialize output behind input or require final", async () => {
        const { session, transport, sink } = await boot();
        transport.inputGate = hold();
        session.startInput();
        let ack = false;
        const pending = session.sendInput(frame).then(value => { ack = value; });
        expect(ack).toBe(false);
        expect(transport.inputs).toHaveLength(1);
        expect(await transport.emit(pcm())).toBe(true);
        expect(sink.bytes).toEqual([frame]);
        expect(ack).toBe(false);
        transport.inputGate.release();
        await pending;
        expect(ack).toBe(true);
        expect(session.transcript).toBeNull();
        session.close();
    });
    it("controls input independently of output and rejects old generations", async () => {
        const { session, transport, sink } = await boot();
        session.startInput();
        session.muteInput(true);
        expect(await session.sendInput(frame)).toBe(false);
        expect(await transport.emit(pcm())).toBe(true);
        session.muteInput(false);
        expect(await session.sendInput(frame)).toBe(true);
        expect(session.stopOutput()).toBe(true);
        expect(await transport.emit(pcm(0, 1))).toBe(false);
        expect(await session.sendInput(frame)).toBe(true);
        expect(await transport.emit(pcm(1))).toBe(true);
        expect(sink.bytes).toEqual([frame]);
        session.stopInput();
        expect(await session.sendInput(frame)).toBe(false);
        expect(await transport.emit(pcm(1, 1))).toBe(true);
        session.close();
    });
    it("does not revive acknowledgment from a muted capture epoch", async () => {
        const { session, transport } = await boot();
        session.startInput();
        transport.inputGate = hold();
        const pending = session.sendInput(frame);
        session.muteInput(true);
        session.muteInput(false);
        transport.inputGate.release();
        expect(await pending).toBe(false);
        session.close();
    });
    it("rejects busy and non-simulation before opening either direction", async () => {
        const lease = new VoiceOutputLease(), sessions = new VoiceSessions(lease);
        const t = new FakeTransport(), sink = new FakeSink();
        const old = lease.acquire("classic")!;
        expect(await sessions.open(scope,t,sink,()=>true)).toBeNull();
        expect(t.opens).toBe(0);
        lease.release(old);
        Object.defineProperty(t,"simulation",{value:false});
        expect(await sessions.open(scope,t,sink,()=>true)).toBeNull();
        expect(t.opens).toBe(0);
        expect(lease.isHeld).toBe(false);
    });
    it("invalid/throwing selection cannot open transport", async () => {
        const lease = new VoiceOutputLease(), s = new VoiceSessions(lease);
        const t = new FakeTransport(), sink = new FakeSink();
        expect(await s.open({...scope,selection:-1},t,sink,()=>true)).toBeNull();
        expect(await s.open(scope,t,sink,()=>{throw Error("stale");})).toBeNull();
        expect(await s.open(scope,t,sink,()=>false)).toBeNull();
        expect(t.opens).toBe(0);
    });
    it("reserves epochs across separate supervisors sharing the lease and rejects A→B→A", async () => {
        const { session, lease, transport, sink, select, matches } = await boot();
        select(2);
        expect(await transport.emit(pcm())).toBe(false);
        expect(lease.isHeld).toBe(false);
        select(3);
        const nextT = new FakeTransport();
        const next = await new VoiceSessions(lease).open({...scope,selection:3},nextT,sink,matches);
        expect(next).not.toBeNull();
        expect(nextT.stamp.epoch).toBeGreaterThan(transport.stamp.epoch);
        expect(await nextT.handler({...transport.stamp,...pcm()} as VoiceEvent)).toBe(false);
        session.close();
        expect(lease.isHeld).toBe(true);
        expect(await nextT.emit(pcm())).toBe(true);
        next!.close();
    });
    it("stop rejects late queue completion and cannot stop newer playback", async () => {
        const { session, transport, sink } = await boot();
        sink.gate = hold();
        const pending = transport.emit(pcm());
        session.stopOutput();
        sink.gate.release();
        expect(await pending).toBe(false);
        expect(sink.bytes).toEqual([]);
        expect(await transport.emit(pcm(1))).toBe(true);
        session.close();
    });
    it("opaque track uses one attach, no implicit track change; post-stop old events ignored", async () => {
        const { session, transport, sink } = await boot("track");
        const attach = (output: number, token: string): EventBody => ({kind:"track",output,token});
        session.startInput();
        expect(await transport.emit(attach(0,"one"))).toBe(true);
        expect(await transport.emit(attach(0,"one"))).toBe(false);
        expect(sink.tracks).toEqual(["one"]);
        session.stopOutput();
        expect(sink.tracks).toEqual([]);
        expect(await transport.emit(attach(0,"one"))).toBe(false);
        expect(await session.sendInput(frame)).toBe(true);
        expect(await transport.emit(attach(1,"two"))).toBe(true);
        expect(await transport.emit(attach(1,"unexpected"))).toBe(false);
        expect(session.isClosed).toBe(true);
        expect(sink.tracks).toEqual([]);
    });
    it("disconnect revokes both and no transcript is persisted or inferred", async () => {
        const { session, transport, sink, lease } = await boot();
        session.startInput();
        await transport.emit({kind:"transcript",revision:2,text:"new",state:"revision"});
        await transport.emit({kind:"transcript",revision:1,text:"old",state:"partial"});
        expect(session.transcript?.text).toBe("new");
        await transport.emit({kind:"closed"});
        expect(await session.sendInput(frame)).toBe(false);
        expect(await transport.emit(pcm())).toBe(false);
        expect(session.transcript).toBeNull();
        expect(sink.bytes).toEqual([]);
        expect(lease.isHeld).toBe(false);
    });
    it.each([pcm(0,3),pcm(0,0,new Uint8Array(3)),pcm(0,0,new Uint8Array(16386))])("rejects malformed or gapped PCM", async body => {
        const { session, transport } = await boot();
        expect(await transport.emit(body)).toBe(false);
        expect(session.isClosed).toBe(true);
    });
    it("rejects duplicate frames and bounds byte backlog across output generations",async()=>{
        const { session, transport, sink } = await boot();
        expect(await transport.emit(pcm())).toBe(true);
        expect(await transport.emit(pcm())).toBe(false);
        expect(sink.bytes).toHaveLength(1);
        sink.gate = hold();
        const calls: Promise<boolean>[] = [];
        for(let i=1;i<=61;i++) calls.push(transport.emit(pcm(0,i,new Uint8Array(16384))));
        session.stopOutput();
        expect(await transport.emit(pcm(1,0,new Uint8Array(16384)))).toBe(false);
        expect(session.isClosed).toBe(true);
        sink.gate.release();
        await Promise.all(calls);
        expect(sink.bytes).toEqual([]);
    });
    it("bounds pending tiny frames and input sends independent of bytes", async () => {
        for (const direction of ["input","output"]) {
            const {session,transport,sink}=await boot();
            transport.inputGate = hold(); sink.gate = hold();
            session.startInput();
            const calls: Promise<boolean>[]=[];
            for(let i=0;i<64;i++) calls.push(direction==="input"?session.sendInput(frame):transport.emit(pcm(0,i)));
            expect(await (direction==="input"?session.sendInput(frame):transport.emit(pcm(0,64)))).toBe(false);
            expect(session.isClosed).toBe(true);
            transport.inputGate.release(); sink.gate.release();
            await Promise.all(calls);
        }
    });
    it("rolls back early close before opening promise returns",async()=>{
        const lease=new VoiceOutputLease(), sessions=new VoiceSessions(lease), t=new FakeTransport(), sink=new FakeSink();
        const opening=hold(), opened=hold();
        let resource = false;
        t.open=async(stamp,emit)=>{t.stamp=stamp; t.handler=emit; opened.release(); await opening.promise; resource = true;};
        t.close=()=>{t.closes++; resource=false;};
        const pending=sessions.open(scope,t,sink,()=>true);
        await opened.promise;
        await t.emit({kind:"closed"});
        expect(await pending).toBeNull();
        expect(lease.isHeld).toBe(false);
        expect(t.closes).toBe(1);
        opening.release();
        await Promise.resolve(); await Promise.resolve();
        expect(t.closes).toBe(2);
        expect(resource).toBe(false);
    });
    it("times out hung open and late success cannot reclaim ownership",async()=>{
        vi.useFakeTimers();
        const lease=new VoiceOutputLease(),sessions=new VoiceSessions(lease),t=new FakeTransport(), sink=new FakeSink();
        const opening=hold();
        t.open=async()=>opening.promise;
        const pending=sessions.open(scope,t,sink,()=>true);
        await vi.advanceTimersByTimeAsync(15_001);
        expect(await pending).toBeNull();
        expect(lease.isHeld).toBe(false);
        expect(t.closes).toBe(1);
        opening.release();
        await Promise.resolve(); await Promise.resolve();
        expect(t.closes).toBe(2);
    });
    it("if local stop or transport close cannot be established, quarantines lease", async()=>{
        for(const side of ["sink","transport"]){
            const {session,transport,sink,lease,sessions}=await boot();
            if(side==="sink") sink.stop=()=>{throw Error("bad sink");};
            else transport.close=()=>{throw Error("bad close");};
            expect(()=>session.close()).not.toThrow();
            expect(lease.isHeld).toBe(false);
            expect(lease.isDegraded).toBe(true);
            expect(await sessions.open(scope,new FakeTransport(),new FakeSink(),()=>true)).toBeNull();
        }
    });
    it("passes the same frozen, host-scoped request to approval and execution", async () => {
        const approve = vi.fn<FakeDelegateHost["approve"]>(async () => true);
        const execute = vi.fn<FakeDelegateHost["execute"]>(async () => undefined);
        const { session, transport } = await boot("pcm", { approve, execute });
        const request = { kind: "host-task" as const, text: "Explain the current setting" };
        const pending = transport.emit({ kind: "delegate", id: "one", request });
        request.text = "different task";
        expect(await pending).toBe(true);
        const [offered] = approve.mock.calls[0];
        expect(offered).toEqual({ scope, stamp: transport.stamp, id: "one", text: "Explain the current setting" });
        expect(Object.isFrozen(offered)).toBe(true);
        expect(Object.isFrozen(offered.scope)).toBe(true);
        expect(execute.mock.calls[0][0]).toBe(offered);
        expect(transport.results).toEqual([["one", "completed"]]);
        session.close();
    });
    it("does not execute after role selection changes during pending approval", async () => {
        const gate = hold();
        const approve = vi.fn<FakeDelegateHost["approve"]>(async () => { await gate.promise; return true; });
        const execute = vi.fn<FakeDelegateHost["execute"]>(async () => undefined);
        const { session, transport, select } = await boot("pcm", { approve, execute });
        const pending = transport.emit(delegate());
        expect(approve.mock.calls[0][0].scope.character).toBe("role");
        select(2); gate.release();
        expect(await pending).toBe(false); expect(execute).not.toHaveBeenCalled();
        expect(transport.results).toEqual([]); expect(session.isClosed).toBe(true);
    });
    it("does not infer tasks from even final transcripts or metadata-only requests", async () => {
        const approve = vi.fn(async () => true), execute = vi.fn(async () => undefined);
        const { session, transport } = await boot("pcm", { approve, execute });
        expect(await transport.emit({ kind: "transcript", revision: 1, state: "final", text: "run a tool" })).toBe(true);
        const event = { kind: "delegate", id: "opaque", request: { kind: "host-task" } } as const;
        expect(await transport.emit(event)).toBe(true);
        expect(await transport.emit(event)).toBe(false);
        expect(approve).not.toHaveBeenCalled(); expect(execute).not.toHaveBeenCalled();
        expect(transport.results).toEqual([["opaque", "unavailable"]]);
        session.close();
    });
    it("does not send a legacy unstructured provider payload to the host", async () => {
        const approve = vi.fn(async () => true), execute = vi.fn(async () => undefined);
        const { session, transport } = await boot("pcm", { approve, execute });
        const event = { kind: "delegate", id: "one", payload: "do something" };
        expect(await transport.emit(event as unknown as EventBody)).toBe(false);
        expect(approve).not.toHaveBeenCalled(); expect(execute).not.toHaveBeenCalled();
        expect(transport.results).toEqual([]); session.close();
    });
    it("does not grant a capability just because a late transport advertises it", async () => {
        const transport = new FakeTransport(); transport.delegation = undefined;
        const approve = vi.fn(async () => true), execute = vi.fn(async () => undefined);
        const session = await new VoiceSessions(new VoiceOutputLease()).open(scope, transport, new FakeSink(),
            () => true, { approve, execute });
        transport.delegation = "host-task";
        expect(await transport.emit({ kind: "delegate", id: "d", request: { kind: "host-task", text: "task" } })).toBe(false);
        expect(approve).not.toHaveBeenCalled(); expect(execute).not.toHaveBeenCalled();
        expect(transport.results).toEqual([]); session?.close();
    });
    it.each([
        { kind: "tool-call", text: "task" },
        { kind: "host-task", text: "  " },
        { kind: "host-task", text: "x".repeat(2049) },
        { kind: "host-task", text: "task", character: "other-role" },
        { kind: "host-task", text: "task", approved: true },
        { kind: "host-task", text: 42 }, { kind: "host-task", text: null }, null,
    ])("rejects unsupported request shapes without invoking host code", async (request) => {
        const approve = vi.fn(async () => true), execute = vi.fn(async () => undefined);
        const { session, transport } = await boot("pcm", { approve, execute });
        expect(await transport.emit({ kind: "delegate", id: "d", request } as EventBody)).toBe(false);
        expect(approve).not.toHaveBeenCalled(); expect(execute).not.toHaveBeenCalled();
        expect(transport.results).toEqual([]); session.close();
    });
    it("deduplicates pending and terminal fake delegations and refuses conflict",async()=>{
        const approval=hold(), execution=hold(), started=hold();
        let calls=0;
        const host={approve:async()=>{await approval.promise;return true;},execute:async()=>{calls++; started.release(); await execution.promise;}};
        const {session,transport}=await boot("pcm",host);
        const pending=transport.emit(delegate());
        expect(await transport.emit(delegate())).toBe(false);
        approval.release();await started.promise;
        expect(await transport.emit(delegate())).toBe(false);
        execution.release();expect(await pending).toBe(true);
        expect(await transport.emit(delegate())).toBe(false);
        expect(transport.results).toEqual([["d","completed"]]);
        expect(await transport.emit(delegate("d","conflict"))).toBe(false);
        expect(session.isClosed).toBe(true);
        expect(calls).toBe(1);
    });
    it("denies explicitly, cancels pending approval, ignores late executing result",async()=>{
        const deny=await boot("pcm",{approve:async()=>false,execute:async()=>{throw Error("should not execute");}});
        expect(await deny.transport.emit(delegate())).toBe(true);
        expect(deny.transport.results).toEqual([["d","denied"]]); deny.session.close();
        const approval=hold();let calls=0;
        const pendingHost=await boot("pcm",{approve:async()=>{await approval.promise;return true;},execute:async()=>{calls++;}});
        const pending=pendingHost.transport.emit(delegate());
        await pendingHost.transport.emit({kind:"cancel-delegate",id:"d"});
        approval.release();expect(await pending).toBe(false);expect(calls).toBe(0);pendingHost.session.close();
        const execution=hold(),started=hold();let aborted=false;
        const running=await boot("pcm",{approve:async()=>true,execute:async(_p,signal)=>{signal.addEventListener("abort",()=>{aborted=true;});started.release();await execution.promise;}});
        const result=running.transport.emit(delegate());await started.promise;
        running.session.close();expect(aborted).toBe(true);
        expect(await result).toBe(false);execution.release();
        expect(running.transport.results).toEqual([]);
    });
    it("does not retry unknown receipt, bounds ledger without eviction",async()=>{
        let calls=0;const host={approve:async()=>true,execute:async()=>{calls++;}};
        const a=await boot("pcm",host);
        a.transport.failedResult=true;
        expect(await a.transport.emit(delegate())).toBe(false);
        expect(await a.transport.emit(delegate())).toBe(false);
        expect(calls).toBe(1);
        expect(a.transport.results).toHaveLength(1);
        const b=await boot("track",host);
        for(let i=0;i<16;i++)expect(await b.transport.emit(delegate(String(i)))).toBe(true);
        expect(await b.transport.emit(delegate("16"))).toBe(false);
        expect(b.session.isClosed).toBe(true);
        expect(calls).toBe(17);
    });
    it("serializes output frames behind pending sink but not independent input", async () => {
        const {session,transport,sink}=await boot();
        const started=hold(), first=hold();
        sink.queue=async bytes=>{if(bytes[0]===0){started.release();await first.promise;}sink.bytes.push(bytes);};
        const a=transport.emit(pcm());
        await started.promise;
        const next=new Uint8Array([42,0]);
        const b=transport.emit(pcm(0,1,next));
        session.startInput();
        expect(await session.sendInput(frame)).toBe(true);
        const early=sink.bytes.slice();
        first.release();
        expect(await a).toBe(true);expect(await b).toBe(true);
        expect(early).toEqual([]);
        expect(sink.bytes).toEqual([frame,next]);
        session.close();
    });
    it("a stale generation queue timeout cannot permit repeated unresolved old work",async()=>{
        vi.useFakeTimers();
        const {session,transport,sink,lease}=await boot();
        const started=hold(), stuck=hold();
        sink.queue=async()=>{started.release();await stuck.promise;};
        const pending=transport.emit(pcm());await started.promise;
        session.stopOutput();
        await vi.advanceTimersByTimeAsync(15_001);
        expect(await pending).toBe(false);
        stuck.release();
        expect(session.isClosed).toBe(true);
        expect(lease.isDegraded).toBe(true);
    });
    it("rejects an accidentally async cleanup instead of silently treating it as synchronous",async()=>{
        const {session,transport,sink,lease}=await boot();
        sink.stop=async()=>{};
        transport.close=async()=>{transport.closes++;};
        session.close();
        expect(transport.closes).toBe(1);
        expect(lease.isDegraded).toBe(true);
        expect(lease.isHeld).toBe(false);
    });

    it("never implicitly reattaches a previously stopped opaque token A→B→A",async()=>{
        const {session,transport,sink}=await boot("track");
        const track=(output:number,token:string):EventBody=>({kind:"track",output,token});
        expect(await transport.emit(track(0,"a"))).toBe(true);
        session.stopOutput();expect(await transport.emit(track(1,"b"))).toBe(true);
        session.stopOutput();expect(await transport.emit(track(2,"a"))).toBe(false);
        expect(sink.tracks).toEqual([]);
        session.close();
    });
    it("host hangup during opening releases local lease promptly without touching replacement",async()=>{
        const lease=new VoiceOutputLease(),sessions=new VoiceSessions(lease),old=new FakeTransport(),sink=new FakeSink();
        const held=hold(),started=hold();
        let resource=false;
        old.open=async()=>{started.release();await held.promise;resource=true;};
        old.close=()=>{old.closes++;resource=false;};
        const pending=sessions.open(scope,old,sink,()=>true);
        await started.promise;
        sessions.closeCurrent();
        expect(await pending).toBeNull();
        expect(lease.isHeld).toBe(false);
        const next=new FakeTransport();
        const active=await sessions.open({...scope,selection:2},next,sink,()=>true);
        expect(active).not.toBeNull();
        held.release();await Promise.resolve();await Promise.resolve();
        expect(resource).toBe(false);expect(old.closes).toBe(2);
        expect(lease.isHeld).toBe(true);
        expect(await next.emit(pcm())).toBe(true);
        sessions.closeCurrent();
        expect(lease.isHeld).toBe(false);
    });

    it("settled old input error does not close resumed capture",async()=>{
        const {session,transport}=await boot();
        session.startInput();
        let reject!: (error: Error)=>void;
        transport.input=async()=>new Promise<void>((_,fail)=>{reject=fail;});
        const pending=session.sendInput(frame);
        session.muteInput(true);session.muteInput(false);
        reject(Error("old capture"));
        expect(await pending).toBe(false);
        expect(session.isClosed).toBe(false);
        transport.input=async()=>{};
        expect(await session.sendInput(frame)).toBe(true);
        session.close();
    });
    it("bounds distinct opaque track tokens without evicting protection",async()=>{
        const {session,transport,sink}=await boot("track");
        for(let i=0;i<64;i++){
            expect(await transport.emit({kind:"track",output:i,token:String(i)})).toBe(true);
            session.stopOutput();
        }
        expect(await transport.emit({kind:"track",output:64,token:"next"})).toBe(false);
        expect(session.isClosed).toBe(true);expect(sink.tracks).toEqual([]);
    });

    it("mute/stop signals cooperative input cancellation without allowing new muted frames",async()=>{
        const {session,transport}=await boot();session.startInput();
        let oldSignal!:AbortSignal,reject!: (error:Error)=>void;
        transport.input=async(_stamp,_bytes,signal)=>{
            oldSignal=signal;return new Promise<void>((_,fail)=>{reject=fail;});
        };
        const pending=session.sendInput(frame);
        session.muteInput(true);expect(oldSignal.aborted).toBe(true);
        expect(await session.sendInput(frame)).toBe(false);
        session.muteInput(false);
        transport.input=async(_stamp,_bytes,signal)=>{expect(signal.aborted).toBe(false);};
        expect(await session.sendInput(frame)).toBe(true);
        reject(Error("old cooperative send aborted"));
        expect(await pending).toBe(false);expect(session.isClosed).toBe(false);
        let signal!:AbortSignal;
        transport.input=async(_stamp,_bytes,s)=>{signal=s;};
        await session.sendInput(frame);session.stopInput();expect(signal.aborted).toBe(true);
        session.close();
    });
    it("uncooperative old sends retain the pending budget across repeated mute cycles",async()=>{
        const {session,transport}=await boot();session.startInput();
        transport.inputGate=hold();
        const calls:Promise<boolean>[]=[];
        for(let i=0;i<64;i++){
            calls.push(session.sendInput(frame));session.muteInput(true);session.muteInput(false);
        }
        expect(await session.sendInput(frame)).toBe(false);
        expect(session.isClosed).toBe(true);
        transport.inputGate.release();await Promise.all(calls);
    });
    it("does not reconnect the same stamp or allow media discriminant mutation",async()=>{
        const {session,transport,sink}=await boot();
        expect(await session.connect()).toBe(false);expect(transport.opens).toBe(1);
        Object.defineProperty(transport,"media",{value:"track"});
        expect(await transport.emit(pcm())).toBe(true);expect(sink.bytes).toEqual([frame]);
        session.close();
    });

    it("late rejected open cleans its partially-created resources without touching replacement",async()=>{
        const lease=new VoiceOutputLease(),sessions=new VoiceSessions(lease),old=new FakeTransport(),sink=new FakeSink();
        const held=hold(),started=hold();let resource=false;
        old.open=async()=>{started.release();await held.promise;resource=true;throw Error("late partial failure");};
        old.close=()=>{old.closes++;resource=false;};
        const pending=sessions.open(scope,old,sink,()=>true);await started.promise;
        sessions.closeCurrent();expect(await pending).toBeNull();
        const next=new FakeTransport();
        expect(await sessions.open({...scope,selection:2},next,sink,()=>true)).not.toBeNull();
        held.release();await Promise.resolve();await Promise.resolve();await Promise.resolve();
        expect(resource).toBe(false);expect(old.closes).toBe(2);
        expect(await next.emit(pcm())).toBe(true);
        sessions.closeCurrent();
    });

});
