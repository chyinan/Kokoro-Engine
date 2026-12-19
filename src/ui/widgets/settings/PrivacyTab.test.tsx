// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { SttConfig, VisionConfig } from "@/lib/kokoro-bridge";
import PrivacyTab from "./PrivacyTab";
import { openExternalUrl } from "./AboutTab";

vi.mock("./AboutTab", () => ({ openExternalUrl: vi.fn() }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

it("edits the existing drafts and opens only fixed destinations on request", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    const changeVision = vi.fn();
    const changeSpeech = vi.fn();
    const navigate = vi.fn();
    const vision = { camera_enabled: true, vlm_enabled: true } as VisionConfig;
    const stt = { wake_word_enabled: false, continuous_listening: true } as SttConfig;
    try {
        await act(async () => root.render(<PrivacyTab
            navigate={navigate}
            vision={{ initialConfig: vision, onConfigChange: changeVision }}
            speech={{ sttConfig: stt, onSttConfigChange: changeSpeech, voiceInterrupt: false, onVoiceInterruptChange: vi.fn() }}
        />));
        const switches = host.querySelectorAll('[role="switch"]');
        expect(switches).toHaveLength(6);
        const camera = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="settings.vision.camera.enable.label"]')!;
        const listening = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="settings.stt.continuous_listening.title"]')!;
        expect(camera.getAttribute("aria-checked")).toBe("true");
        expect(listening.getAttribute("aria-checked")).toBe("true");
        await act(async () => { camera.click(); listening.click(); });
        expect(changeVision).toHaveBeenCalledWith({ ...vision, camera_enabled: false });
        expect(changeSpeech).toHaveBeenCalledWith({ ...stt, continuous_listening: false });
        expect(openExternalUrl).not.toHaveBeenCalled();
        for (const button of host.querySelectorAll<HTMLButtonElement>('button:not([role="switch"])')) button.click();
        expect(navigate).toHaveBeenCalledWith("api");
        expect(vi.mocked(openExternalUrl).mock.calls).toEqual([
            ["https://help.steampowered.com/"],
            ["https://github.com/chyinan/Kokoro-Engine/issues/new"],
        ]);
    } finally {
        act(() => root.unmount());
        vi.unstubAllGlobals();
    }
});
