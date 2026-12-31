// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commands, events, type TranscriptionResult_Serialize } from "@/lib/generated/ipc";
import { deferred } from "@/lib/chat/__tests__/harness";
import { useVoiceInput, VoiceState } from "./useVoiceInput";

vi.mock("@/lib/generated/ipc", () => ({
    commands: {
        discardAudioStream: vi.fn(),
        snapshotAudioStream: vi.fn(),
        stopNativeMic: vi.fn(),
        completeAudioStream: vi.fn(),
        pruneAudioBuffer: vi.fn(),
    },
    events: {
        sttMicVolume: { listen: vi.fn(async () => vi.fn()) },
        sttMicAutoStop: { listen: vi.fn(async () => vi.fn()) },
        sttMicDeviceLost: { listen: vi.fn(async () => vi.fn()) },
    },
}));
vi.mock("../../utils/env", () => ({ isTauriEnvironment: () => true }));
vi.mock("../../lib/kokoro-bridge", () => ({ startNativeMic: vi.fn(async () => true) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const final = vi.fn<(text: string) => void>();
const partial = vi.fn<(text: string) => void>();
let root: Root;
let host: HTMLDivElement;
let voice: ReturnType<typeof useVoiceInput>;
let enabled = true;

function Harness() {
    voice = useVoiceInput(final, partial, enabled);
    return null;
}
const transcript = (text: string, end: number): TranscriptionResult_Serialize => ({
    text, segments: [{ start: 0, end, text, confidence: null }],
});

beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    enabled = true;
    vi.mocked(commands.discardAudioStream).mockResolvedValue(null);
    vi.mocked(commands.stopNativeMic).mockResolvedValue(null);
    vi.mocked(commands.completeAudioStream).mockResolvedValue({ text: "", segments: [] });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
});

afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

const start = () => act(async () => voice.start());
const stop = () => act(async () => voice.stop());
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it("does not replace the newest manual dictation preview with a late older snapshot", async () => {
    const earlier = deferred<TranscriptionResult_Serialize>();
    const later = deferred<TranscriptionResult_Serialize>();
    vi.mocked(commands.snapshotAudioStream).mockReturnValueOnce(earlier.promise).mockReturnValueOnce(later.promise);
    await act(async () => root.render(<Harness />));
    await start();
    await advance(4000);
    expect(commands.snapshotAudioStream).toHaveBeenCalledTimes(2);
    await act(async () => later.resolve(transcript("Hello world", 3)));
    expect(voice.partialText).toBe("Hello world");
    // Move past the prune threshold without scheduling another snapshot.
    vi.setSystemTime(Date.now() + 26_000);
    await act(async () => earlier.resolve(transcript("Hello", 1)));
    expect(voice.partialText).toBe("Hello world");
    expect(partial).toHaveBeenCalledExactlyOnceWith("Hello world");
    expect(commands.pruneAudioBuffer).not.toHaveBeenCalled();

    // The controlled final response has no new segments, so it uses the merge history.
    await stop();
    expect(final).toHaveBeenCalledExactlyOnceWith("Hello world");
    expect(voice.state).toBe(VoiceState.Idle);
});

it("can still show an earlier successful snapshot when a newer request fails", async () => {
    const earlier = deferred<TranscriptionResult_Serialize>();
    const later = deferred<TranscriptionResult_Serialize>();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(commands.snapshotAudioStream).mockReturnValueOnce(earlier.promise).mockReturnValueOnce(later.promise);
    await act(async () => root.render(<Harness />));
    await start();
    await advance(4000);
    await act(async () => later.reject(new Error("Transcriber temporarily unavailable")));
    await act(async () => earlier.resolve(transcript("Hello", 1)));
    expect(voice.partialText).toBe("Hello");
    expect(partial).toHaveBeenCalledExactlyOnceWith("Hello");
    await stop();
});

it("keeps an earlier useful result when the newer snapshot has no transcript", async () => {
    const earlier = deferred<TranscriptionResult_Serialize>();
    const later = deferred<TranscriptionResult_Serialize>();
    vi.mocked(commands.snapshotAudioStream).mockReturnValueOnce(earlier.promise).mockReturnValueOnce(later.promise);
    await act(async () => root.render(<Harness />));
    await start();
    await advance(4000);
    await act(async () => later.resolve({ text: " ", segments: [] }));
    expect(partial).not.toHaveBeenCalled();
    await act(async () => earlier.resolve(transcript("Hello", 1)));
    expect(voice.partialText).toBe("Hello");
    expect(partial).toHaveBeenCalledExactlyOnceWith("Hello");
    await stop();
});

it("does not apply a late snapshot from a stopped recording to the next recording", async () => {
    const earlier = deferred<TranscriptionResult_Serialize>();
    const later = deferred<TranscriptionResult_Serialize>();
    vi.mocked(commands.snapshotAudioStream).mockReturnValueOnce(earlier.promise).mockReturnValueOnce(later.promise);
    await act(async () => root.render(<Harness />));
    await start();
    await advance(2000);
    await stop();
    await start();
    await advance(2000);
    await act(async () => later.resolve(transcript("New recording", 1)));
    await act(async () => earlier.resolve(transcript("Previous recording", 1)));
    expect(voice.partialText).toBe("New recording");
    expect(partial).toHaveBeenCalledExactlyOnceWith("New recording");
    await stop();
});

it.each([true, false])("keeps the committed prefix and newly recorded speech (segments=%s)", async hasSegments => {
    let now = 0, offset = 0;
    const markers = [[10, "Start"], [23, "middle"], [26.5, "end"]] as const;
    const oldSnapshots: Array<ReturnType<typeof deferred<TranscriptionResult_Serialize>>> = [];
    const commit = deferred<void>();
    const result = (end: number): TranscriptionResult_Serialize => {
        const captured = markers.filter(([start]) => start >= offset && start < end);
        return {
            text: captured.map(([, text]) => text).join(" "),
            segments: hasSegments ? captured.map(([start, text]) => ({
                start, end: start + 0.2, text, confidence: null,
            })) : [],
        };
    };
    vi.mocked(commands.snapshotAudioStream).mockImplementation(() => {
        const request = deferred<TranscriptionResult_Serialize>();
        oldSnapshots.push(request);
        return request.promise;
    });
    vi.mocked(commands.pruneAudioBuffer).mockImplementation(async () => {
        const through = now - 1;
        const captured = result(through);
        await commit.promise;
        offset = through;
        return captured;
    });
    vi.mocked(commands.completeAudioStream).mockImplementation(async () => result(now));
    await act(async () => root.render(<Harness />));
    await start();
    for (let t = 2; t <= 26; t += 2) {
        now = t;
        await advance(2000);
    }
    // An earlier snapshot arriving at t=26 contained only the first word.
    await act(async () => oldSnapshots[9].resolve({
        text: "Start", segments: hasSegments ? [{ start: 10, end: 10.2, text: "Start", confidence: null }] : [],
    }));
    expect(commands.pruneAudioBuffer).toHaveBeenCalledTimes(1);
    now = 27;
    await act(async () => commit.resolve());
    await stop();
    expect(final).toHaveBeenCalledExactlyOnceWith("Start middle end");
});

it("uses the full transcribed text instead of concatenating trimmed tokens", async () => {
    const recognition = { text: "Good morning", segments: [
        { start: 0, end: 1, text: "Good", confidence: null },
        { start: 1, end: 2, text: "morning", confidence: null },
    ] };
    vi.mocked(commands.snapshotAudioStream).mockResolvedValue(recognition);
    vi.mocked(commands.completeAudioStream).mockResolvedValue(recognition);
    await act(async () => root.render(<Harness />));
    await start(); await advance(2000);
    expect(voice.partialText).toBe("Good morning");
    await stop();
    expect(final).toHaveBeenCalledExactlyOnceWith("Good morning");
});

it("waits for a committing window when stop is clicked and preserves it on final failure", async () => {
    const commit = deferred<TranscriptionResult_Serialize>();
    vi.mocked(commands.snapshotAudioStream).mockResolvedValue({ text: "", segments: [] });
    vi.mocked(commands.pruneAudioBuffer).mockReturnValue(commit.promise);
    vi.mocked(commands.completeAudioStream).mockRejectedValue(new Error("Temporarily unavailable"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await act(async () => root.render(<Harness />));
    await start(); await advance(26_000);
    let stopping: Promise<void>;
    await act(async () => { stopping = voice.stop(); });
    expect(commands.completeAudioStream).not.toHaveBeenCalled();
    await act(async () => { commit.resolve({ text: "已完成的前半段", segments: [] }); await stopping; });
    expect(final).toHaveBeenCalledExactlyOnceWith("已完成的前半段", true);
});

it.each([
    ["你好", "世界", "你好世界"],
    ["こん", "にちは", "こんにちは"],
    ["Hello", "world", "Hello world"],
    ["Доброе", "утро", "Доброе утро"],
    ["Привет!", "Мир", "Привет! Мир"],
])("joins adjacent complete windows without imposing English spaces on every language", async (prefix, tail, expected) => {
    vi.mocked(commands.snapshotAudioStream).mockResolvedValue({ text: prefix, segments: [] });
    vi.mocked(commands.pruneAudioBuffer).mockResolvedValue({ text: prefix, segments: [] });
    vi.mocked(commands.completeAudioStream).mockResolvedValue({ text: tail, segments: [] });
    await act(async () => root.render(<Harness />));
    await start(); await advance(26_000); await stop();
    expect(final).toHaveBeenCalledExactlyOnceWith(expected);
});

it.each(["empty", "failed"] as const)("retains a text-only preview after a device fault and %s final recognition", async (finish) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const payload = { text: "text-only preview", segments: [] };
    vi.mocked(commands.snapshotAudioStream).mockResolvedValue(payload);
    if (finish === "failed") vi.mocked(commands.completeAudioStream).mockRejectedValue(new Error("offline"));
    else vi.mocked(commands.completeAudioStream).mockResolvedValue({ text: "", segments: [] });
    await act(async () => root.render(<Harness />));
    await start(); await advance(2000);
    expect(voice.partialText).toBe(payload.text);
    const handler = vi.mocked(events.sttMicDeviceLost.listen).mock.calls[0][0];
    await act(async () => handler({ event: "stt:mic-device-lost", id: 0, payload: null }));
    expect(voice.state).toBe(VoiceState.Idle);
    expect(final).toHaveBeenCalledExactlyOnceWith(payload.text, true);
});

it("discards a pending committed-window request on disable, respecting the new recording", async () => {
    const commit = deferred<TranscriptionResult_Serialize>();
    vi.mocked(commands.snapshotAudioStream).mockResolvedValue({ text: "", segments: [] });
    vi.mocked(commands.pruneAudioBuffer).mockReturnValueOnce(commit.promise);
    await act(async () => root.render(<Harness />));
    await start(); await advance(26_000);
    expect(commands.pruneAudioBuffer).toHaveBeenCalledTimes(1);
    enabled = false;
    await act(async () => root.render(<Harness />));
    expect(voice.state).toBe(VoiceState.Idle);
    expect(commands.discardAudioStream).toHaveBeenCalledTimes(2);
    expect(commands.completeAudioStream).not.toHaveBeenCalled();
    enabled = true;
    await act(async () => root.render(<Harness />));
    await start();
    await act(async () => commit.resolve({ text: "abandoned recording", segments: [] }));
    await stop();
    expect(final).not.toHaveBeenCalled();
});
