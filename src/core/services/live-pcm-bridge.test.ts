import { describe, expect, it } from "vitest";
import {
    VoiceOutputLease, VoiceSessions,
    type VoiceEvent, type VoiceOutputSink, type VoiceSessionTransport, type VoiceStamp,
} from "./voice-session";
import fixture from "./fixtures/live-pcm-bridge.json";

// Offline crossing of the actual Rust splitter contract into the existing
// fake VoiceSession. Rust tests compare this fixture to actual verified ingress
// + splitter outputs. This test does not introduce an IPC transport or treat
// Promise<void> from queue as consumption credit.
type Frame = typeof fixture.frames[number];

async function open() {
    const sessions = new VoiceSessions(new VoiceOutputLease());
    let handler!: (event: VoiceEvent) => Promise<boolean>;
    let stamp!: VoiceStamp;
    const handed: Uint8Array[] = [];
    const transport: VoiceSessionTransport = {
        simulation: true, media: "pcm",
        async open(s, emit) { stamp = s; handler = emit; },
        async input() {},
        stopOutput() {},
        close() {},
    };
    const sink: VoiceOutputSink = {
        async queue(bytes, format) {
            expect(format).toEqual({codec: "pcm_s16_le", sample_rate: 24_000, channels: 1});
            handed.push(bytes);
        },
        stop() { handed.length = 0; },
    };
    const session = await sessions.open({
        session: "fixture", window: "offline", character: "fixture",
        conversation: "fixture", selection: 1,
    }, transport, sink, () => true);
    if (!session) throw new Error("Fake session unavailable");
    const send = (frame: Frame) => {
        // Fixture adaptation only. A real host must first authenticate the native
        // callback source and bind the explicit sink format to its local playout lease.
        expect(frame.format).toEqual({codec: "s16le", sample_rate_hz: 24_000, channels: 1});
        const bytes = Uint8Array.from(atob(frame.base64), c => c.charCodeAt(0));
        expect(bytes.length).toBeGreaterThan(0);
        expect(bytes.length).toBeLessThanOrEqual(16_384);
        expect(bytes.length % 2).toBe(0);
        return handler({...stamp, kind: "pcm", output: frame.output, seq: frame.seq, bytes});
    };
    return {session, handed, send};
}

describe("offline verified wire → PCM slice → fake session boundary", () => {
    it("accepts both slices of a legal oversized wire packet without relabeling, gaps or duplicated samples", async () => {
        const {session, handed, send} = await open();
        try {
            const [a,b] = fixture.frames;
            expect([a.sample_offset,b.sample_offset]).toEqual([0,5520]);
            expect(await send(a)).toBe(true);
            expect(await send(b)).toBe(true);
            expect(handed.map(x => x.length)).toEqual([11_040,8_160]);
            const joined = Uint8Array.from(handed.flatMap(x => [...x]));
            expect(joined).toEqual(Uint8Array.from({length:19_200},(_,i)=>i%251));
            expect(session.isReady).toBe(true);
        } finally { session.close(); }
    });
    it("rejects old generation slices and does not carry them into replacement output", async () => {
        const {session, handed, send} = await open();
        try {
            const [a,b,c] = fixture.frames;
            expect(await send(a)).toBe(true);
            expect(session.stopOutput()).toBe(true);
            expect(await send(b)).toBe(false);
            expect(handed).toHaveLength(0);
            expect(c.sample_offset).toBe(0);
            expect(await send(c)).toBe(true);
            expect(await send(b)).toBe(false);
            expect(handed).toEqual([new Uint8Array([0,128,255,127])]);
        } finally { session.close(); }
    });
});
