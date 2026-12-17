// pattern: Imperative Shell

import { useEffect, useRef, useState, type RefObject } from "react";
import { createEventSubscriptions } from "@/lib/event-subscriptions";
import { events } from "@/lib/generated/ipc";
import {
    getBotConfig, saveBotConfig, getKokoroErrorMessage, isKokoroErrorCode, type BotConfig,
} from "@/lib/kokoro-bridge";
import { isBotConfigDirty } from "../settings-dirty-check";
import { rebaseBotConfig, type BotConfigConflictReview } from "./bot-config-draft";

// Panel reads survive character switches. Conflict decisions and writes belong
// to the character and panel session in which they were submitted.
export function useBotSettingsDraft(
    isOpen: boolean,
    openRevisionRef: RefObject<number>,
    writeRevisionRef: RefObject<number>,
    setSaveError: (error: string) => void,
) {
    const botRefreshRevisionRef = useRef(0);
    const [botSettings, setBotSettings] = useState<{
        baseline: BotConfig | null;
        draft: BotConfig | null;
        conflict?: { kind: "stale" } | ({ kind: "overlap" } & BotConfigConflictReview);
    }>({ baseline: null, draft: null });

    useEffect(() => {
        if (!isOpen) return;
        const sessionRevision = openRevisionRef.current;
        const refreshRevision = ++botRefreshRevisionRef.current;
        setBotSettings({ baseline: null, draft: null });
        void getBotConfig().then(botConfig => {
            if (openRevisionRef.current !== sessionRevision || botRefreshRevisionRef.current !== refreshRevision) return;
            setBotSettings(current => current.baseline && current.baseline.revision > botConfig.revision
                ? current
                : { baseline: botConfig, draft: botConfig });
        }).catch(error => console.error("[SettingsPanel] Failed to fetch bot config:", error));

        const subscriptions = createEventSubscriptions();
        subscriptions.listen(events.qqAuthorizationApproved.listen, event => {
            // A QQ notification can skip revisions that changed other platforms.
            void getBotConfig().then(config => {
                if (openRevisionRef.current !== sessionRevision || config.revision < event.payload.revision) return;
                setBotSettings(current => {
                    if (config.revision <= (current.baseline?.revision ?? -1)
                        || isBotConfigDirty(current.baseline, current.draft)) {
                        return current;
                    }
                    return { baseline: config, draft: config };
                });
            }).catch(e => console.error("[SettingsPanel] Failed to refresh approved Bot config:", e));
        });
        return subscriptions.dispose;
    }, [isOpen, openRevisionRef]);

    const review = botSettings.conflict?.kind === "overlap" ? botSettings.conflict : undefined;
    const refresh = async () => {
        const sessionRevision = writeRevisionRef.current;
        const refreshRevision = ++botRefreshRevisionRef.current;
        try {
            const latest = await getBotConfig();
            if (writeRevisionRef.current !== sessionRevision || botRefreshRevisionRef.current !== refreshRevision) return;
            setBotSettings(current => {
                if (!current.conflict || !current.baseline || !current.draft || latest.revision < current.baseline.revision) {
                    return current;
                }
                const rebased = rebaseBotConfig(
                    current.baseline, current.draft, latest, current.conflict === review ? review : undefined,
                );
                if (rebased.hasOverlap) {
                    return {
                        ...current,
                        conflict: { kind: "overlap", baseline: current.baseline, draft: current.draft, saved: latest },
                    };
                }
                return { baseline: latest, draft: rebased.draft };
            });
        } catch (e) {
            if (writeRevisionRef.current === sessionRevision && botRefreshRevisionRef.current === refreshRevision) {
                setSaveError(getKokoroErrorMessage(e));
            }
        }
    };

    const save = async () => {
        const submitted = botSettings.draft;
        if (!submitted) return;
        const sessionRevision = writeRevisionRef.current;
        try {
            const savedBot = await saveBotConfig(submitted);
            if (writeRevisionRef.current !== sessionRevision) return;
            setBotSettings(current => {
                if (!current.draft || (current.baseline?.revision ?? -1) > savedBot.revision) return current;
                const rebased = rebaseBotConfig(submitted, current.draft, savedBot);
                return rebased.hasOverlap
                    ? { ...current, conflict: { kind: "stale" } }
                    : { baseline: savedBot, draft: rebased.draft };
            });
        } catch (e) {
            if (writeRevisionRef.current === sessionRevision) {
                if (isKokoroErrorCode(e, "BotConfigConflict")) {
                    setBotSettings(current => current.draft?.revision === submitted.revision
                        ? { ...current, conflict: current.conflict ?? { kind: "stale" } }
                        : current);
                } else {
                    setSaveError(getKokoroErrorMessage(e));
                }
            }
            throw e;
        }
    };

    const update = (config: BotConfig) => {
        setBotSettings(current => current.draft?.revision === config.revision
            ? { ...current, draft: config }
            : current);
    };

    const reset = () => setBotSettings(current => ({ baseline: current.baseline, draft: current.baseline }));
    const isDirty = () => botSettings.draft !== null && isBotConfigDirty(botSettings.baseline, botSettings.draft);

    return { draft: botSettings.draft, conflict: botSettings.conflict?.kind, isDirty, update, save, refresh, reset };
}
