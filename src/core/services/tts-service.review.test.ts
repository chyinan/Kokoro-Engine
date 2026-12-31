// pattern: Imperative Shell
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fakes = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => unknown>(),
  playStateCallback: null as ((playing: boolean) => void) | null,
  playbackErrorCallback: null as ((error: string) => void) | null,
  playing: false,
  pendingMedia: false,
  finishChatPlayback: vi.fn().mockResolvedValue(undefined),
  cancelTts: vi.fn().mockResolvedValue(undefined),
  player: {
    cleanupConfirmed: true,
    clearQueue: vi.fn(), queueAudio: vi.fn(), finishStream: vi.fn(), stop: vi.fn(),
    onPlaybackError: vi.fn((callback: (error: string) => void) => {
      fakes.playbackErrorCallback = callback;
      return () => { fakes.playbackErrorCallback = null; };
    }),
    onPlayStateChange: vi.fn((callback: (playing: boolean) => void) => {
      fakes.playStateCallback = callback;
      return () => { fakes.playStateCallback = null; };
    }),
    get isPlaying() { return fakes.playing; },
    get hasPendingMediaPlayback() { return fakes.pendingMedia; },
  },
  interrupt: { callback: null as (() => void) | null, stop: vi.fn() },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, callback: (event: { payload: unknown }) => unknown) => {
    fakes.handlers.set(name, callback);
    return () => { fakes.handlers.delete(name); };
  }),
  emit: vi.fn(),
}));
vi.mock("@tauri-apps/api/window", async () => {
  const { listen } = await import("@tauri-apps/api/event");
  return { getCurrentWindow: () => ({
    label: "pet",
    listen: (name: string, callback: Parameters<typeof listen>[1]) =>
      listen(name, callback, { target: { kind: "Window", label: "pet" } }),
  }) };
});
vi.mock("../services", () => ({ audioPlayer: fakes.player }));
vi.mock("../../lib/kokoro-bridge", () => ({
  cancelTts: fakes.cancelTts,
  finishChatPlayback: fakes.finishChatPlayback,
  getLatestTtsRequestId: vi.fn(() => null),
}));
vi.mock("./voice-interrupt-service", () => ({
  VoiceInterruptService: class {
    start = vi.fn().mockResolvedValue(undefined);
    stop = fakes.interrupt.stop;
    onInterrupt(callback: () => void) { fakes.interrupt.callback = callback; return () => {}; }
  },
}));

