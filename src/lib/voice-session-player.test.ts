// pattern: Imperative Shell
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "../core/services/fixtures/live-pcm-bridge.json";
import { AudioStreamManager } from "./audio-player";
import { VoiceOutputLease, VoiceSessions } from "../core/services/voice-session";

type Transport = Parameters<VoiceSessions["open"]>[1];
type Emit = Parameters<Transport["open"]>[1];

const scope = {
  session: "fixture-session",
  window: "main",
  character: "character-a",
  conversation: "conversation-a",
  selection: 1,
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(complete => { resolve = complete; });
  return { promise, resolve };
}

function fakeTransport(media: "pcm" | "track") {
  let stamp!: Parameters<Transport["open"]>[0];
  let emit!: Emit;
  const transport = {
    simulation: true as const,
    media,
    open: vi.fn<Transport["open"]>(async (next, callback) => {
      stamp = next;
      emit = callback;
    }),
    input: vi.fn<Transport["input"]>(async () => {}),
    stopOutput: vi.fn<Transport["stopOutput"]>(),
    close: vi.fn<Transport["close"]>(),
  } satisfies Transport;
  return {
    transport,
    pcm: (output: number, seq: number, bytes = new Uint8Array([0, 64, 0, 192])) =>
      emit({ ...stamp, kind: "pcm", output, seq, bytes }),
    track: (output: number, token: string) =>
      emit({ ...stamp, kind: "track", output, token }),
  };
}

function setupAudio() {
  const analyser = {
    fftSize: 0,
    frequencyBinCount: 128,
    connect: vi.fn(),
    getByteTimeDomainData: vi.fn(),
    getByteFrequencyData: vi.fn(),
  };
  const sources: Array<{
    buffer: AudioBuffer | null;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    onended: (() => void) | null;
  }> = [];
  const contextCreated = vi.fn();
  const clock = { seconds: 0 };
  class FakeAudioContext {
    state = "running";
    get currentTime() { return clock.seconds; }
    sampleRate = 48000;
    destination = {};
    constructor() { contextCreated(); }
    createAnalyser() { return analyser; }
    createMediaElementSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
    createBufferSource() {
      const source: typeof sources[number] = {
        buffer: null, connect: vi.fn(), disconnect: vi.fn(),
        start: vi.fn(), stop: vi.fn(), onended: null,
      };
      sources.push(source);
      return source;
    }
    createBuffer(channels: number, length: number, sampleRate: number) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return {
        numberOfChannels: channels, length, sampleRate, duration: length / sampleRate,
        getChannelData: (channel: number) => data[channel],
      };
    }
  }
  class FakeAudio {
    pause = vi.fn();
    removeAttribute = vi.fn();
    load = vi.fn();
  }
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  return { analyser, sources, contextCreated, clock };
}

