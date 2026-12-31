import { useEffect } from "react";
import { registerCoreComponents } from "@/core/init";
import { createEventSubscriptions } from "@/lib/event-subscriptions";
import {
  onChatCue, onChatTurnDelta, onChatTurnFinish, onModComponentsRegister, onModScriptEvent,
  onModThemeOverride, onModUiMessage, onModUnload, getModTheme, type ModThemeJson,
} from "@/lib/kokoro-bridge";
import type { ModMotionAnimation, ThemeConfig } from "../layout/types";
import { registry } from "../registry/ComponentRegistry";
import { modMessageBus } from "./ModMessageBus";

function readModThemeAnimations(animations: ModThemeJson["animations"]): Record<string, ModMotionAnimation> | undefined {
  if (!animations) return undefined;
  const entries: [string, ModMotionAnimation][] = [];
  for (const [name, raw] of Object.entries(animations)) {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) entries.push([name, raw]);
  }
  return Object.fromEntries(entries);
}

export function useModEvents() {
  useEffect(() => {
    const subscriptions = createEventSubscriptions();
    let disposed = false;
    let themeRevision = 0;

    const applyTheme = (modTheme: ModThemeJson) => {
      console.log("[Mod] Mod theme override received:", modTheme.name || modTheme.id);
      // Convert ModThemeJson to ThemeConfig for ThemeProvider
      const themeConfig: ThemeConfig = {
        id: modTheme.id || "mod-theme",
        name: modTheme.name || "Mod Theme",
        variables: modTheme.variables,
        assets: modTheme.assets ? {
          fonts: modTheme.assets.fonts ?? undefined,
          background: modTheme.assets.background ?? undefined,
          noise_texture: modTheme.assets.noise_texture ?? undefined,
        } : undefined,
        animations: readModThemeAnimations(modTheme.animations),
      };
      document.dispatchEvent(new CustomEvent("kokoro:mod-theme", { detail: themeConfig }));
    };
    const themeSubscription = subscriptions.listen(onModThemeOverride, modTheme => {
      ++themeRevision;
      applyTheme(modTheme);
    });

    subscriptions.listen(onModComponentsRegister, components => {
      console.log("[Mod] Mod components registered:", Object.keys(components));
      for (const [slot, src] of Object.entries(components)) {
        // Extract modId from the mod:// URL: mod://modId/path
        const modId = src.replace("mod://", "").split("/")[0];
        registry.registerModComponent(slot, modId, src);
      }
    });

    subscriptions.listen(onModUiMessage, ({ component, payload }) => {
      console.log(`[Mod] Forwarding ui-message to component '${component}'`);
      modMessageBus.send(component, {
        type: 'event',
        payload: { name: 'script-data', data: payload },
      });
    });

    subscriptions.listen(onChatTurnDelta, data => {
      modMessageBus.broadcast({
        type: 'event',
        payload: { name: 'chat-delta', ...data },
      });
    });

    subscriptions.listen(onChatCue, data => {
      modMessageBus.broadcast({
        type: 'event',
        payload: { name: 'chat-cue', ...data },
      });
    });

    subscriptions.listen(onChatTurnFinish, data => {
      modMessageBus.broadcast({
        type: 'event',
        payload: { name: 'chat-done', ...data },
      });
    });

    subscriptions.listen(onModScriptEvent, ({ event, payload }) => {
      console.log(`[Mod] Script event '${event}' → broadcasting to iframes`);
      modMessageBus.broadcast({
        type: 'event',
        payload: { name: `script:${event}`, data: payload },
      });
    });

    const unloadSubscription = subscriptions.listen(onModUnload, () => {
      ++themeRevision;
      console.log("[Mod] Mod unloaded, restoring native mode");
      registry.clearAllModComponents();
      registerCoreComponents();
      document.dispatchEvent(new CustomEvent("kokoro:mod-theme", { detail: null }));
    });

    // A WebView reload discards frontend state but leaves the native manager
    // active. Observe its current presentation without executing the MOD again.
    void Promise.all([themeSubscription, unloadSubscription]).then(async () => {
      if (disposed) return;
      const revision = themeRevision;
      const theme = await getModTheme();
      if (!disposed && revision === themeRevision && theme) applyTheme(theme);
    }).catch(error => {
      if (!disposed) console.warn("[Mod] Failed to recover active theme:", error);
    });

    return () => {
      disposed = true;
      subscriptions.dispose();
    };
  }, []);
}