describe("review_r09 TTS event lifecycle", () => {
  let service: import("./tts-service").TtsService;
  let speechQueue: Array<string>;
  let utterances: Array<{ text: string; onerror: (event: { error: string }) => void }>;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    const { getLatestTtsRequestId } = await import("../../lib/kokoro-bridge");
    vi.mocked(getLatestTtsRequestId).mockReturnValue(null);
    fakes.handlers.clear();
    fakes.playStateCallback = null;
    fakes.playing = false;
    fakes.pendingMedia = false;
    speechQueue = [];
    utterances = [];
    vi.stubGlobal("window", Object.assign(new EventTarget(), { speechSynthesis: {
      cancel: () => { speechQueue = []; },
      speak: (utterance: typeof utterances[number]) => { speechQueue.push(utterance.text); utterances.push(utterance); },
      getVoices: () => [],
    } }));
    vi.stubGlobal("SpeechSynthesisUtterance", class { constructor(public text: string) {} });
    vi.stubGlobal("localStorage", { getItem: (key: string) => key === "kokoro_voice_interrupt" ? "true" : "false" });
    const module = await import("./tts-service");
    service = new module.TtsService();
    await service.init();
  });

  afterEach(() => { service.cleanup(); vi.unstubAllGlobals(); });

  it("allows a complete 11-second 48kHz mono WAV without raising the streaming limit", async () => {
    const size = 44 + 11 * 48_000 * 2;
    const data = new Uint8Array(size);
    const header = new DataView(data.buffer);
    data.set(new TextEncoder().encode("RIFF"), 0);
    header.setUint32(4, size - 8, true);
    data.set(new TextEncoder().encode("WAVEfmt "), 8);
    header.setUint32(16, 16, true);
    header.setUint16(20, 1, true);
    header.setUint16(22, 1, true);
    header.setUint32(24, 48_000, true);
    header.setUint32(28, 96_000, true);
    header.setUint16(32, 2, true);
    header.setUint16(34, 16, true);
    data.set(new TextEncoder().encode("data"), 36);
    header.setUint32(40, size - 44, true);
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "long-wav" } });
    await fakes.handlers.get("tts:audio")?.({ payload: { request_id: "long-wav", data } });
    await fakes.handlers.get("tts:end")?.({ payload: { request_id: "long-wav", status: "completed" } });
    // Vitest deep-matches every indexed property on a megabyte-sized TypedArray.
    // Compare the bytes directly so this test measures admission, not the matcher.
    expect(fakes.player.queueAudio).toHaveBeenCalledTimes(1);
    const [queued, format] = fakes.player.queueAudio.mock.calls[0];
    expect(queued).toBeInstanceOf(Uint8Array);
    expect(queued.byteLength).toBe(data.byteLength);
    expect(data.every((byte, index) => queued[index] === byte)).toBe(true);
    expect(format).toBeUndefined();
    expect(fakes.cancelTts).not.toHaveBeenCalled();

    // Large ordinary streaming chunks are still rejected.
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "oversize-pcm" } });
    await fakes.handlers.get("tts:audio")?.({ payload: { request_id: "oversize-pcm", data, format: { codec: "pcm_s16_le", channels: 1, sample_rate: 48000 } } });
    expect(fakes.cancelTts).toHaveBeenCalledWith("oversize-pcm");
  });

  it("acknowledges a stopped request only after fencing local playback", async () => {
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "local-stop" } });
    fakes.player.stop.mockClear();
    fakes.finishChatPlayback.mockClear();
    await service.stopPlayback("local-stop");
    expect(fakes.player.stop).toHaveBeenCalledOnce();
    expect(fakes.finishChatPlayback).toHaveBeenCalledExactlyOnceWith("local-stop");
    expect(fakes.player.stop.mock.invocationCallOrder[0]).toBeLessThan(
      fakes.finishChatPlayback.mock.invocationCallOrder[0]);
  });

  it("acknowledges a replaced request only after stopping its local player", () => {
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "replaced" } });
    fakes.player.clearQueue.mockClear();
    fakes.finishChatPlayback.mockClear();
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "replacement" } });
    expect(fakes.player.clearQueue).toHaveBeenCalledOnce();
    expect(fakes.finishChatPlayback).toHaveBeenCalledExactlyOnceWith("replaced");
    expect(fakes.player.clearQueue.mock.invocationCallOrder[0]).toBeLessThan(
      fakes.finishChatPlayback.mock.invocationCallOrder[0]);
  });

  it("fences delayed Start/audio/End from a previous native epoch even if a request ID is reused", async () => {
    // Caller-controlled request IDs are not media lease IDs.
    const start = (epoch: string) => fakes.handlers.get("tts:start")?.({ payload: { request_id: "same", media_lease: epoch } });
    const audio = (epoch: string, data: number[]) => fakes.handlers.get("tts:audio")?.({ payload: { request_id: "same", media_lease: epoch, data } });
    start("20");
    start("21");
    fakes.player.clearQueue.mockClear();
    await start("20");
    expect(fakes.player.clearQueue).not.toHaveBeenCalled();
    await audio("20", [1, 2]);
    await fakes.handlers.get("tts:end")?.({ payload: { request_id: "same", media_lease: "20", status: "completed" } });
    await fakes.handlers.get("tts:browser-delegate")?.({ payload: { request_id: "same", media_lease: "20", text: "stale" } });
    await fakes.handlers.get("tts:error")?.({ payload: { request_id: "same", media_lease: "20", error: "old" } });
    await fakes.handlers.get("tts:browser-delegate")?.({ payload: { request_id: "same", media_lease: "21", text: "current" } });
    expect(speechQueue).toEqual(["current"]);
    await audio("21", [3, 4]);
    expect(fakes.player.queueAudio).toHaveBeenCalledTimes(1);
    expect(fakes.player.queueAudio).toHaveBeenCalledWith([3, 4], undefined);
    await service.stopPlayback("same");
    expect(fakes.finishChatPlayback).toHaveBeenCalledWith("same", undefined, "20", true);
    expect(fakes.finishChatPlayback).toHaveBeenCalledWith("same", undefined, "21", true);
  });

  it("subscribes only to its physical window's playback events", async () => {
    const { listen } = await import("@tauri-apps/api/event");
    expect(vi.mocked(listen).mock.calls).toHaveLength(5);
    for (const call of vi.mocked(listen).mock.calls) {
      expect(call[2]).toEqual({ target: { kind: "Window", label: "pet" } });
    }
  });

  it("keeps earlier browser sentences queued until playback finishes", () => {
    fakes.handlers.get("tts:start")?.({ payload: { text: "First. Second." } });
    fakes.handlers.get("tts:browser-delegate")?.({ payload: { text: "First." } });
    fakes.handlers.get("tts:browser-delegate")?.({ payload: { text: "Second." } });
    expect(speechQueue).toEqual(["First.", "Second."]);
  });

  it("does not replay late synthesis audio after voice interruption", async () => {
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "req-interrupt", text: "Still generating." } });
    fakes.playStateCallback?.(true);
    fakes.interrupt.callback?.();
    expect(fakes.player.stop).toHaveBeenCalledOnce();

    await fakes.handlers.get("tts:audio")?.({ payload: { request_id: "req-interrupt", data: [1, 2, 3] } });

    expect(fakes.player.queueAudio).not.toHaveBeenCalled();
  });

  it("stops listening immediately when voice interruption is disabled without stopping TTS", () => {
    let enabled = true;
    vi.stubGlobal("localStorage", { getItem: (key: string) => key === "kokoro_voice_interrupt" && enabled ? "true" : "false" });
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "current" } });
    fakes.playStateCallback?.(true);
    const oldCallback = fakes.interrupt.callback!;
    enabled = false;
    window.dispatchEvent(new Event("kokoro-stt-settings-changed"));
    expect(fakes.interrupt.stop).toHaveBeenCalledOnce();
    oldCallback();
    expect(fakes.player.stop).not.toHaveBeenCalled();
    expect(fakes.cancelTts).not.toHaveBeenCalled();
  });

  it("ignores late audio and end events from a superseded request", () => {
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "req-old", text: "Old request." } });
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "req-new", text: "New request." } });

    fakes.handlers.get("tts:audio")?.({ payload: { request_id: "req-old", data: [1, 2] } });
    fakes.handlers.get("tts:end")?.({ payload: { request_id: "req-old", text: "Old request.", status: "completed" } });
    fakes.handlers.get("tts:end")?.({ payload: { request_id: "req-old", text: "Old request.", status: "cancelled" } });

    expect(fakes.player.queueAudio).not.toHaveBeenCalled();
    expect(fakes.player.finishStream).not.toHaveBeenCalled();
    expect(fakes.player.stop).not.toHaveBeenCalled();
  });

  it("stops on cancellation before a pending audio failure can be reported", async () => {
    const { emit } = await import("@tauri-apps/api/event");
    const requestId = "chat_cancelled";
    let rejectAudio!: (error: Error) => void;
    fakes.player.queueAudio.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      rejectAudio = reject;
    }));
    fakes.handlers.get("tts:start")?.({ payload: { request_id: requestId } });
    fakes.handlers.get("tts:audio")?.({ payload: { request_id: requestId, data: [1, 2, 3] } });
    await Promise.resolve();
    expect(fakes.player.queueAudio).toHaveBeenCalledOnce();

    const cancelled = fakes.handlers.get("tts:end")?.({ payload: { request_id: requestId, status: "cancelled" } });
    // The replacement has not started and the old audio is still pending.
    const stoppedImmediately = fakes.player.stop.mock.calls.length;
    rejectAudio(new Error("Old audio failed after cancellation"));
    await cancelled;
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(emit).not.toHaveBeenCalled();
    expect(fakes.finishChatPlayback).toHaveBeenCalledExactlyOnceWith(requestId);
    expect(stoppedImmediately).toBe(1);
    expect(fakes.player.stop).toHaveBeenCalledOnce();
    expect(fakes.player.finishStream).not.toHaveBeenCalled();
  });

  it("keeps the request active after server completion until local playback drains", async () => {
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "req-drain", text: "Playing." } });
    fakes.playing = true;
    const ended = fakes.handlers.get("tts:end")?.({
      payload: { request_id: "req-drain", text: "Playing.", status: "completed" },
    });
    await Promise.resolve(ended);

    expect(fakes.player.finishStream).toHaveBeenCalledOnce();
    expect((service as unknown as { isStreamActive: boolean }).isStreamActive).toBe(true);

    await fakes.handlers.get("tts:audio")?.({
      payload: { request_id: "req-drain", data: [1, 2], format: { codec: "pcm_s16_le", sample_rate: 24000, channels: 1 } },
    });
    await Promise.resolve();
    expect(fakes.player.queueAudio).toHaveBeenCalledOnce();

    fakes.playing = false;
    fakes.playStateCallback?.(false);
    expect((service as unknown as { isStreamActive: boolean }).isStreamActive).toBe(false);
  });

  it("rejects a queued manual start after Stop but accepts the next preview", async () => {
    const { getLatestTtsRequestId } = await import("../../lib/kokoro-bridge");
    vi.mocked(getLatestTtsRequestId).mockReturnValue("preview-a");
    window.dispatchEvent(new Event("kokoro-tts-stop"));
    expect(fakes.cancelTts).toHaveBeenCalledWith("preview-a");

    fakes.handlers.get("tts:start")?.({ payload: { request_id: "preview-a" } });
    await fakes.handlers.get("tts:browser-delegate")?.({ payload: { request_id: "preview-a", text: "Stopped" } });
    await fakes.handlers.get("tts:audio")?.({ payload: { request_id: "preview-a", data: [1, 2] } });
    expect(speechQueue).toEqual([]);
    expect(fakes.player.queueAudio).not.toHaveBeenCalled();

    expect(fakes.finishChatPlayback).toHaveBeenCalledExactlyOnceWith("preview-a");
    vi.mocked(getLatestTtsRequestId).mockReturnValue("preview-b");
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "preview-b" } });
    await fakes.handlers.get("tts:browser-delegate")?.({ payload: { request_id: "preview-b", text: "New" } });
    // A duplicate, rejected Start must not finish or clear a newer preview.
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "preview-a" } });
    await fakes.handlers.get("tts:browser-delegate")?.({ payload: { request_id: "preview-b", text: "Still playing" } });
    expect(speechQueue).toEqual(["New", "Still playing"]);
    expect(fakes.finishChatPlayback).not.toHaveBeenCalledWith("preview-b");
  });

  it("finishes a superseded manual Start by its own ID, not a guessed legacy ID", async () => {
    const { getLatestTtsRequestId } = await import("../../lib/kokoro-bridge");
    vi.mocked(getLatestTtsRequestId).mockReturnValue("preview-b");
    window.dispatchEvent(new Event("kokoro-tts-stop"));
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "preview-a" } });
    fakes.handlers.get("tts:start")?.({ payload: { text: "Legacy event" } });
    expect(fakes.finishChatPlayback).toHaveBeenCalledExactlyOnceWith("preview-a");
  });

  it.each(["not yet started", "already superseded"] as const)(
    "stops a preview that is %s without stopping a chat reply",
    async phase => {
      const { getLatestTtsRequestId } = await import("../../lib/kokoro-bridge");
      vi.mocked(getLatestTtsRequestId).mockReturnValue("preview-a");
      if (phase === "already superseded") {
        fakes.handlers.get("tts:start")?.({ payload: { request_id: "preview-a" } });
      }
      fakes.handlers.get("tts:start")?.({ payload: { request_id: "chat_current" } });
      fakes.finishChatPlayback.mockClear();
      window.dispatchEvent(new CustomEvent("kokoro-tts-stop", { detail: { request_id: "preview-a" } }));
      fakes.handlers.get("tts:start")?.({ payload: { request_id: "preview-a" } });
      await fakes.handlers.get("tts:browser-delegate")?.({ payload: { request_id: "chat_current", text: "Still speaking" } });
      expect(speechQueue).toEqual(["Still speaking"]);
      expect(fakes.cancelTts).toHaveBeenCalledExactlyOnceWith("preview-a");
      expect(fakes.finishChatPlayback).toHaveBeenCalledExactlyOnceWith("preview-a");
      expect(fakes.player.stop).not.toHaveBeenCalled();
    },
  );

  it("stops a preview that owns the player", () => {
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "preview-a" } });
    window.dispatchEvent(new CustomEvent("kokoro-tts-stop", { detail: { request_id: "preview-a" } }));
    expect(fakes.cancelTts).toHaveBeenCalledExactlyOnceWith("preview-a");
    expect(fakes.finishChatPlayback).toHaveBeenCalledExactlyOnceWith("preview-a");
    expect(fakes.player.stop).toHaveBeenCalledOnce();
  });

  it("stops local playback and cancels the matching backend request", async () => {
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "req-stop", text: "Stop me." } });

    await service.stopPlayback("req-stop");

    expect(fakes.player.stop).toHaveBeenCalledOnce();
    expect(fakes.cancelTts).toHaveBeenCalledWith("req-stop");
    expect(fakes.finishChatPlayback).toHaveBeenCalledWith("req-stop");
  });

  it.each(["decode callback", "queued audio rejection", "media startup after synthesis", "browser speech error"])(
    "reports %s for the active chat playback and stops it once", async source => {
      const { emit } = await import("@tauri-apps/api/event");
      const requestId = "chat_failed";
      const error = source === "browser speech error" ? "Browser speech playback failed: audio-hardware" : "Controlled playback failure";
      fakes.handlers.get("tts:start")?.({ payload: { request_id: requestId } });
      if (source === "media startup after synthesis") {
        fakes.pendingMedia = true;
        await fakes.handlers.get("tts:end")?.({ payload: { request_id: requestId, status: "completed" } });
        expect(fakes.finishChatPlayback).not.toHaveBeenCalled();
      }
      if (source === "queued audio rejection") {
        fakes.player.queueAudio.mockRejectedValueOnce(new Error(error));
        fakes.handlers.get("tts:audio")?.({ payload: { request_id: requestId, data: [1, 2, 3] } });
      } else if (source === "browser speech error") {
        fakes.handlers.get("tts:browser-delegate")?.({ payload: { request_id: requestId, text: "Reply" } });
        utterances[0].onerror({ error: "audio-hardware" });
      } else {
        fakes.playbackErrorCallback?.(error);
      }
      await vi.waitFor(() => expect(fakes.finishChatPlayback).toHaveBeenCalledExactlyOnceWith(requestId, error));
      fakes.playbackErrorCallback?.("Second error after stopping");
      expect(emit).toHaveBeenCalledExactlyOnceWith("tts:playback-error", { request_id: requestId, error });
      expect(fakes.cancelTts).toHaveBeenCalledExactlyOnceWith(requestId);
      expect(fakes.player.stop).toHaveBeenCalledOnce();
    },
  );

  it("ignores browser errors delivered after an utterance is replaced", async () => {
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "chat_old" } });
    fakes.handlers.get("tts:browser-delegate")?.({ payload: { request_id: "chat_old", text: "Old reply" } });
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "chat_new" } });
    utterances[0].onerror({ error: "interrupted" });
    expect(fakes.finishChatPlayback).toHaveBeenCalledExactlyOnceWith("chat_old");
    expect(fakes.cancelTts).not.toHaveBeenCalled();
  });

  it.each(["cleanup", "interrupt", "replacement"])("releases playback ownership on %s", async reason => {
    fakes.handlers.get("tts:start")?.({ payload: { request_id: "chat_owned", text: "Playing." } });
    if (reason === "cleanup") service.cleanup();
    else if (reason === "interrupt") { fakes.playStateCallback?.(true); fakes.interrupt.callback?.(); }
    else fakes.handlers.get("tts:start")?.({ payload: { request_id: "chat_replacement", text: "New." } });
    expect(fakes.finishChatPlayback).toHaveBeenCalledWith("chat_owned");
  });
});
