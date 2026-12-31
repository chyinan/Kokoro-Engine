// @vitest-environment jsdom
// pattern: Imperative Shell

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { invoke } from "@tauri-apps/api/core";
import { listen, type EventCallback } from "@tauri-apps/api/event";
import { useVoiceInput } from "./useVoiceInput";
import { deferred } from "../../lib/chat/__tests__/harness";

vi.mock("@tauri-apps/api/core", () => ({
    invoke: vi.fn(async () => undefined),
}));

vi.mock("@tauri-apps/api/event", () => ({
    listen: vi.fn(async () => () => undefined),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("useVoiceInput recovery", () => {
    let container: HTMLDivElement;
    let root: Root;
    let hookState: ReturnType<typeof useVoiceInput> | null;
    let getUserMedia: ReturnType<typeof vi.fn>;

    const onFinal = vi.fn();
    const onPartial = vi.fn();

    function TestHarness(): null {
        hookState = useVoiceInput(onFinal, onPartial);
        return null;
    }

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(listen).mockImplementation(async () => () => {});
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
        hookState = null;
        getUserMedia = vi.fn().mockRejectedValue(new Error("permission denied"));
        Object.defineProperty(navigator, "mediaDevices", {
            configurable: true,
            value: { getUserMedia },
        });
        vi.mocked(invoke).mockResolvedValue(undefined);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        act(() => root.unmount());
        document.body.replaceChildren();
    });

    it("ignores the previous recording's snapshot in a new silent recording", async () => {
        vi.useFakeTimers();
        vi.stubGlobal("__TAURI_INTERNALS__", {});
        const snapshot = deferred<{ text: string; segments: { start: number; end: number; text: string }[] }>();
        const speech = { text: "first", segments: [{ start: 0, end: 1, text: "first" }] };
        let recording = 0;
        vi.mocked(invoke).mockImplementation(async command => {
            if (command === "start_native_mic") { recording++; return true; }
            if (command === "snapshot_audio_stream") return snapshot.promise;
            if (command === "complete_audio_stream") return recording === 1 ? speech : { text: "", segments: [] };
        });

        await act(async () => root.render(createElement(TestHarness)));
        await act(async () => { await hookState?.start(); });
        await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
        expect(invoke).toHaveBeenCalledWith("snapshot_audio_stream", undefined, undefined);
        await act(async () => { await hookState?.stop(); });
        expect(onFinal).toHaveBeenCalledExactlyOnceWith("first");

        await act(async () => { await hookState?.start(); });
        expect(recording).toBe(2);
        // A late result must not prune the next recording's audio either.
        vi.setSystemTime(Date.now() + 26_000);
        await act(async () => { snapshot.resolve(speech); });
        const partial = hookState?.partialText;
        await act(async () => { await hookState?.stop(); });

        expect(onFinal).toHaveBeenCalledExactlyOnceWith("first");
        expect(partial).toBe("");
        expect(onPartial).not.toHaveBeenCalled();
        expect(invoke).not.toHaveBeenCalledWith("prune_audio_buffer", expect.anything(), undefined);
    });

    it("recovers from native device loss without treating zero volume as disconnection", async () => {
        vi.useFakeTimers();
        vi.stubGlobal("__TAURI_INTERNALS__", {});
        const listeners = new Map<string, EventCallback<unknown>>();
        vi.mocked(listen).mockImplementation(async (name, handler) => {
            listeners.set(name, handler as EventCallback<unknown>);
            return () => { listeners.delete(name); };
        });
        const speech = { text: "retained words", segments: [{ start: 0, end: 1, text: "retained words" }] };
        vi.mocked(invoke).mockImplementation(async command => {
            if (command === "start_native_mic") return true;
            if (command === "snapshot_audio_stream" || command === "complete_audio_stream") return speech;
        });
        await act(async () => root.render(createElement(TestHarness)));
        await act(async () => { await hookState?.start(); });
        await act(async () => {
            listeners.get("stt:mic-volume")?.({ event: "stt:mic-volume", id: 0, payload: { volume: 0, rms: 0 } });
            await vi.advanceTimersByTimeAsync(2000);
        });
        expect(hookState?.state).toBe("listening");
        const previousLoss = listeners.get("stt:mic-device-lost");
        await act(async () => {
            previousLoss?.({ event: "stt:mic-device-lost", id: 0, payload: null });
        });
        expect(hookState?.state).toBe("idle");
        expect(hookState?.deviceLost).toBe(true);
        expect(onFinal).toHaveBeenCalledExactlyOnceWith("retained words", true);
        expect(listeners.has("stt:mic-device-lost")).toBe(false);
        await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
        expect(vi.mocked(invoke).mock.calls.filter(([name]) => name === "snapshot_audio_stream")).toHaveLength(1);

        await act(async () => { await hookState?.start(); });
        await act(async () => previousLoss?.({ event: "stt:mic-device-lost", id: 0, payload: null }));
        expect(hookState?.state).toBe("listening");
        expect(hookState?.deviceLost).toBe(false);
        await act(async () => { await hookState?.stop(); });
    });

    it("handles device loss while native startup is pending and stops snapshots before finalization", async () => {
        vi.useFakeTimers();
        vi.stubGlobal("__TAURI_INTERNALS__", {});
        const listeners = new Map<string, EventCallback<unknown>>();
        vi.mocked(listen).mockImplementation(async (name, handler) => {
            listeners.set(name, handler as EventCallback<unknown>);
            return () => { listeners.delete(name); };
        });
        const nativeStart = deferred<boolean>();
        const recognition = deferred<{ text: string; segments: never[] }>();
        vi.mocked(invoke).mockImplementation(async command => {
            if (command === "start_native_mic") return nativeStart.promise;
            if (command === "complete_audio_stream") return recognition.promise;
        });
        await act(async () => root.render(createElement(TestHarness)));
        let starting: Promise<boolean> | undefined;
        await act(async () => { starting = hookState?.start(); });
        expect(invoke).toHaveBeenCalledWith("start_native_mic", expect.anything(), undefined);
        await act(async () => listeners.get("stt:mic-device-lost")?.({ event: "stt:mic-device-lost", id: 0, payload: null }));
        await act(async () => { nativeStart.resolve(true); await starting; });
        expect(hookState?.state).toBe("processing");
        await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
        expect(invoke).not.toHaveBeenCalledWith("snapshot_audio_stream", undefined, undefined);
        await act(async () => recognition.resolve({ text: "finished fragment", segments: [] }));
        expect(hookState?.state).toBe("idle");
        expect(onFinal).toHaveBeenCalledExactlyOnceWith("finished fragment", true);
        expect(vi.mocked(invoke).mock.calls.filter(([name]) => name === "stop_native_mic")).toHaveLength(1);
    });

    it("recovers from a stopped WebRTC input track and preserves the last preview if final recognition fails", async () => {
        vi.useFakeTimers();
        delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
        const track = Object.assign(new EventTarget(), { readyState: "live", stop: vi.fn() });
        const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
        getUserMedia.mockResolvedValue(stream);
        const source = { connect: vi.fn(), disconnect: vi.fn() };
        const processor = { connect: vi.fn(), disconnect: vi.fn() };
        const close = vi.fn(async () => {});
        vi.stubGlobal("AudioContext", class {
            destination = {};
            createMediaStreamSource() { return source; }
            createScriptProcessor() { return processor; }
            close = close;
        });
        const speech = { text: "last preview", segments: [{ start: 0, end: 1, text: "last preview" }] };
        vi.mocked(invoke).mockImplementation(async command => {
            if (command === "snapshot_audio_stream") return speech;
            if (command === "complete_audio_stream") throw new Error("temporarily unavailable");
        });
        await act(async () => root.render(createElement(TestHarness)));
        await act(async () => { await hookState?.start(); await vi.advanceTimersByTimeAsync(2000); });
        expect(hookState?.partialText).toBe("last preview");
        await act(async () => { track.dispatchEvent(new Event("ended")); });
        expect(hookState?.state).toBe("idle");
        expect(hookState?.deviceLost).toBe(true);
        expect(onFinal).toHaveBeenCalledExactlyOnceWith("last preview", true);
        expect(track.stop).toHaveBeenCalledOnce();
        expect(source.disconnect).toHaveBeenCalledOnce();
        expect(processor.disconnect).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledOnce();
        await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
        expect(vi.mocked(invoke).mock.calls.filter(([name]) => name === "snapshot_audio_stream")).toHaveLength(1);
    });

    it("does not feed old web audio callbacks into a restarted capture", async () => {
        const processors: Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; onaudioprocess?: (event: AudioProcessingEvent) => void }> = [];
        getUserMedia.mockImplementation(async () => {
            const track = Object.assign(new EventTarget(), { stop: vi.fn(), readyState: "live" });
            return { getTracks: () => [track], getAudioTracks: () => [track] };
        });
        vi.stubGlobal("AudioContext", class {
            destination = {};
            createMediaStreamSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
            createScriptProcessor() { const proc = { connect: vi.fn(), disconnect: vi.fn() }; processors.push(proc); return proc; }
            async close() {}
        });
        await act(async () => root.render(createElement(TestHarness)));
        await act(async () => { await hookState?.start(); });
        expect(hookState?.state).toBe("listening");
        const oldCallback = processors[0].onaudioprocess!;
        await act(async () => { await hookState?.stop(true); });
        await act(async () => { await hookState?.start(); });
        expect(hookState?.state).toBe("listening");
        expect(processors).toHaveLength(2);
        const event = { inputBuffer: { getChannelData: () => new Float32Array(8).fill(0.1) } } as unknown as AudioProcessingEvent;
        vi.mocked(invoke).mockClear();
        await act(async () => { oldCallback(event); });
        expect(invoke).not.toHaveBeenCalledWith("process_audio_chunk", expect.anything(), undefined);
        await act(async () => { processors[1].onaudioprocess!(event); });
        expect(invoke).toHaveBeenCalledWith("process_audio_chunk", expect.anything(), undefined);
        await act(async () => { await hookState?.stop(true); });
    });

    it("returns to idle after microphone startup fails so the user can retry", async () => {
        await act(async () => {
            root.render(createElement(TestHarness));
        });

        await act(async () => {
            await hookState?.start();
        });

        expect(hookState?.state).toBe("idle");
        expect(getUserMedia).toHaveBeenCalledOnce();
    });

    it("keeps interrupt capture idle when the backend denies admission and accepts a later idle interrupt", async () => {
        vi.stubGlobal("__TAURI_INTERNALS__", {});
        await act(async () => root.render(createElement(TestHarness)));
        const onStarted = vi.fn();
        const options = { autoStopOnSilence: true, voiceInterrupt: { isAllowed: () => true, onStarted } };
        vi.mocked(invoke).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

        await act(async () => { await hookState?.start(options); });
        expect(invoke).toHaveBeenCalledExactlyOnceWith("start_native_mic", { autoStopOnSilence: true, onlyWhenChatIdle: true }, undefined);
        expect(hookState?.state).toBe("idle");
        expect(onStarted).not.toHaveBeenCalled();
        expect(getUserMedia).not.toHaveBeenCalled();

        await act(async () => { await hookState?.start(options); });
        expect(hookState?.state).toBe("listening");
        expect(onStarted).toHaveBeenCalledOnce();
        vi.mocked(invoke).mockImplementation(async (command) => command === "complete_audio_stream"
            ? { text: "", segments: [] } : undefined);
        await act(async () => { await hookState?.stop(); });
    });

    it("stops a delayed native start if auto-send was disabled while it was pending", async () => {
        vi.stubGlobal("__TAURI_INTERNALS__", {});
        await act(async () => root.render(createElement(TestHarness)));
        const nativeStart = deferred<boolean>();
        vi.mocked(invoke).mockReturnValueOnce(nativeStart.promise);
        const onStarted = vi.fn();
        let autoSend = true;
        let starting: Promise<boolean> | undefined;
        await act(async () => {
            starting = hookState?.start({ voiceInterrupt: { isAllowed: () => autoSend, onStarted } });
        });
        expect(invoke).toHaveBeenCalledWith("start_native_mic", expect.objectContaining({ onlyWhenChatIdle: true }), undefined);

        autoSend = false;
        await act(async () => { nativeStart.resolve(true); await starting; });
        expect(invoke).toHaveBeenLastCalledWith("stop_native_mic", undefined, undefined);
        expect(hookState?.state).toBe("idle");
        expect(onStarted).not.toHaveBeenCalled();
        expect(getUserMedia).not.toHaveBeenCalled();
    });
});
