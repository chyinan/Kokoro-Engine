// Web Speech does not expose PCM. Keep timing only, local to the window
// that actually plays the utterance. Boundary events resync long phrases.
let active: SpeechSynthesisUtterance | null = null;
let beat = 0;

export function trackBrowserSpeech(utterance: SpeechSynthesisUtterance) {
    active = utterance;
    beat = performance.now();
    utterance.onboundary = () => {
        if (active === utterance) beat = performance.now();
    };
}

export function stopBrowserSpeech(utterance?: SpeechSynthesisUtterance) {
    if (!utterance || active === utterance) active = null;
}

export function browserSpeechPhase() {
    if (!active || !window.speechSynthesis?.speaking || window.speechSynthesis.paused) return null;
    return (performance.now() - beat) * 0.001 * (active.rate || 1);
}
