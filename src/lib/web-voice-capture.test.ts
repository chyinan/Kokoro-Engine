import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "@/lib/chat/__tests__/harness";
import { openWebVoiceCapture, WebVoiceReleaseError } from "./web-voice-capture";

const owner = vi.hoisted(() => ({ reserve: vi.fn(), finish: vi.fn() }));
vi.mock("@/lib/generated/ipc", () => ({ commands: {
    reserveWebVoiceCapture: owner.reserve,
    finishWebVoiceCapture: owner.finish,
} }));

describe("browser microphone native media admission", () => {
    let getUserMedia: ReturnType<typeof vi.fn>;
    const stop = vi.fn();
    const stream = { getTracks: () => [{ stop }] } as unknown as MediaStream;
    beforeEach(() => {
        vi.resetAllMocks();
        owner.reserve.mockResolvedValue("11");
        owner.finish.mockResolvedValue(true);
        getUserMedia = vi.fn().mockResolvedValue(stream);
        vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
        vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    it.each([undefined, null, "", "invalid", false])("fails closed on missing/malformed native reservation %s", async invalid => {
        owner.reserve.mockResolvedValueOnce(invalid);
        await expect(openWebVoiceCapture({ audio: true }, () => true)).rejects.toThrow("reservation");
        expect(getUserMedia).not.toHaveBeenCalled();
    });

    it("cancels a pending admission before prompting for device permission", async () => {
        const grant = deferred<string>();
        owner.reserve.mockReturnValueOnce(grant.promise);
        let current = true;
        const pending = openWebVoiceCapture({ audio: true }, () => current);
        current = false;
        grant.resolve("12");
        expect(await pending).toBeNull();
        expect(getUserMedia).not.toHaveBeenCalled();
        expect(owner.finish).toHaveBeenCalledExactlyOnceWith("12", true);
    });

    it("stops local tracks immediately, waits for exact ACK, and repeats no release", async () => {
        const receipt = deferred<boolean>();
        owner.finish.mockReturnValue(receipt.promise);
        const capture = (await openWebVoiceCapture({ audio: true }, () => true))!;
        const closing = capture.stop();
        expect(stop).toHaveBeenCalledOnce();
        expect(owner.finish).toHaveBeenCalledExactlyOnceWith("11", true);
        expect(stop.mock.invocationCallOrder[0]).toBeLessThan(owner.finish.mock.invocationCallOrder[0]);
        expect(capture.stop()).toBe(closing);
        let acknowledged = false;
        void closing.then(() => { acknowledged = true; });
        await Promise.resolve();
        expect(acknowledged).toBe(false);
        receipt.resolve(true);
        await closing;
        expect(acknowledged).toBe(true);
        expect(owner.finish).toHaveBeenCalledOnce();
    });

    it("an invalid acknowledgment never masquerades as successful release", async () => {
        owner.finish.mockResolvedValueOnce(false);
        const capture = (await openWebVoiceCapture({ audio: true }, () => true))!;
        await expect(capture.stop()).rejects.toBeInstanceOf(WebVoiceReleaseError);
        expect(stop).toHaveBeenCalledOnce();
    });

    it("tries all tracks and records uncertain local cleanup rather than acknowledging clean", async () => {
        const first = vi.fn(() => { throw new Error("failed stop"); });
        const second = vi.fn();
        getUserMedia.mockResolvedValueOnce({ getTracks: () => [{ stop: first }, { stop: second }] });
        const capture = (await openWebVoiceCapture({ audio: true }, () => true))!;
        await expect(capture.stop()).rejects.toBeInstanceOf(WebVoiceReleaseError);
        expect(first).toHaveBeenCalledOnce();
        expect(second).toHaveBeenCalledOnce();
        expect(owner.finish).toHaveBeenCalledExactlyOnceWith("11", false);
    });
});
