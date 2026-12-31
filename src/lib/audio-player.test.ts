// pattern: Imperative Shell
import { beforeEach, describe, expect, it, vi } from "vitest";

type SetupResult = {
  mediaElement: () => HTMLAudioElement;
  decodeAudioDataMock: ReturnType<typeof vi.fn>;
  isTypeSupportedMock: ReturnType<typeof vi.fn>;
  playMock: ReturnType<typeof vi.fn>;
  openMediaSource: () => void;
  sources: Array<AudioBufferSourceNode & { start: ReturnType<typeof vi.fn> }>;
  buffers: Array<AudioBuffer & { channelData: Array<Float32Array> }>;
};

function setupAudioEnvironment(): SetupResult {
  const globalAny = globalThis as Record<string, unknown>;

  const decodeAudioDataMock = vi.fn().mockResolvedValue({ duration: 1 });
  const isTypeSupportedMock = vi.fn().mockReturnValue(true);
  const playMock = vi.fn().mockResolvedValue(undefined);
  let onSourceOpen: (() => void) | undefined;
  const sources: Array<AudioBufferSourceNode & { start: ReturnType<typeof vi.fn> }> = [];
  const buffers: Array<AudioBuffer & { channelData: Array<Float32Array> }> = [];

  const analyser = {
    fftSize: 0,
    frequencyBinCount: 128,
    connect: vi.fn(),
    getByteTimeDomainData: vi.fn(),
    getByteFrequencyData: vi.fn(),
  };

  let element!: MockAudio;
  class MockAudio {
    constructor() { element = this; }
    paused = true;
    getAttribute(name: string) { return name === "src" ? this.src : null; }
    preload = "";
    autoplay = false;
    crossOrigin = "";
    src = "";
    ended = false;
    onplay: (() => void) | null = null;
    onpause: (() => void) | null = null;
    onended: (() => void) | null = null;
    play = playMock;
    pause = vi.fn();
    removeAttribute = vi.fn();
    load = vi.fn();
  }

  class MockAudioContext {
    state: AudioContextState = "running";
    sampleRate = 48000;
    currentTime = 0;
    destination = {};

    createAnalyser() {
      return analyser as unknown as AnalyserNode;
    }

    createMediaElementSource() {
      return {
        connect: vi.fn(),
        disconnect: vi.fn(),
      } as unknown as MediaElementAudioSourceNode;
    }

    createBufferSource() {
      const source = {
        buffer: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null,
      } as unknown as AudioBufferSourceNode & { start: ReturnType<typeof vi.fn> };
      sources.push(source);
      return source;
    }

    createBuffer(channels: number, length: number, sampleRate: number) {
      const channelData = Array.from({ length: channels }, () => new Float32Array(length));
      const buffer = {
        numberOfChannels: channels,
        length,
        sampleRate,
        duration: length / sampleRate,
        channelData,
        getChannelData: (channel: number) => channelData[channel],
      } as unknown as AudioBuffer & { channelData: Array<Float32Array> };
      buffers.push(buffer);
      return buffer;
    }

    resume = vi.fn().mockResolvedValue(undefined);
    decodeAudioData = decodeAudioDataMock;
  }

  class MockSourceBuffer {
    mode: AppendMode = "sequence";
    updating = false;
    appendBuffer = vi.fn();
    addEventListener = vi.fn();
  }

  class MockMediaSource {
    static isTypeSupported = isTypeSupportedMock;
    readyState: ReadyState = "open";
    addEventListener = vi.fn((event: string, handler: () => void) => {
      if (event === "sourceopen") onSourceOpen = handler;
    });
    addSourceBuffer = vi.fn(() => new MockSourceBuffer() as unknown as SourceBuffer);
    endOfStream = vi.fn();
  }

  globalAny.window = globalAny;
  globalAny.Audio = MockAudio;
  globalAny.AudioContext = MockAudioContext;
  globalAny.MediaSource = MockMediaSource;
  const urlCtor = (globalThis as unknown as { URL: typeof URL }).URL;
  (urlCtor as unknown as { createObjectURL: ReturnType<typeof vi.fn>; revokeObjectURL: ReturnType<typeof vi.fn> }).createObjectURL = vi.fn(() => "blob:mock");
  (urlCtor as unknown as { createObjectURL: ReturnType<typeof vi.fn>; revokeObjectURL: ReturnType<typeof vi.fn> }).revokeObjectURL = vi.fn();
  globalAny.requestAnimationFrame = vi.fn(() => 1);
  globalAny.cancelAnimationFrame = vi.fn();

  return {
    mediaElement: () => element as unknown as HTMLAudioElement,
    decodeAudioDataMock,
    isTypeSupportedMock,
    playMock,
    openMediaSource: () => onSourceOpen?.(),
    sources,
    buffers,
  };
}

