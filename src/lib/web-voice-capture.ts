import { commands } from "@/lib/generated/ipc";
import { isTauriEnvironment } from "../utils/env";

/** One browser microphone grant. stop() fences the physical tracks immediately,
 * then acknowledges release of only this capture to the application's owner. */
export class WebVoiceReleaseError extends Error {}

export interface WebVoiceCapture {
    readonly stream: MediaStream;
    stop(): Promise<void>;
}

/** Reserve before getUserMedia, including its potentially long permission wait.
 * A stale permission grant is still the responsibility of its original caller.
 * Normal browser-only development uses its former direct capture path. */
export async function openWebVoiceCapture(
    constraints: MediaStreamConstraints,
    current: () => boolean,
): Promise<WebVoiceCapture | null> {
    let token: string | null = null;
    if (isTauriEnvironment()) {
        const granted = await commands.reserveWebVoiceCapture();
        if (typeof granted !== "string" || !/^[1-9]\d{0,19}$/.test(granted)) {
            throw new Error("Microphone reservation was not confirmed");
        }
        token = granted;
    }
    const finish = async (clean: boolean): Promise<void> => {
        try {
            if (token !== null && !await commands.finishWebVoiceCapture(token, clean)) {
                throw new Error("Missing exact capture acknowledgment");
            }
        } catch (error) {
            throw new WebVoiceReleaseError(`Microphone release was not confirmed: ${error instanceof Error ? error.message : String(error)}`);
        }
    };
    if (!current()) {
        await finish(true);
        return null;
    }
    let stream: MediaStream;
    try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (error) {
        await finish(true); // no stream was returned
        throw error;
    }
    let closing: Promise<void> | null = null;
    const capture: WebVoiceCapture = {
        stream,
        stop() {
            if (closing) return closing;
            let clean = true;
            // Attempt every track even if one stop fails.
            try {
                for (const track of stream.getTracks()) {
                    try { track.stop(); } catch { clean = false; }
                }
            } catch { clean = false; }
            closing = finish(clean).then(() => {
                if (!clean) throw new WebVoiceReleaseError("Microphone tracks did not stop cleanly");
            });
            return closing;
        },
    };
    if (!current()) {
        await capture.stop();
        return null;
    }
    return capture;
}