describe("fake voice session with the existing audio player", () => {
  let audio: ReturnType<typeof setupAudio>;
  let player: AudioStreamManager;
  let lease: VoiceOutputLease;

  beforeEach(() => {
    audio = setupAudio();
    player = new AudioStreamManager();
    lease = new VoiceOutputLease();
  });

  afterEach(() => {
    player.stop();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function sink() {
    return {
      queue: vi.fn(player.queueAudio.bind(player)),
      stop: vi.fn(player.stop.bind(player)),
    };
  }

  function holdResume() {
    const entered = deferred();
    const blocked = deferred();
    const resume = vi.spyOn(player, "resume").mockImplementationOnce(() => {
      entered.resolve();
      return blocked.promise;
    });
    return { entered: entered.promise, release: blocked.resolve, resume };
  }

  const pcm50ms = () => new Uint8Array(2_400); // 1,200 mono S16 samples @24kHz
  async function openPcmFixture() {
    const wire = fakeTransport("pcm");
    const live = await new VoiceSessions(lease).open(scope, wire.transport, player.createLivePcmSink(), () => true);
    if (!live) throw new Error("offline fixture failed to open");
    return { live, wire };
  }
  function scheduledUntil() {
    return Math.max(0, ...audio.sources.map(source =>
      Number(source.start.mock.calls[0][0]) + source.buffer!.duration));
  }

  it("uses graph time rather than wall time for the shared 250ms window", async () => {
    vi.useFakeTimers();
    const { live, wire } = await openPcmFixture();
    try {
      for (let seq = 0; seq < 4; seq++)
        expect(await wire.pcm(live.outputGeneration, seq, pcm50ms())).toBe(true);
      expect(scheduledUntil()).toBeCloseTo(0.220, 6);
      await vi.advanceTimersByTimeAsync(600);
      expect(await wire.pcm(live.outputGeneration, 4, pcm50ms())).toBe(false);
      expect(live.outputFailure).toBe("pcm-capacity");
      expect(live.isClosed).toBe(true);
      expect(audio.sources).toHaveLength(4);
    } finally { live.close(); vi.useRealTimers(); }
  });

  it("reserves before copying and keeps unsettled work charged across owners", async () => {
    const { live, wire } = await openPcmFixture();
    const { entered, release } = holdResume();
    const chunks = Array.from({ length: 6 }, pcm50ms);
    const copies = chunks.map(chunk => vi.spyOn(chunk, "slice"));
    const calls = [wire.pcm(live.outputGeneration, 0, chunks[0])];
    try {
      await entered;
      for (let i = 1; i < 6; i++) calls.push(wire.pcm(live.outputGeneration, i, chunks[i]));
      expect(copies.map(copy => copy.mock.calls.length)).toEqual([1, 1, 1, 1, 0, 0]);
      expect(live.outputFailure).toBe("pcm-capacity");
      expect(await Promise.all(calls)).toEqual([false, false, false, false, false, false]);
      const next = await openPcmFixture();
      expect(player.livePcmFrameCredit).toBe(720); // 6000 - 480 - 4 * 1200
      expect(await next.wire.pcm(next.live.outputGeneration, 0, pcm50ms())).toBe(false);
      expect(next.live.outputFailure).toBe("pcm-capacity");
      expect(audio.sources).toHaveLength(0);
      release();
      await vi.waitFor(() => expect(player.livePcmFrameCredit).toBe(5520));
      expect(audio.sources).toHaveLength(0);
    } finally { live.close(); release(); await Promise.all(calls); }
  });

  it("plays the two Rust bridge slices in order and preserves every sample", async () => {
    const { live, wire } = await openPcmFixture();
    for (const frame of fixture.frames.slice(0, 2)) {
      if (frame.seq === 1) audio.clock.seconds = 0.18;
      const input = Uint8Array.from(atob(frame.base64), c => c.charCodeAt(0));
      expect(await wire.pcm(live.outputGeneration, frame.seq, input)).toBe(true);
      const source = audio.sources[frame.seq];
      const output = source.buffer!.getChannelData(0);
      expect(output.length * 2).toBe(input.length);
      const recovered = new Uint8Array(input.length);
      const view = new DataView(recovered.buffer);
      output.forEach((v, i) => view.setInt16(i * 2, v * 32768, true));
      expect(recovered).toEqual(input);
      expect(scheduledUntil() - audio.clock.seconds).toBeLessThanOrEqual(0.250 + 1 / 24000);
    }
    expect(audio.sources.map(a => a.buffer!.length)).toEqual([5520, 4080]);
    live.close();
  });

  it("rejects reused, mismatched and stale tickets without leaking or double-refunding credit", async () => {
    const sink = player.createLivePcmSink();
    expect(sink.activate()).toBe(true);
    for (const n of [0, -1, 1.5, NaN, Infinity, 5521]) expect(sink.reservePcm(n)).toBeNull();
    const released = sink.reservePcm(2)!;
    released.release(); released.release();
    await expect(released.queue(new Uint8Array(4))).rejects.toThrow("already used");
    const mismatch = sink.reservePcm(2)!;
    await expect(mismatch.queue(new Uint8Array(2))).rejects.toThrow("mismatched");
    const stale = sink.reservePcm(2)!;
    sink.stop();
    await expect(stale.queue(new Uint8Array(4))).rejects.toThrow("Stale");
    expect(player.livePcmFrameCredit).toBe(5520);
    const pending = Array.from({ length: 64 }, () => sink.reservePcm(1)!);
    expect(sink.reservePcm(1)).toBeNull();
    for (const ticket of pending) ticket.release();
    expect(player.livePcmFrameCredit).toBe(5520);
    sink.close();
  });

  it("prevents a new media owner from using a graph with unconfirmed cleanup", async () => {
    const { live, wire } = await openPcmFixture();
    expect(await wire.pcm(live.outputGeneration, 0, pcm50ms())).toBe(true);
    audio.sources[0].stop.mockImplementation(() => { throw new Error("device lost"); });
    live.close();
    expect(player.livePcmFrameCredit).toBe(0);
    const rival = fakeTransport("pcm");
    expect(await new VoiceSessions(lease).open(scope, rival.transport, player.createLivePcmSink(), () => true))
      .toBeNull();
  });

  it("retires graph owners permanently and does not stop replacement Live or classic output", async () => {
    const old = player.createLivePcmSink();
    expect(old.activate()).toBe(true);
    await old.reservePcm(2)!.queue(new Uint8Array(4));
    const rival = player.createLivePcmSink();
    expect(rival.activate()).toBe(false);
    rival.close();
    expect(player.isPlaying).toBe(true);
    old.close();

    const fresh = player.createLivePcmSink();
    expect(fresh.activate()).toBe(true);
    await fresh.reservePcm(2)!.queue(new Uint8Array(4));
    const replacement = audio.sources[audio.sources.length - 1]!;
    expect(old.reservePcm(1)).toBeNull();
    expect(old.activate()).toBe(false);
    expect(() => old.stop()).toThrow("Stale Live PCM sink");
    old.close();
    expect(replacement.stop).not.toHaveBeenCalled();
    expect(player.isPlaying).toBe(true);
    fresh.close();

    await player.queueAudio(pcm50ms(), { codec: "pcm_s16_le", sample_rate: 24000, channels: 1 });
    const classic = audio.sources[audio.sources.length - 1]!;
    expect(() => old.stop()).toThrow("Stale Live PCM sink");
    old.close();
    expect(classic.stop).not.toHaveBeenCalled();
    expect(player.isPlaying).toBe(true);
  });

  it("does not acknowledge a reserved PCM frame whose graph was revoked during resume", async () => {
    const { live, wire } = await openPcmFixture();
    const { entered, release } = holdResume();
    const pending = wire.pcm(live.outputGeneration, 0, pcm50ms());
    await entered;
    player.stop();
    release();
    expect(await pending).toBe(false);
    expect(audio.sources).toHaveLength(0);
    expect(live.isClosed).toBe(true);
    expect(lease.isHeld).toBe(false);
    const next = await openPcmFixture();
    expect(await next.wire.pcm(next.live.outputGeneration, 0, pcm50ms())).toBe(true);
    next.live.close();
  });

  it("isolates classic enqueue and completion from Live graph ownership", async () => {
    const { live, wire } = await openPcmFixture();
    await expect(player.queueAudio(pcm50ms(), { codec: "pcm_s16_le", sample_rate: 24000, channels: 1 }))
      .rejects.toThrow("Live PCM graph is already owned");
    player.finishStream();
    expect(await wire.pcm(live.outputGeneration, 0, pcm50ms())).toBe(true);
    expect(live.stopOutput()).toBe(true);
    expect(await wire.pcm(live.outputGeneration, 0, pcm50ms())).toBe(true);
    live.close();
    await player.queueAudio(pcm50ms(), { codec: "pcm_s16_le", sample_rate: 24000, channels: 1 });
    expect(player.isPlaying).toBe(true);
  });

  it("rejects successor activation during a synchronous old graph cleanup callback", async () => {
    const previous = player.createLivePcmSink();
    expect(previous.activate()).toBe(true);
    await previous.reservePcm(1)!.queue(new Uint8Array(2));
    const successor = player.createLivePcmSink();
    let admitted: boolean | undefined;
    const unlisten = player.onPlayStateChange(playing => {
      if (!playing) admitted = successor.activate();
    });
    previous.close();
    unlisten();
    expect(admitted).toBe(false);
    expect(successor.isCurrent()).toBe(false);
    const fresh = player.createLivePcmSink();
    expect(fresh.activate()).toBe(true);
    fresh.close();
  });

  it("preserves reentrant user cancellation during graph activation before any transport open", async () => {
    const wire = fakeTransport("pcm");
    const sessions = new VoiceSessions(lease);
    const graph = player.createLivePcmSink();
    const close = vi.fn(graph.close);
    const sink = {
      ...graph,
      activate: () => {
        const acquired = graph.activate();
        sessions.closeCurrent();
        expect(lease.isHeld).toBe(true);
        return acquired;
      },
      close,
    };
    expect(await sessions.open(scope, wire.transport, sink, () => true)).toBeNull();
    expect(wire.transport.open).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(graph.isCurrent()).toBe(false);
    expect(lease.isHeld).toBe(false);
  });

  it("fails closed when the graph owner query throws", async () => {
    const wire = fakeTransport("pcm");
    const graph = player.createLivePcmSink();
    const sink = { ...graph, isCurrent: vi.fn(graph.isCurrent) };
    const session = await new VoiceSessions(lease).open(scope, wire.transport, sink, () => true);
    if (!session) throw new Error("offline fixture failed to open");
    sink.isCurrent.mockImplementation(() => { throw new Error("owner probe failed"); });
    expect(await wire.pcm(session.outputGeneration, 0)).toBe(false);
    expect(session.isClosed).toBe(true);
    expect(audio.sources).toHaveLength(0);
    expect(lease.isHeld).toBe(false);
  });

  it("does not acquire over even a drained classic stream until its owner retires it", async () => {
    await player.queueAudio(pcm50ms(), { codec: "pcm_s16_le", sample_rate: 24000, channels: 1 });
    player.finishStream();
    audio.sources[0].onended?.();
    expect(player.isPlaying).toBe(false);
    const denied = player.createLivePcmSink();
    expect(denied.activate()).toBe(false);
    // Actual host must perform this only after exact classic ownership cleanup,
    // not as an unconditional cross-owner clear.
    player.stop();
    const fresh = player.createLivePcmSink();
    expect(fresh.activate()).toBe(true);
    fresh.close();
  });

  it("control: advancing the graph allows continuous, ordered playback without a wall timer", async () => {
    const { live, wire } = await openPcmFixture();
    for (let seq = 0; seq < 4; seq++)
      expect(await wire.pcm(live.outputGeneration, seq, pcm50ms())).toBe(true);
    audio.clock.seconds = 0.100;
    expect(await wire.pcm(live.outputGeneration, 4, pcm50ms())).toBe(true);
    expect(audio.sources).toHaveLength(5);
    expect(scheduledUntil() - audio.clock.seconds).toBeCloseTo(0.170, 6);
    expect(audio.sources.map(source => source.start.mock.calls[0][0]))
      .toEqual(expect.arrayContaining([0.02, 0.07]));
    live.close();
  });

  it("control: ordinary TTS is not limited to the proposed Live window", async () => {
    for (let i = 0; i < 6; i++) await player.queueAudio(pcm50ms(),
      { codec: "pcm_s16_le", channels: 1, sample_rate: 24000 });
    expect(audio.sources).toHaveLength(6);
    expect(scheduledUntil()).toBeCloseTo(0.320, 6);
  });

  it("schedules PCM on one leased player while explicitly started fake input remains independent", async () => {
    const a = fakeTransport("pcm");
    const b = fakeTransport("pcm");
    const output = sink();
    const sessions = new VoiceSessions(lease);
    const live = await sessions.open(scope, a.transport, output, () => true);
    expect(live).not.toBeNull();
    if (!live) throw new Error("fake session failed to open");
    expect(lease.isHeld).toBe(true);
    expect(await new VoiceSessions(lease).open(
      { ...scope, session: "rival" }, b.transport, output, () => true,
    )).toBeNull();
    expect(b.transport.open).not.toHaveBeenCalled();

    live.startInput();
    const holdInput = deferred();
    const inputStarted = deferred();
    a.transport.input.mockImplementationOnce(() => {
      inputStarted.resolve();
      return holdInput.promise;
    });
    let inputAcknowledged = false;
    const pendingInput = live.sendInput(new Uint8Array([1, 0])).then(value => {
      inputAcknowledged = value;
      return value;
    });
    await inputStarted.promise;
    expect(a.transport.input).toHaveBeenCalledTimes(1);
    expect(await a.pcm(live.outputGeneration, 0)).toBe(true);
    expect(inputAcknowledged).toBe(false);
    expect(audio.sources).toHaveLength(1);
    expect(audio.contextCreated).toHaveBeenCalledTimes(1);
    expect(player.isPlaying).toBe(true);
    expect(audio.sources[0].connect).toHaveBeenCalledWith(audio.analyser);
    expect(audio.sources[0].start).toHaveBeenCalledWith(0.02);
    expect(audio.sources[0].buffer?.sampleRate).toBe(24000);
    expect(Array.from(audio.sources[0].buffer!.getChannelData(0))).toEqual([0.5, -0.5]);

    holdInput.resolve();
    expect(await pendingInput).toBe(true);
    live.muteInput(true);
    expect(await live.sendInput(new Uint8Array([2, 0]))).toBe(false);
    expect(a.transport.input).toHaveBeenCalledTimes(1);
    expect(audio.sources[0].stop).not.toHaveBeenCalled();
    expect(player.isPlaying).toBe(true);

    // An input mute and the absence of a transport final event do not end output
    // or the session. The real player can also naturally drain a PCM buffer.
    audio.sources[0].onended?.();
    expect(player.isPlaying).toBe(false);
    expect(live.isClosed).toBe(false);
    expect(lease.isHeld).toBe(true);
    await live.close();
    expect(lease.isHeld).toBe(false);
  });

  it("keeps PCM source order when the first resume is pending", async () => {
    const a = fakeTransport("pcm");
    const live = await new VoiceSessions(lease).open(scope, a.transport, sink(), () => true);
    if (!live) throw new Error("fake session failed to open");
    const { entered, release, resume } = holdResume();
    const first = a.pcm(live.outputGeneration, 0, new Uint8Array([0, 64]));
    await entered;
    const second = a.pcm(live.outputGeneration, 1, new Uint8Array([0, 192]));
    await Promise.resolve();
    const callsWhileBlocked = resume.mock.calls.length;
    release();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(audio.sources.map(s => s.buffer!.getChannelData(0)[0])).toEqual([0.5, -0.5]);
    expect(callsWhileBlocked).toBe(1);
    expect(audio.sources[0].start).toHaveBeenCalledWith(0.02);
    expect(audio.sources[1].start).toHaveBeenCalledWith(0.02 + 1 / 24000);
    live.close();
  });

  it("stops pending AudioContext resume and ignores PCM from the cancelled response", async () => {
    const a = fakeTransport("pcm");
    const output = sink();
    const live = await new VoiceSessions(lease).open(scope, a.transport, output, () => true);
    if (!live) throw new Error("fake session failed to open");
    const { entered, release } = holdResume();
    const oldGeneration = live.outputGeneration;
    const pending = a.pcm(oldGeneration, 0);
    await entered;
    const queued = a.pcm(oldGeneration, 1);
    await Promise.resolve();
    expect(output.queue).toHaveBeenCalledTimes(1);
    expect(live.stopOutput()).toBe(true);
    expect(output.stop).toHaveBeenCalled();
    expect(a.transport.stopOutput).toHaveBeenCalledOnce();
    expect(output.stop.mock.invocationCallOrder[0])
      .toBeLessThan(a.transport.stopOutput.mock.invocationCallOrder[0]);
    expect(player.isPlaying).toBe(false);
    expect(await a.pcm(oldGeneration, 2)).toBe(false);
    release();
    expect(await Promise.all([pending, queued])).toEqual([false, false]);
    await output.queue.mock.results[0].value;
    expect(output.queue).toHaveBeenCalledTimes(1);
    expect(audio.sources).toHaveLength(0);
    expect(player.isPlaying).toBe(false);
    expect(lease.isHeld).toBe(true);
    expect(live.isClosed).toBe(false);
    expect(await a.pcm(live.outputGeneration, 0)).toBe(true);
    expect(audio.sources).toHaveLength(1);
    expect(player.isPlaying).toBe(true);
    live.close();
    expect(audio.sources[0].stop).toHaveBeenCalledOnce();
    expect(player.isPlaying).toBe(false);
  });

  it("a closed session's pending playback and late events cannot affect the new lease", async () => {
    const a = fakeTransport("pcm");
    const b = fakeTransport("pcm");
    const output = sink();
    const sessions = new VoiceSessions(lease);
    const first = await sessions.open(scope, a.transport, output, () => true);
    if (!first) throw new Error("fake session failed to open");
    const { entered, release } = holdResume();
    const generation = first.outputGeneration;
    const pending = a.pcm(generation, 0);
    await entered;
    first.close();
    expect(lease.isHeld).toBe(false);

    const second = await sessions.open(scope, b.transport, output, () => true);
    if (!second) throw new Error("replacement session failed to open");
    expect(await b.pcm(second.outputGeneration, 0)).toBe(true);
    expect(audio.sources).toHaveLength(1);
    const replacement = audio.sources[0];
    const stopsBeforeLate = output.stop.mock.calls.length;
    expect(await a.pcm(generation, 1)).toBe(false);
    release();
    expect(await pending).toBe(false);
    await output.queue.mock.results[0].value;
    expect(output.queue).toHaveBeenCalledTimes(2);
    expect(audio.sources).toEqual([replacement]);
    expect(replacement.stop).not.toHaveBeenCalled();
    expect(output.stop).toHaveBeenCalledTimes(stopsBeforeLate);
    expect(player.isPlaying).toBe(true);
    expect(lease.isHeld).toBe(true);
    await second.close();
    expect(replacement.stop).toHaveBeenCalledTimes(1);
    expect(lease.isHeld).toBe(false);
  });

  it("keeps an opaque track without a final event attached until local stop or close", async () => {
    const a = fakeTransport("track");
    let attached: string | undefined;
    const output = {
      queue: vi.fn(player.queueAudio.bind(player)),
      stop: vi.fn(() => {
        attached = undefined;
        player.stop();
      }),
      attachOpaqueTrack: vi.fn((token: string) => { attached = token; }),
    };
    const live = await new VoiceSessions(lease).open(scope, a.transport, output, () => true);
    if (!live) throw new Error("fake session failed to open");
    const oldGeneration = live.outputGeneration;
    expect(await a.track(oldGeneration, "opaque-token")).toBe(true);
    expect(attached).toBe("opaque-token");
    expect(live.isClosed).toBe(false);
    expect(lease.isHeld).toBe(true);
    expect(output.queue).not.toHaveBeenCalled();
    expect(audio.sources).toHaveLength(0);
    expect(live.stopOutput()).toBe(true);
    expect(attached).toBeUndefined();
    expect(await a.track(oldGeneration, "late-token")).toBe(false);
    expect(output.attachOpaqueTrack).toHaveBeenCalledTimes(1);
    expect(live.isClosed).toBe(false);
    expect(lease.isHeld).toBe(true);
    expect(await a.track(live.outputGeneration, "new-token")).toBe(true);
    expect(attached).toBe("new-token");
    live.close();
    expect(attached).toBeUndefined();
    expect(lease.isHeld).toBe(false);
  });
});
