// Web Speech does not expose PCM. Keep timing only, local to the window
// that actually plays the utterance. Boundary events resync long phrases.
let active: SpeechSynthesisUtterance | null = null;
let beat = 0;
const listeners = new Set<() => void>();

export const hasBrowserSpeech = () => active !== null;

export function subscribeBrowserSpeech(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

export function trackBrowserSpeech(utterance: SpeechSynthesisUtterance) {
    active = utterance;
    for (const listener of listeners) listener();
    beat = performance.now();
    utterance.onboundary = () => {
        if (active === utterance) beat = performance.now();
    };
}

export function stopBrowserSpeech(utterance?: SpeechSynthesisUtterance) {
    if (!active || (utterance && active !== utterance)) return;
    active = null;
    for (const listener of listeners) listener();
}

export function browserSpeechPhase() {
    if (!active || !window.speechSynthesis?.speaking || window.speechSynthesis.paused) return null;
    return (performance.now() - beat) * 0.001 * (active.rate || 1);
}
