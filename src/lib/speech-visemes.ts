// HeadAudio's classifier order differs from the common Oculus numeric order.
export const visemes = ["aa", "E", "I", "O", "U", "PP", "SS", "TH", "DD", "FF", "kk", "nn", "RR", "CH", "sil"] as const;
export type Viseme = typeof visemes[number];
type Cue = [Viseme, number, number];

export function readVisemes(bytes: Uint8Array): Cue[] | undefined {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let pos = 12; pos + 8 <= bytes.length;) {
        const size = view.getUint32(pos + 4, true);
        const end = pos + 8 + size;
        if (end > bytes.length) return;
        if (view.getUint32(pos) === 0x4b564953) { // KVIS
            if (size > 256 * 1024) return;
            try {
                const list = JSON.parse(new TextDecoder().decode(bytes.subarray(pos + 8, end)));
                if (!Array.isArray(list) || !list.length || list.length > 4096) return;
                let previous = 0;
                for (const cue of list) {
                    if (!Array.isArray(cue) || cue.length !== 3 || !visemes.includes(cue[0])
                        || !Number.isFinite(cue[1]) || !Number.isFinite(cue[2])
                        || cue[1] < previous || cue[2] <= 0 || cue[1] + cue[2] > 600000) return;
                    previous = cue[1];
                }
                return list;
            } catch { return; }
        }
        pos = end + (size & 1);
    }
}

export function visemeAt(cues: Cue[], ms: number): Viseme {
    let lo = 0, hi = cues.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (cues[mid][1] <= ms) lo = mid + 1;
        else hi = mid;
    }
    const cue = cues[lo - 1];
    return cue && ms < cue[1] + cue[2] ? cue[0] : "sil";
}
