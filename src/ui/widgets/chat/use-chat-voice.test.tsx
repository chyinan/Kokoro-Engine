// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { APP_SETTING_KEYS, writeBooleanSetting } from "@/lib/app-settings";
import { useChatVoice } from "./use-chat-voice";
import { useCharacterChatDraft } from "./use-character-draft";
import { loadSavedCharacterDraft, saveCharacterDraft } from "./chat-draft-layout";

const wake = vi.hoisted(() => ({
    current: undefined as ((text?: string) => void) | undefined,
}));
vi.mock("../../hooks", () => ({
    VoiceState: { Idle: "idle", Listening: "listening" },
    useVoiceInput: () => ({ state: "idle", volume: 0, partialText: "", start: vi.fn(), stop: vi.fn() }),
    useWakeWord: (options: { enabled: boolean; mode: string; onWakeWordDetected: (text?: string) => void }) => {
        wake.current = options.enabled && options.mode === "speech" ? options.onWakeWordDetected : undefined;
    },
}));
vi.mock("@/lib/chat/application", () => ({
    chatApplication: { getSnapshot: () => ({ busy: false }) },
}));
vi.mock("@/lib/event-subscriptions", () => ({
    createEventSubscriptions: () => ({ listen: vi.fn(), dispose: vi.fn() }),
}));
vi.mock("@/lib/generated/ipc", () => ({
    events: { voiceInterruptStt: { listen: vi.fn() } },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const charId = "kokoro";
const submission = { current: false };
const send = vi.fn(async (_text: string) => {});
function Composer() {
    const draft = useCharacterChatDraft(charId);
    useChatVoice({
        view: { character_id: charId, conversation_id: "session", generation: 1 } as Parameters<typeof useChatVoice>[0]["view"],
        draft, interactionDisabled: false, recoveringDraft: false, submittingRef: submission,
        sendDraft: send, reportError: vi.fn(),
    });
    return <textarea value={draft.input} readOnly />;
}

let root: ReturnType<typeof createRoot>;
let host: HTMLElement;
beforeEach(() => {
    localStorage.clear();
    send.mockClear();
    host = document.createElement("div");
    root = createRoot(host);
    writeBooleanSetting(APP_SETTING_KEYS.sttEnabled, true);
    writeBooleanSetting(APP_SETTING_KEYS.sttContinuousListening, true);
    writeBooleanSetting(APP_SETTING_KEYS.sttAutoSend, false);
});
afterEach(() => { act(() => root.unmount()); });

it.each([
    ["hello", "Please translate hello to Japanese"],
    ["with examples", "Please translate hello to Japanese with examples"],
])("does not replace a typed continuous-listening draft on transcription %s", async (transcript, expected) => {
    saveCharacterDraft(charId, "Please translate hello to Japanese");
    await act(async () => root.render(<Composer />));
    expect(host.querySelector("textarea")?.value).toBe("Please translate hello to Japanese");
    expect(wake.current).toBeTypeOf("function");
    await act(async () => wake.current?.(transcript));
    expect(host.querySelector("textarea")?.value).toBe(expected);
    expect(loadSavedCharacterDraft(charId)).toBe(expected);
    expect(send).not.toHaveBeenCalled();
});
it("does not auto-send continuous speech over an existing unsent draft", async () => {
    writeBooleanSetting(APP_SETTING_KEYS.sttAutoSend, true);
    saveCharacterDraft(charId, "Existing unsent work");
    await act(async () => root.render(<Composer />));
    await act(async () => wake.current?.("more speech"));
    expect(send).not.toHaveBeenCalled();
    expect(host.querySelector("textarea")?.value).toBe("Existing unsent work more speech");
    expect(loadSavedCharacterDraft(charId)).toBe("Existing unsent work more speech");
});
