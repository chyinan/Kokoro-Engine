import { useSyncExternalStore } from "react";
import { chatApplication } from "@/lib/chat/application";

// Only coalesce paints. Audio, tools and other service subscribers still receive every event.
function subscribeToView(notify: () => void) {
  let previous = chatApplication.getSnapshot();
  let frame: number | undefined;
  const unsubscribe = chatApplication.subscribe(() => {
    const view = chatApplication.getSnapshot();
    const streamUpdate = previous.messages === view.messages && previous.busy && view.busy
      && previous.character_id === view.character_id && previous.conversation_id === view.conversation_id
      && previous.generation === view.generation && previous.turns.length === view.turns.length
      && view.turns.every((turn, index) => turn === previous.turns[index] ||
        (turn.status === "streaming" && previous.turns[index]?.status === "streaming"
          && !turn.tools.length && !previous.turns[index].tools.length
          && turn.text.length > previous.turns[index].text.length
          && turn.text.startsWith(previous.turns[index].text)
          && turn.client_request_id === previous.turns[index].client_request_id));
    previous = view;
    if (streamUpdate && !document.hidden && typeof requestAnimationFrame === "function") {
      frame ??= requestAnimationFrame(() => {
        frame = undefined;
        notify();
      });
    } else {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      notify();
    }
  });
  const reconcile = () => { void chatApplication.refresh().catch(() => {}); };
  window.addEventListener("online", reconcile);
  return () => {
    window.removeEventListener("online", reconcile);
    if (frame !== undefined) cancelAnimationFrame(frame);
    unsubscribe();
  };
}

export function useChatView() {
  return useSyncExternalStore(subscribeToView, chatApplication.getSnapshot);
}
