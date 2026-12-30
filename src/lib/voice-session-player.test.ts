// pattern: Imperative Shell
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  class FakeAudioContext {
    state = "running";
    currentTime = 0;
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
  return { analyser, sources, contextCreated };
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
