import { useCallback, useEffect, useState } from "react";
import { events } from "@/lib/generated/ipc";
import { createEventSubscriptions } from "@/lib/event-subscriptions";
import {
  getBotConfig, getKokoroErrorMessage, respondQQAuthorization, type BotConfig, type QQAuthorizationRequest,
} from "@/lib/kokoro-bridge";

export function useQQAuthorization(applyBotConfig: (config: BotConfig) => void) {
  const [qqAuthorizationQueue, setQQAuthorizationQueue] = useState<Array<QQAuthorizationRequest>>([]);
  const [qqAuthorizationBusy, setQQAuthorizationBusy] = useState(false);
  const [qqAuthorizationError, setQQAuthorizationError] = useState<string | null>(null);
  const currentQQAuthorization = qqAuthorizationQueue[0] ?? null;

  useEffect(() => {
    const subscriptions = createEventSubscriptions();
    subscriptions.listen(events.qqAuthorizationExpired.listen, event => {
      setQQAuthorizationQueue(current => current.filter(
        request => request.request_id !== event.payload.request_id,
      ));
      setQQAuthorizationError(null);
    });
    subscriptions.listen(events.qqAuthorizationRequest.listen, event => {
      setQQAuthorizationError(null);
      setQQAuthorizationQueue(current => {
        if (current.some(request => request.request_id === event.payload.request_id)) {
          return current;
        }
        return [...current, event.payload];
      });
    });
    return subscriptions.dispose;
  }, []);

  const respondToCurrentQQAuthorization = useCallback(async (approved: boolean) => {
    if (!currentQQAuthorization || qqAuthorizationBusy) return;
    setQQAuthorizationBusy(true);
    setQQAuthorizationError(null);
    try {
      await respondQQAuthorization(currentQQAuthorization, approved);
      if (approved) void getBotConfig().then(applyBotConfig).catch(console.error);
      setQQAuthorizationQueue(current => current.filter(
        request => request.request_id !== currentQQAuthorization.request_id,
      ));
    } catch (error) {
      const message = getKokoroErrorMessage(error);
      if (message.includes("no longer pending")) {
        setQQAuthorizationQueue(current => current.filter(
          request => request.request_id !== currentQQAuthorization.request_id,
        ));
      } else {
        setQQAuthorizationError(message);
      }
    } finally {
      setQQAuthorizationBusy(false);
    }
  }, [currentQQAuthorization, qqAuthorizationBusy, applyBotConfig]);

  return {
    request: currentQQAuthorization,
    busy: qqAuthorizationBusy,
    error: qqAuthorizationError,
    onAllow: () => { void respondToCurrentQQAuthorization(true); },
    onReject: () => { void respondToCurrentQQAuthorization(false); },
  };
}
