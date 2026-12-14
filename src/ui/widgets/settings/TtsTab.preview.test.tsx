// @vitest-environment jsdom
// pattern: Imperative Shell
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { deferred } from "@/lib/chat/__tests__/harness";
import { getLatestTtsRequestId } from "@/lib/kokoro-bridge";
import TtsTab from "./TtsTab";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Test Voice feedback", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(async () => {
        vi.clearAllMocks();
        vi.mocked(invoke).mockResolvedValue(undefined);
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
        await act(async () => root.render(createElement(TtsTab, {
            ttsConfig: null, onTtsConfigChange: vi.fn(), providers: [], voices: [],
            isTtsLoading: false, onRefresh: vi.fn(), ttsEnabled: true, onTtsEnabledChange: vi.fn(),
            ttsProviderId: "browser", onTtsProviderIdChange: vi.fn(), ttsVoice: "", onTtsVoiceChange: vi.fn(),
            ttsSpeed: "1", onTtsSpeedChange: vi.fn(), ttsPitch: "1", onTtsPitchChange: vi.fn(),
        })));
    });
    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    async function click(action: "test" | "stop_test") {
        const button = Array.from(container.querySelectorAll("button"))
            .find(candidate => candidate.textContent === "settings.tts.active_settings." + action);
        await act(async () => { button!.click(); });
    }

    function playbackError(requestId: string) {
        const event = "tts:playback-error";
        const callback = vi.mocked(listen).mock.calls.find(([name]) => name === event)![1];
        act(() => { callback({ event, id: 1, payload: { request_id: requestId, error: "Playback failed" } }); });
    }

    it("only displays playback failures for its current preview", async () => {
        playbackError("chat_turn");
        expect(container.querySelector('[role="alert"]')).toBeNull();
        await click("test");
        const first = getLatestTtsRequestId()!;
        await click("test");
        playbackError(first);
        expect(container.querySelector('[role="alert"]')).toBeNull();
        playbackError(getLatestTtsRequestId()!);
        expect(container.querySelector('[role="alert"]')?.textContent).toBe("Playback failed");
    });

    it.each(["test", "stop_test"] as const)("ignores a late synthesis failure after %s", async action => {
        const first = deferred<void>();
        vi.mocked(invoke).mockReturnValueOnce(first.promise);
        await click("test");
        expect(invoke).toHaveBeenCalledWith("synthesize", expect.anything(), undefined);
        await click(action);
        await act(async () => { first.reject(new Error("Older preview failed")); });
        expect(container.querySelector('[role="alert"]')).toBeNull();
    });

    it("still displays a current synthesis failure", async () => {
        vi.mocked(invoke).mockRejectedValueOnce(new Error("Current preview failed"));
        await click("test");
        expect(container.querySelector('[role="alert"]')?.textContent).toContain("Current preview failed");
    });
});
