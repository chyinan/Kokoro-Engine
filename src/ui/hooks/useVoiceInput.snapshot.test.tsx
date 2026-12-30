// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commands, type TranscriptionResult_Serialize } from "@/lib/generated/ipc";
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

function Harness() {
    voice = useVoiceInput(final, partial);
    return null;
}
const transcript = (text: string, end: number): TranscriptionResult_Serialize => ({
    text, segments: [{ start: 0, end, text, confidence: null }],
});

beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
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
