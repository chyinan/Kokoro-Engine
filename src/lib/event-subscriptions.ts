import type { UnlistenFn } from "@tauri-apps/api/event";

// Tauri returns an async function even though UnlistenFn is typed as () => void.
async function release(unlisten: UnlistenFn) {
  try {
    await unlisten();
  } catch (error) {
    console.warn("[Events] Failed to remove listener:", error);
  }
}

/** One group per effect. Cleanup can run before the native registration resolves. */
export function createEventSubscriptions() {
  const cleanups: UnlistenFn[] = [];
  let disposed = false;

  async function listen<Args extends unknown[]>(
    subscribe: (handler: (...args: Args) => void) => Promise<UnlistenFn>,
    handle: (...args: Args) => void,
  ) {
    if (disposed) return;
    try {
      const unlisten = await subscribe((...args) => {
        if (!disposed) handle(...args);
      });
      if (disposed) await release(unlisten);
      else cleanups.push(unlisten);
    } catch (error) {
      if (!disposed) console.warn(`[Events] Failed to subscribe via ${subscribe.name}:`, error);
    }
  }

  function dispose() {
    disposed = true;
    cleanups.splice(0).forEach(release);
  }

  return { listen, dispose };
}
