import { useEffect, useState, useSyncExternalStore } from "react";
import { audioPlayer } from "@/core/services";
import { hasBrowserSpeech, subscribeBrowserSpeech } from "@/core/services/browser-speech-timing";

const idleDelay = 20_000;
const idleFps = 30;

function subscribePlayback(notify: () => void) {
  const stopAudio = audioPlayer.onPlayStateChange(notify);
  const stopBrowser = subscribeBrowserSpeech(notify);
  return () => { stopAudio(); stopBrowser(); };
}

const playing = () => audioPlayer.isPlaying || hasBrowserSpeech();

export function useSpeechPlayback() {
  return useSyncExternalStore(subscribePlayback, playing);
}

export function useIdleFrameLimit(configured: number) {
  const speaking = useSpeechPlayback();
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    setIdle(false);
    if (configured <= idleFps || speaking) return;
    let timer: number | undefined;
    let lastActivity = performance.now();
    const check = () => {
      const remaining = idleDelay - (performance.now() - lastActivity);
      if (remaining > 0) {
        timer = window.setTimeout(check, remaining);
      } else {
        timer = undefined;
        setIdle(true);
      }
    };
    // Pointer motion updates a timestamp without creating timers on every event.
    const wake = () => {
      lastActivity = performance.now();
      if (timer !== undefined) return;
      setIdle(false);
      timer = window.setTimeout(check, idleDelay);
    };
    const events = ["pointermove", "pointerdown", "keydown", "wheel", "focus"] as const;
    // Avatar positioning consumes its drag events, but the motion still counts as activity.
    for (const event of events) window.addEventListener(event, wake, { capture: event === "pointermove", passive: true });
    wake();
    return () => {
      window.clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, wake, event === "pointermove");
    };
  }, [configured, speaking]);
  return idle && !speaking && configured > idleFps ? idleFps : configured;
}
