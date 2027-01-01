// @vitest-environment jsdom

import { act, createElement, forwardRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { chatViewFixture as chat } from "../../../lib/chat/view-test-fixture";
import ChatPanel from "../ChatPanel";
import { saveCharacterDraft } from "./chat-draft-layout";

vi.mock("../../../lib/chat/application", async () => ({
    chatApplication: (await import("../../../lib/chat/view-test-fixture")).chatViewFixture,
}));
vi.mock("../../../utils/env", () => ({ isTauriEnvironment: () => true }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn() }));
// Mock framer-motion
vi.mock("framer-motion", () => ({
    motion: {
        div: forwardRef(({ children, className, onClick, ...props }: any, ref: any) => {
            const domProps: any = {};
            for (const [key, value] of Object.entries(props)) {
                if (key.startsWith("data-") || key === "aria-hidden" || key === "role") {
                    domProps[key] = value;
                }
            }
            return createElement("div", { ref, className, onClick, ...domProps }, children);
        }),
        button: forwardRef(({ children, className, onClick, disabled, type, "aria-label": ariaLabel, title }: any, ref: any) => {
            return createElement("button", { ref, className, onClick, disabled, type, "aria-label": ariaLabel, title }, children);
        }),
    },
    AnimatePresence: ({ children }: any) => children,
    useIsPresent: () => true,
}));

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("../../../lib/kokoro-bridge", async original => ({
    ...(await original<typeof import("../../../lib/kokoro-bridge")>()),
    setVisionTextInputFocused: vi.fn(async () => {}),
    recoverChatDraftSubmission: vi.fn(async () => "unsent"),
}));
vi.mock("../../../core/services", () => ({ audioPlayer: { isPlaying: false } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("classic wake to foreground microphone handoff", () => {
    let host: HTMLDivElement;
    let root: Root;
    let releaseWake!: () => void;
    let releaseStart!: () => void;
    let releaseMic!: () => void;
    let rejectWake!: (error: Error) => void;
    let stops: number;
    let mounted: boolean;
    let stopAcknowledged: boolean;
    let nativeManualStartedBeforeWakeStop: boolean;
    let webMic: ReturnType<typeof vi.fn>;
    const empty = { text: "", segments: [] };

    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        vi.spyOn(console, "error").mockImplementation(() => {});
        chat.reset();
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem("kokoro_stt_enabled", "true");
        localStorage.setItem("kokoro_stt_auto_send", "true");
        localStorage.setItem("kokoro_stt_continuous_listening", "true");
        saveCharacterDraft("char-1", "original draft");
        webMic = vi.fn().mockRejectedValue(new Error("Unexpected web microphone"));
        vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: webMic } });
        stopAcknowledged = false;
        nativeManualStartedBeforeWakeStop = false;
        stops = 0; mounted = true;
    });

    async function mount(options: { authority?: Promise<boolean>; lateWake?: boolean; unknownManualRelease?: boolean; lateManual?: boolean; failActiveStop?: boolean; wakeWord?: boolean } = {}) {
        if (options.wakeWord) {
            localStorage.setItem("kokoro_stt_continuous_listening", "false");
            localStorage.setItem("kokoro_wake_word_enabled", "true");
            localStorage.setItem("kokoro_wake_word", "hello");
        }
        let startCount = 0;
        const startWakeGate = new Promise<void>((resolve) => { releaseStart = resolve; });
        const holdFirstWakeStart = options.lateWake;
        const holdManualStartAndFailStop = options.unknownManualRelease;
        const manualGate = new Promise<void>(resolve => {releaseMic = resolve;});
        const stopWakeGate = new Promise<void>((resolve,reject) => {releaseWake = resolve; rejectWake = reject;});
        void stopWakeGate.catch(() => {});
        vi.mocked(invoke).mockImplementation(async command => {
            if (command === "can_start_background_stt") return options.authority ?? true;
            if (command === "start_native_wake_word") {
                stopAcknowledged = false;
                if (++startCount === 1 && holdFirstWakeStart) await startWakeGate;
                return null;
            }
            if (command === "stop_native_wake_word") {
                if (++stops === 1) await stopWakeGate;
                stopAcknowledged = true;
                return null;
            }
            if (command === "start_native_mic") {
                nativeManualStartedBeforeWakeStop = !stopAcknowledged;
                if (holdManualStartAndFailStop || options.lateManual) await manualGate;
                return true;
            }
            if (command === "stop_native_mic" && (holdManualStartAndFailStop || options.failActiveStop)) throw new Error("fixture unknown manual release");
            if (command === "snapshot_audio_stream" || command === "complete_audio_stream") return empty;
            return null;
        });
        host = document.createElement("div");
        document.body.append(host);
        root = createRoot(host);
        await act(async () => root.render(createElement(ChatPanel)));
    }

    afterEach(async () => {
        releaseWake();
        releaseStart();
        releaseMic();
        if (mounted) await act(async () => root.unmount());
        mounted = false;
        host.remove();
        expect(webMic).not.toHaveBeenCalled();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    async function mic(state: "idle" | "listening") {
        const button = host.querySelector<HTMLButtonElement>(`button[aria-label="chat.input.mic.title.${state}"]`)!;
        expect(button).not.toBeNull();
        expect(button.disabled).toBe(false);
        await act(async () => button.click());
    }

    it.each([false, true])("does not start from a stale cached mode while permission is pending or denied (wake=%s)", async wakeWord => {
        let resolve!: (allowed: boolean) => void;
        const authority = new Promise<boolean>(r => { resolve = r; });
        await mount({ wakeWord, authority });
        expect(invoke).toHaveBeenCalledWith("can_start_background_stt", { wakePhrase: wakeWord ? "hello" : null }, undefined);
        const starts = () => vi.mocked(invoke).mock.calls.filter(([k]) => k === "start_native_wake_word" || k === "reserve_web_voice_capture");
        expect(starts()).toHaveLength(0);
        await act(async () => { resolve(false); });
        expect(starts()).toHaveLength(0);
        expect(webMic).not.toHaveBeenCalled();
    });

    it("manual microphone start must wait for active wake capture to stop", async () => {
        await mount();
        const names = () => vi.mocked(invoke).mock.calls.map(([name]) => name);
        expect(names()).toContain("start_native_wake_word");
        await mic("idle");
        const callsBeforeAck = names().filter(name => /native_mic|native_wake_word/.test(name));
        const startedBeforeAck = nativeManualStartedBeforeWakeStop;
        releaseWake();
        await act(async () => { await Promise.resolve(); });
        expect(callsBeforeAck).toContain("stop_native_wake_word");
        expect(callsBeforeAck).not.toContain("start_native_mic");
        expect(startedBeforeAck).toBe(false);
        expect(names()).toContain("start_native_mic");
    });

    const calls = (name: string) => vi.mocked(invoke).mock.calls.filter(([c]) => c === name);
    it("failed stop ACK cannot start manual capture and explicit retry is permitted", async () => {
        await mount();
        await mic("idle");
        rejectWake(new Error("fixture stop failure"));
        await act(async () => {});
        expect(calls("start_native_mic")).toHaveLength(0);
        expect(host.querySelector('[role="alert"]')?.textContent).toContain("chat.input.mic.wake_stop_unconfirmed");
        await mic("idle");
        await act(async () => {});
        expect(calls("start_native_mic")).toHaveLength(1);
        expect(calls("stop_native_wake_word").length).toBeGreaterThanOrEqual(2);
        expect(nativeManualStartedBeforeWakeStop).toBe(false);
    });
    it("role/selection changes while stop is held cannot start the stale request", async () => {
        await mount();
        await mic("idle");
        await act(async () => chat.set({ character_id: "char-2", conversation_id: "conv-2", generation: 2 }));
        releaseWake();
        await act(async () => {});
        expect(calls("start_native_mic")).toHaveLength(0);
    });
    it("unmount while stop is held prevents delayed manual microphone", async () => {
        await mount();
        await mic("idle");
        await act(async () => root.unmount()); mounted = false;
        releaseWake();
        await act(async () => {});
        expect(calls("start_native_mic")).toHaveLength(0);
    });
    it("repeated clicks during transition issue one manual start and wake resumes after final stop", async () => {
        await mount();
        await mic("idle");
        const repeat = host.querySelector<HTMLButtonElement>('button[aria-label="chat.input.mic.title.idle"]');
        if (repeat && !repeat.disabled) await act(async () => repeat.click());
        releaseWake();
        await act(async () => {});
        expect(calls("start_native_mic")).toHaveLength(1);
        expect(calls("stop_native_wake_word")).toHaveLength(1);
        await mic("listening");
        expect(calls("stop_native_mic")).toHaveLength(1);
        expect(calls("start_native_wake_word")).toHaveLength(2);
    });

    it("releases the foreground gate when device loss completes before Listening renders", async () => {
        await mount({ lateManual: true });
        await mic("idle");
        releaseWake();
        await act(async () => {});
        expect(calls("start_native_mic")).toHaveLength(1);
        const deviceLost = vi.mocked(listen).mock.calls.find(([name]) => name === "stt:mic-device-lost")?.[1];
        expect(deviceLost).toBeDefined();
        await act(async () => deviceLost?.({ event: "stt:mic-device-lost", id: 0, payload: null }));
        expect(calls("stop_native_mic")).toHaveLength(0);
        // Both the successful start and cleanup/recognition complete within
        // this act: Listening can be skipped by React batching.
        await act(async () => releaseMic());
        expect(calls("stop_native_mic")).toHaveLength(1);
        expect(host.querySelector('button[aria-label="chat.input.mic.title.idle"]')).not.toBeNull();
        expect(calls("start_native_wake_word")).toHaveLength(2);
        await mic("idle");
        expect(calls("start_native_mic")).toHaveLength(2);
    });

    it("does not resume wake or admit another capture after an unconfirmed foreground stop", async () => {
        await mount({ failActiveStop: true });
        await mic("idle");
        releaseWake();
        await act(async () => {});
        expect(calls("start_native_mic")).toHaveLength(1);
        await mic("listening");
        expect(calls("stop_native_mic")).toHaveLength(1);
        expect(calls("start_native_wake_word")).toHaveLength(1);
        await mic("idle");
        expect(calls("start_native_mic")).toHaveLength(1);
        expect(calls("stop_native_mic")).toHaveLength(1);
    });

    it("voice interrupt uses the same confirmed handoff without bypassing idle-only native admission", async () => {
        await mount();
        const event = "voice-interrupt-stt";
        const handler = vi.mocked(listen).mock.calls.find(([name]) => name === event)?.[1];
        expect(handler).toBeTypeOf("function");
        await act(async () => handler!({ event, id: 1, payload: null }));
        expect(calls("start_native_mic")).toHaveLength(0);
        expect(calls("stop_native_wake_word")).toHaveLength(1);
        releaseWake();
        await act(async () => {});
        expect(calls("start_native_mic")).toHaveLength(1);
        expect(calls("start_native_mic")[0][1]).toMatchObject({onlyWhenChatIdle: true, autoStopOnSilence: true});
        expect(nativeManualStartedBeforeWakeStop).toBe(false);
    });

    it("late pending wake start must settle and be revoked before manual capture", async () => {
        await mount({ lateWake: true });
        expect(calls("start_native_wake_word")).toHaveLength(1);
        await mic("idle");
        releaseWake(); // stop acknowledges before pending start responds
        await act(async () => {});
        expect(calls("start_native_mic")).toHaveLength(0);
        releaseStart();
        await act(async () => {});
        expect(calls("start_native_mic")).toHaveLength(1);
        expect(nativeManualStartedBeforeWakeStop).toBe(false);
        expect(calls("stop_native_wake_word").length).toBeGreaterThanOrEqual(1);
    });

    it("unknown manual release after stale start must not resume wake capture", async () => {
        await mount({ unknownManualRelease: true });
        await mic("idle");
        releaseWake();
        await act(async () => {});
        expect(calls("start_native_mic")).toHaveLength(1);
        await act(async () => chat.set({ character_id: "char-2", conversation_id: "conv-2", generation: 2 }));
        releaseMic();
        await act(async () => {});
        expect(calls("stop_native_mic")).toHaveLength(1);
        expect(calls("start_native_wake_word")).toHaveLength(1);
        expect(host.querySelector('[role="alert"]')?.textContent).toContain("chat.input.mic.capture_stop_unconfirmed");
        await mic("idle"); // explicit click may show restart guidance, must not issue unsafe ownerless stop/start
        expect(calls("stop_native_mic")).toHaveLength(1);
        expect(calls("start_native_mic")).toHaveLength(1);
    });

    it("disabling STT while the handoff waits cannot start a new microphone", async () => {
        await mount();
        await mic("idle");
        localStorage.setItem("kokoro_stt_enabled", "false");
        await act(async () => window.dispatchEvent(new Event("kokoro-stt-settings-changed")));
        releaseWake();
        await act(async () => {});
        expect(calls("start_native_mic")).toHaveLength(0);
        expect(calls("start_native_wake_word")).toHaveLength(1);
    });

    it("disabling interaction while stop is held cannot start manual capture", async () => {
        await mount();
        await mic("idle");
        await act(async () => root.render(createElement(ChatPanel, { interactionDisabled: true })));
        releaseWake();
        await act(async () => {});
        expect(calls("start_native_mic")).toHaveLength(0);
    });

    it("discards a late wake detection after a foreground handoff has begun", async () => {
        await mount();
        const event = "stt:wake-word-detected";
        const handler = vi.mocked(listen).mock.calls.find(([name]) => name === event)?.[1];
        expect(handler).toBeTypeOf("function");
        await mic("idle");
        await act(async () => handler!({ event, id: 1, payload: "stale speech" }));
        releaseWake();
        await act(async () => {});
        expect(calls("start_native_mic")).toHaveLength(1);
        expect(chat.send).not.toHaveBeenCalled();
    });

    it("wake keyword itself starts manual capture only after its stop acknowledgment", async () => {
        await mount({ wakeWord: true });
        const event = "stt:wake-word-detected";
        const handler = vi.mocked(listen).mock.calls.find(([name]) => name === event)?.[1];
        expect(handler).toBeTypeOf("function");
        await act(async () => handler!({ event, id: 1, payload: "hello" }));
        expect(calls("start_native_mic")).toHaveLength(0);
        expect(calls("stop_native_wake_word")).toHaveLength(1);
        releaseWake();
        await act(async () => {});
        expect(calls("start_native_mic")).toHaveLength(1);
        expect(calls("stop_native_wake_word")).toHaveLength(1);
    });
});
