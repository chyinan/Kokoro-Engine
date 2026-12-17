import { expect, it } from "vitest";
import { readVisemes, visemeAt } from "./speech-visemes";

function wave(list: unknown) {
    const payload = new TextEncoder().encode(JSON.stringify(list));
    const bytes = new Uint8Array(30 + payload.length);
    bytes.set(new TextEncoder().encode("RIFF....WAVEdata"));
    bytes[16] = 1; // Odd-sized chunk plus padding.
    bytes.set(new TextEncoder().encode("KVIS"), 22);
    new DataView(bytes.buffer).setUint32(26, payload.length, true);
    bytes.set(payload, 30);
    return bytes;
}

it("finds the current phoneme in the audio clock, including pauses, overlap and seeks", () => {
    const cues = readVisemes(wave([["PP", 12, 46], ["aa", 50, 63], ["U", 145, 80]]))!;
    expect([0, 12, 49, 50, 113, 151, 225, 35].map(t => visemeAt(cues, t)))
        .toEqual(["sil", "PP", "PP", "aa", "sil", "U", "sil", "PP"]);
});

it("ignores malformed timing without interfering with ordinary WAVs", () => {
    for (const data of [[], [["aa", 0, -1]], [["bad", 0, 4]], [["I", 8, 2], ["aa", 0, 5]]]) {
        expect(readVisemes(wave(data))).toBeUndefined();
    }
    expect(readVisemes(wave([["I", 0, 5]]).subarray(0, 33))).toBeUndefined();
});
