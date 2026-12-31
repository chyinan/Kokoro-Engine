// @vitest-environment jsdom

import { act, createElement, forwardRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen, type EventCallback } from "@tauri-apps/api/event";
import { chatViewFixture as chat } from "../../../lib/chat/view-test-fixture";
import ChatPanel from "../ChatPanel";
import { loadSavedCharacterDraft, saveCharacterDraft } from "./chat-draft-layout";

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
                if (key.startsWith("data-") || key === "aria-hidden") {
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
vi.mock("../../hooks/useWakeWord", () => ({ useWakeWord: vi.fn() }));
vi.mock("../../../lib/kokoro-bridge", async original => ({
    ...(await original<typeof import("../../../lib/kokoro-bridge")>()),
    setVisionTextInputFocused: vi.fn(async () => {}),
    recoverChatDraftSubmission: vi.fn(async () => "unsent"),
}));
vi.mock("../../../core/services", () => ({ audioPlayer: { isPlaying: false } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("chat manual dictation draft rollback", () => {
    let host: HTMLDivElement;
    let root: Root;
    let snapshotText: string;
    let finalError: boolean;
    let finalText: string;
    const empty = { text: "", segments: [] };

    beforeEach(async () => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        vi.mocked(listen).mockImplementation(async () => () => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
        chat.reset();
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem("kokoro_stt_enabled", "true");
        localStorage.setItem("kokoro_stt_auto_send", "true");
        saveCharacterDraft("char-1", "original draft");
        snapshotText = "";
        finalError = false;
        finalText = "";
        vi.mocked(invoke).mockImplementation(async command => {
            if (command === "start_native_mic") return true;
            if (command === "snapshot_audio_stream") return { ...empty, text: snapshotText };
            if (command === "complete_audio_stream") {
                if (finalError) throw new Error("recognition temporarily unavailable");
                return { ...empty, text: finalText };
            }
            return null;
        });
        host = document.createElement("div");
        document.body.append(host);
        root = createRoot(host);
        await act(async () => root.render(createElement(ChatPanel)));
    });

    afterEach(async () => {
        await act(async () => root.unmount());
        host.remove();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    const area = () => host.querySelector<HTMLTextAreaElement>("textarea")!;
    async function type(value: string) {
        expect(area().disabled).toBe(false);
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area(), value);
            area().dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(area().value).toBe(value);
    }

    async function mic(state: "idle" | "listening") {
        const button = host.querySelector<HTMLButtonElement>(`button[aria-label="chat.input.mic.title.${state}"]`)!;
        expect(button).not.toBeNull();
        expect(button.disabled).toBe(false);
        await act(async () => button.click());
    }

    async function tick(ms: number) {
        await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    }

    it("releases and discards active dictation when STT is disabled", async () => {
        snapshotText = "tentative words";
        await mic("idle");
        await tick(2000);
        expect(area().value).toBe("original draft tentative words");
        localStorage.setItem("kokoro_stt_enabled", "false");
        await act(async () => window.dispatchEvent(new Event("kokoro-stt-settings-changed")));
        expect(host.querySelector('button[aria-label^="chat.input.mic.title."]')).toBeNull();
        expect(invoke).toHaveBeenCalledWith("stop_native_mic", undefined, undefined);
        expect(vi.mocked(invoke).mock.calls.filter(([name]) => name === "discard_audio_stream")).toHaveLength(2);
        await tick(6000);
        expect(vi.mocked(invoke).mock.calls.filter(([name]) => name === "snapshot_audio_stream")).toHaveLength(1);
        expect(invoke).not.toHaveBeenCalledWith("complete_audio_stream", undefined, undefined);
        expect(area().value).toBe("original draft");
        expect(chat.send).not.toHaveBeenCalled();
    });

    it("releases a microphone whose pending start succeeds after STT is disabled", async () => {
        let resolveStart!: (value: boolean) => void;
        const start = new Promise<boolean>(resolve => { resolveStart = resolve; });
        vi.mocked(invoke).mockImplementation(async name => name === "start_native_mic" ? start : null);
        await mic("idle");
        localStorage.setItem("kokoro_stt_enabled", "false");
        await act(async () => window.dispatchEvent(new Event("kokoro-stt-settings-changed")));
        await act(async () => resolveStart(true));
        expect(invoke).toHaveBeenCalledWith("stop_native_mic", undefined, undefined);
        expect(invoke).not.toHaveBeenCalledWith("complete_audio_stream", undefined, undefined);
        expect(chat.send).not.toHaveBeenCalled();
    });

    it("ignores a completed recognition if STT was disabled while it was in flight", async () => {
        let finish!: (result: { text: string; segments: [] }) => void;
        const final = new Promise<{ text: string; segments: [] }>(resolve => { finish = resolve; });
        vi.mocked(invoke).mockImplementation(async name => {
            if (name === "start_native_mic") return true;
            if (name === "complete_audio_stream") return final;
            return null;
        });
        await mic("idle"); await mic("listening");
        expect(invoke).toHaveBeenCalledWith("complete_audio_stream", undefined, undefined);
        localStorage.setItem("kokoro_stt_enabled", "false");
        await act(async () => window.dispatchEvent(new Event("kokoro-stt-settings-changed")));
        await act(async () => finish({ text: "late recognition", segments: [] }));
        expect(chat.send).not.toHaveBeenCalled();
        expect(area().value).toBe("original draft");
    });

    it("replaces its unchanged provisional preview with the final dictation", async () => {
        localStorage.setItem("kokoro_stt_auto_send", "false");
        await act(async () => window.dispatchEvent(new Event("kokoro-stt-settings-changed")));
        snapshotText = "Meet me";
        finalText = "Meet me at six.";
        await mic("idle"); await tick(2000);
        expect(area().value).toBe("original draft Meet me");
        await mic("listening"); await tick(350);
        expect(area().value).toBe("original draft Meet me at six.");
        expect(loadSavedCharacterDraft("char-1")).toBe("original draft Meet me at six.");
        expect(chat.send).not.toHaveBeenCalled();
    });

    it("does not auto-send obsolete text edited while recording", async () => {
        await type("Use 150 apples");
        finalText = "for the recipe";
        await mic("idle"); await type("Use 15 apples");
        await mic("listening"); await tick(350);
        expect(chat.send).not.toHaveBeenCalled();
        expect(area().value).toBe("Use 15 apples for the recipe");
    });

    it("keeps captured words as a draft instead of auto-sending after microphone disconnection", async () => {
        const listeners = new Map<string, EventCallback<unknown>>();
        vi.mocked(listen).mockImplementation(async (name, handler) => {
            listeners.set(name, handler as EventCallback<unknown>);
            return () => { listeners.delete(name); };
        });
        vi.mocked(invoke).mockImplementation(async command => {
            if (command === "start_native_mic") return true;
            if (command === "snapshot_audio_stream" || command === "complete_audio_stream")
                return { text: "retained words", segments: [{ start: 0, end: 1, text: "retained words" }] };
            return null;
        });
        await mic("idle");
        await tick(2000);
        expect(area().value).toBe("original draft retained words");
        await type("newer work");
        await act(async () => {
            listeners.get("stt:mic-device-lost")?.({ event: "stt:mic-device-lost", id: 0, payload: null });
        });
        expect(area().value).toBe("newer work retained words");
        expect(loadSavedCharacterDraft("char-1")).toBe("newer work retained words");
        expect(chat.send).not.toHaveBeenCalled();
        expect(host.querySelector('button[aria-label="chat.input.mic.title.idle"]')).not.toBeNull();
        expect(host.querySelector('[role="alert"]')?.textContent).toContain("chat.input.mic.device_lost");
    });

    it.each(["new work typed while recording", ""])("keeps the user's newer input (%j) after silent capture", async value => {
        await mic("idle");
        await type(value);
        await mic("listening");
        await tick(350);
        expect(invoke).toHaveBeenCalledWith("complete_audio_stream", undefined, undefined);
        expect(area().value).toBe(value);
        expect(loadSavedCharacterDraft("char-1")).toBe(value);
        expect(chat.send).not.toHaveBeenCalled();
    });

    it("restores the original draft if only a provisional preview was shown", async () => {
        snapshotText = "tentative words";
        await mic("idle");
        await tick(2000);
        expect(area().value).toBe("original draft tentative words");
        await mic("listening");
        await tick(350);
        expect(area().value).toBe("original draft");
        expect(loadSavedCharacterDraft("char-1")).toBe("original draft");
        expect(chat.send).not.toHaveBeenCalled();
    });

    it("leaves edits to the preview intact through another snapshot and a rejected final result", async () => {
        snapshotText = "tentative words";
        await mic("idle");
        await tick(2000);
        expect(area().value).toBe("original draft tentative words");
        await type("keep this revision");
        snapshotText = "a later guess";
        await tick(2000);
        const beforeStop = area().value;
        finalError = true;
        await mic("listening");
        await tick(350);
        expect(beforeStop).toBe("keep this revision");
        expect(area().value).toBe("keep this revision");
        expect(loadSavedCharacterDraft("char-1")).toBe("keep this revision");
        expect(chat.send).not.toHaveBeenCalled();
    });

    it("does not overwrite a newer saved draft after changing characters before stop completes", async () => {
        await mic("idle");
        await type("keep the first character's edit");
        await act(async () => chat.set({ character_id: "char-2", conversation_id: "conv-2", generation: 2 }));
        expect(area().value).toBe("");
        await mic("listening");
        await tick(350);
        expect(loadSavedCharacterDraft("char-1")).toBe("keep the first character's edit");
        expect(area().value).toBe("");
        expect(chat.send).not.toHaveBeenCalled();
    });

    it("removes only a matching provisional preview from the old character's stored draft", async () => {
        snapshotText = "tentative words";
        await mic("idle");
        await tick(2000);
        expect(area().value).toBe("original draft tentative words");
        await act(async () => chat.set({ character_id: "char-2", conversation_id: "conv-2", generation: 2 }));
        expect(loadSavedCharacterDraft("char-1")).toBe("original draft tentative words");
        await mic("listening");
        expect(loadSavedCharacterDraft("char-1")).toBe("original draft");
        expect(area().value).toBe("");
    });
});