describe("AudioStreamManager format routing", () => {
  let env: SetupResult;

  beforeEach(() => {
    vi.resetModules();
    env = setupAudioEnvironment();
  });

  const wavChunk = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
    0x57, 0x41, 0x56, 0x45,
  ]);

  it("attempts disconnection even when source stop throws and does not claim a clean release later", async () => {
    const { AudioStreamManager } = await import("./audio-player");
    const manager = new AudioStreamManager();
    await manager.queueAudio(wavChunk);
    const source = env.sources[0];
    vi.mocked(source.stop).mockImplementationOnce(() => { throw new Error("device stop failed"); });
    manager.stop();
    expect(manager.cleanupConfirmed).toBe(false);
    expect(source.disconnect).toHaveBeenCalledOnce();
    manager.stop();
    expect(manager.cleanupConfirmed).toBe(false);
  });

  function deferDecode() {
    let resolve!: (buffer: AudioBuffer) => void;
    let reject!: (error: Error) => void;
    env.decodeAudioDataMock.mockImplementationOnce(() => new Promise<AudioBuffer>((res, rej) => {
      resolve = res;
      reject = rej;
    }));
    return {
      finish: () => resolve({ duration: 1 } as AudioBuffer),
      fail: () => reject(new Error("stale decode failure")),
    };
  }

  it("plays one long WAV while bounding later scheduling and releasing it on stop", async () => {
    vi.useFakeTimers();
    try {
      const { AudioStreamManager } = await import("./audio-player");
      const manager = new AudioStreamManager();
      env.decodeAudioDataMock.mockResolvedValueOnce({ duration: 11 });
      await manager.queueAudio(wavChunk);
      expect(env.sources).toHaveLength(1);
      expect(manager.isPlaying).toBe(true);

      const waiting = manager.queueAudio(wavChunk);
      await vi.advanceTimersByTimeAsync(100);
      expect(env.sources).toHaveLength(1);
      manager.stop();
      await vi.advanceTimersByTimeAsync(25);
      await waiting;
      expect(env.sources).toHaveLength(1);
      expect(manager.isPlaying).toBe(false);

      await manager.queueAudio(wavChunk);
      expect(env.sources).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes a waiting WAV as soon as the previous long asset has drained", async () => {
    vi.useFakeTimers();
    try {
      const { AudioStreamManager } = await import("./audio-player");
      const manager = new AudioStreamManager();
      env.decodeAudioDataMock.mockResolvedValueOnce({ duration: 11 });
      await manager.queueAudio(wavChunk);
      const waiting = manager.queueAudio(wavChunk);
      await vi.advanceTimersByTimeAsync(100);
      expect(env.sources).toHaveLength(1);
      env.sources[0].onended?.call(env.sources[0], new Event("ended"));
      await vi.advanceTimersByTimeAsync(25);
      await waiting;
      expect(env.sources).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards audio stopped while waiting for resume", async () => {
    const { AudioStreamManager } = await import("./audio-player");
    const manager = new AudioStreamManager();
    let resume!: () => void;
    vi.spyOn(manager, "resume").mockImplementationOnce(() => new Promise<void>(resolve => {
      resume = resolve;
    }));
    const pending = manager.queueAudio(wavChunk);
    manager.stop();
    resume();
    await pending;
    expect(env.decodeAudioDataMock).not.toHaveBeenCalled();
    expect(env.sources).toHaveLength(0);
    expect(manager.isPlaying).toBe(false);
  });

  it.each(["stop", "clearQueue"] as const)("does not restart pending WAV decoding after %s", async (action) => {
    const { AudioStreamManager } = await import("./audio-player");
    const manager = new AudioStreamManager();
    const decode = deferDecode();
    const pending = manager.queueAudio(wavChunk);
    await Promise.resolve();
    expect(env.decodeAudioDataMock).toHaveBeenCalledTimes(1);
    manager[action]();
    decode.finish();
    await pending;
    expect(env.sources).toHaveLength(0);
    expect(manager.isPlaying).toBe(false);
  });

  it.each(["finish", "fail"] as const)("ignores stale decode %s after new playback starts", async (outcome) => {
    const { AudioStreamManager } = await import("./audio-player");
    const manager = new AudioStreamManager();
    const decode = deferDecode();
    const pending = manager.queueAudio(wavChunk);
    await Promise.resolve();
    manager.clearQueue();
    await manager.queueAudio(wavChunk);
    decode[outcome]();
    await pending;
    expect(manager.isPlaying).toBe(true);
    expect(env.sources).toHaveLength(1);
    expect(env.sources[0].stop).not.toHaveBeenCalled();
    env.sources[0].onended?.call(env.sources[0], new Event("ended"));
    expect(env.sources).toHaveLength(1);
    expect(manager.isPlaying).toBe(false);
  });

  it("ignores the stopped source's delayed ended event during new playback", async () => {
    const { AudioStreamManager } = await import("./audio-player");
    const manager = new AudioStreamManager();
    await manager.queueAudio(wavChunk);
    const oldSource = env.sources[0];
    manager.stop();
    await manager.queueAudio(wavChunk);
    oldSource.onended?.call(oldSource, new Event("ended"));
    expect(manager.isPlaying).toBe(true);
    expect(env.sources[1].stop).not.toHaveBeenCalled();
  });

  it.each(["pause", "ended"] as const)("ignores a stale MPEG %s while the next PCM output is playing", async (kind) => {
    const { AudioStreamManager } = await import("./audio-player");
    const manager = new AudioStreamManager();
    const element = env.mediaElement();
    await manager.queueAudio(new Uint8Array([0xff, 0xfb, 0x00]));
    env.openMediaSource();
    manager.stop();
    await manager.queueAudio(new Uint8Array([1, 0]), { codec: "pcm_s16_le", sample_rate: 24000, channels: 1 });
    const states = vi.fn();
    manager.onPlayStateChange(states);
    element[`on${kind}`]?.call(element, new Event(kind));
    expect(manager.isPlaying).toBe(true);
    expect(states).not.toHaveBeenCalled();
    expect(env.sources[0].stop).not.toHaveBeenCalled();
  });

  it("retains current MPEG play, pause and ended notifications, not stale events which contradict its state", async () => {
    const { AudioStreamManager } = await import("./audio-player");
    const manager = new AudioStreamManager();
    await manager.queueAudio(new Uint8Array([0xff, 0xfb, 0x00]));
    env.openMediaSource();
    const el = env.mediaElement();
    const states = vi.fn();
    manager.onPlayStateChange(states);
    Object.defineProperty(el, "paused", { value: false, configurable: true });
    el.onplay?.call(el, new Event("play"));
    el.onerror?.call(el, new Event("error")); // the current resource has no error
    el.onpause?.call(el, new Event("pause")); // old event on the reused element
    el.onended?.call(el, new Event("ended"));
    expect(manager.isPlaying).toBe(true);
    Object.defineProperty(el, "paused", { value: true });
    el.onpause?.call(el, new Event("pause"));
    el.onplay?.call(el, new Event("play"));
    expect(manager.isPlaying).toBe(false);
    Object.defineProperty(el, "ended", { value: true });
    el.onended?.call(el, new Event("ended"));
    expect(states.mock.calls).toEqual([[true], [false], [false]]);
  });

  it("detects WAV container from RIFF/WAVE header", async () => {
    const { detectAudioContainer } = await import("./audio-player");
    const wavHeader = new Uint8Array([
      0x52, 0x49, 0x46, 0x46,
      0x24, 0x00, 0x00, 0x00,
      0x57, 0x41, 0x56, 0x45,
    ]);

    expect(detectAudioContainer(wavHeader)).toBe("wav");
  });

  it("review_r09 preserves WAV arrival order when decoding finishes out of order", async () => {
    const { AudioStreamManager } = await import("./audio-player");
    const manager = new AudioStreamManager();
    const firstAudio = { duration: 1 } as AudioBuffer;
    const secondAudio = { duration: 2 } as AudioBuffer;
    let finishFirst!: (value: AudioBuffer) => void;
    env.decodeAudioDataMock
      .mockImplementationOnce(() => new Promise<AudioBuffer>(resolve => { finishFirst = resolve; }))
      .mockResolvedValueOnce(secondAudio);

    const firstRequest = manager.queueAudio(wavChunk);
    await Promise.resolve();
    await manager.queueAudio(wavChunk);
    finishFirst(firstAudio);
    await firstRequest;
    expect(env.sources[0].start).toHaveBeenCalledWith(0);
    expect(env.sources[1].start).toHaveBeenCalledWith(1);
    expect(env.sources[1].buffer).toBe(secondAudio);
    const firstPlayed = env.sources[0]?.buffer;
    manager.stop();

    expect(env.sources[1].stop).toHaveBeenCalledOnce();
    expect(firstPlayed).toBe(firstAudio);
  });

  it("uses decodeAudioData path for WAV chunks instead of forcing MPEG MSE", async () => {
    const { AudioStreamManager } = await import("./audio-player");

    const manager = new AudioStreamManager();
    const wavChunk = new Uint8Array([
      0x52, 0x49, 0x46, 0x46,
      0x24, 0x00, 0x00, 0x00,
      0x57, 0x41, 0x56, 0x45,
      0x64, 0x61, 0x74, 0x61,
      0x00, 0x00, 0x00, 0x00,
    ]);

    await manager.queueAudio(wavChunk);

    expect(env.decodeAudioDataMock).toHaveBeenCalledTimes(1);
    expect(env.isTypeSupportedMock).not.toHaveBeenCalled();
  });

  it("reports a WAV decode failure and clears the stream", async () => {
    const { AudioStreamManager } = await import("./audio-player");
    const manager = new AudioStreamManager();
    const onError = vi.fn();
    manager.onPlaybackError(onError);
    env.decodeAudioDataMock.mockRejectedValueOnce(new Error("Invalid WAV"));
    await manager.queueAudio(wavChunk);
    expect(onError).toHaveBeenCalledExactlyOnceWith("Failed to decode WAV audio.");
    expect(manager.isPlaying).toBe(false);
    expect(env.sources).toHaveLength(0);
  });

  it.each([false, true])("handles a rejected media play promise after synthesis (stream replaced: %s)", async replaced => {
    const { AudioStreamManager } = await import("./audio-player");
    const manager = new AudioStreamManager();
    const onError = vi.fn();
    manager.onPlaybackError(onError);
    let rejectPlay!: (error: Error) => void;
    env.playMock.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectPlay = reject; }));
    await manager.queueAudio([0x49, 0x44, 0x33]);
    manager.finishStream();
    expect(manager.hasPendingMediaPlayback).toBe(true);
    env.openMediaSource();
    if (replaced) {
      manager.clearQueue();
      await manager.queueAudio(wavChunk);
    }
    rejectPlay(new Error("Audio output failed"));
    await Promise.resolve();
    if (replaced) {
      expect(onError).not.toHaveBeenCalled();
      expect(manager.isPlaying).toBe(true);
    } else {
      expect(onError).toHaveBeenCalledExactlyOnceWith("Audio output failed");
      expect(manager.isPlaying).toBe(false);
      expect(manager.hasPendingMediaPlayback).toBe(false);
    }
  });

  it("routes declared PCM through ordered AudioBuffer scheduling and preserves split samples", async () => {
    const { AudioStreamManager } = await import("./audio-player");
    const manager = new AudioStreamManager();
    const format = { codec: "pcm_s16_le", sample_rate: 24_000, channels: 1 } as const;

    await manager.queueAudio(new Uint8Array([0x01]), format);
    expect(env.sources).toHaveLength(0);
    await manager.queueAudio(new Uint8Array([0x00, 0xff, 0x7f]), format);

    expect(env.decodeAudioDataMock).not.toHaveBeenCalled();
    expect(env.buffers).toHaveLength(1);
    expect(env.buffers[0].sampleRate).toBe(24_000);
    expect(env.buffers[0].channelData[0][0]).toBeCloseTo(1 / 32768);
    expect(env.buffers[0].channelData[0][1]).toBeCloseTo(32767 / 32768);
    expect(env.sources).toHaveLength(1);
    expect(env.sources[0].connect).toHaveBeenCalled();
    expect(env.sources[0].start).toHaveBeenCalledWith(expect.any(Number));
  });

  it("schedules PCM chunks contiguously and resets mouth analysis after playback drains", async () => {
    const { AudioStreamManager } = await import("./audio-player");
    const manager = new AudioStreamManager();
    const format = { codec: "pcm_s16_le", sample_rate: 24_000, channels: 1 } as const;
    const analysis = vi.fn();
    manager.addAmplitudeListener(analysis);

    await manager.queueAudio(new Uint8Array([0x00, 0x00]), format);
    await manager.queueAudio(new Uint8Array([0x00, 0x00]), format);

    const firstStart = Number(env.sources[0].start.mock.calls[0][0]);
    const secondStart = Number(env.sources[1].start.mock.calls[0][0]);
    expect(secondStart).toBeCloseTo(firstStart + 1 / 24_000);
    manager.finishStream();
    env.sources[0].onended?.call(env.sources[0], new Event("ended"));
    expect(manager.isPlaying).toBe(true);
    env.sources[1].onended?.call(env.sources[1], new Event("ended"));
    expect(manager.isPlaying).toBe(false);
    expect(analysis).toHaveBeenLastCalledWith({ amplitude: 0, lowFreqEnergy: 0, highFreqEnergy: 0 });
  });
});
