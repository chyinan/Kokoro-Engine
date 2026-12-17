// pattern: Imperative Shell

import { useEffect, useState } from "react";
import { Bot, CheckCircle2, Loader2, MessageCircle, Send, Webhook } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
    getTelegramStatus,
    getBotStatus,
    listCharacters,
    startBotPlatform,
    startTelegramBot,
    stopBotPlatform,
    stopTelegramBot,
} from "../../../lib/kokoro-bridge";
import type {
    BotConfig,
    BotPlatformId,
    BotStatus,
    CharacterRecord,
    TelegramStatus,
} from "../../../lib/kokoro-bridge";
import { labelClasses } from "../../styles/settings-primitives";
import { Select } from "@/components/ui/select";
import { PlatformHeader, ToggleRow } from "./BotSettingsFields";
import { DiscordSettings, LineSettings, QQSettings, TelegramSettings, WebhookSettings } from "./BotPlatformSettings";

const platforms = [
    { value: "telegram", icon: Send },
    { value: "qq", icon: MessageCircle },
    { value: "discord", icon: MessageCircle },
    { value: "line", icon: Send },
    { value: "webhook", icon: Webhook },
] as const;

interface BotTabProps {
    botConfig: BotConfig | null;
    initialStatus?: TelegramStatus | null;
    initialCharacters?: CharacterRecord[];
    onBotConfigChange: (config: BotConfig) => void;
    startDisabled: boolean;
    onStartWithBotConfig: (start: () => Promise<void>) => Promise<void>;
}

export default function BotTab({
    botConfig,
    initialStatus,
    initialCharacters,
    onBotConfigChange,
    startDisabled,
    onStartWithBotConfig,
}: BotTabProps) {
    const { t } = useTranslation();
    const hasInitialStatus = initialStatus !== undefined;
    const hasInitialCharacters = initialCharacters !== undefined;
    const [status, setStatus] = useState<TelegramStatus | null>(initialStatus ?? null);
    const [botStatus, setBotStatus] = useState<BotStatus | null>(null);
    const [loading, setLoading] = useState(!(hasInitialStatus && hasInitialCharacters));
    const [characters, setCharacters] = useState<CharacterRecord[]>(initialCharacters ?? []);
    const [actionErrors, setActionErrors] = useState<Partial<Record<BotPlatformId, "start" | "stop">>>({});

    const loadStatus = async () => {
        try {
            const [telegramStatus, runtimeStatus, characterList] = await Promise.all([
                getTelegramStatus(),
                getBotStatus(),
                listCharacters(),
            ]);
            setStatus(telegramStatus);
            setBotStatus(runtimeStatus);
            setCharacters(characterList);
        } catch (e) {
            console.error("[BotTab] Failed to load status:", e);
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        if (hasInitialStatus) {
            setStatus(initialStatus ?? null);
        }
        if (hasInitialCharacters) {
            setCharacters(initialCharacters ?? []);
        }
        if (hasInitialStatus && hasInitialCharacters) {
            setLoading(false);
        }

        void loadStatus();

        const poll = setInterval(() => {
            getTelegramStatus().then(setStatus).catch(() => {});
            getBotStatus().then(setBotStatus).catch(() => {});
        }, 5000);

        return () => {
            clearInterval(poll);
        };
    }, [hasInitialStatus, hasInitialCharacters, initialStatus, initialCharacters]);

    if (loading || !botConfig) {
        return (
            <div className="flex items-center justify-center py-12">
                <Loader2 size={20} className="animate-spin text-[var(--color-text-muted)]" />
            </div>
        );
    }

    const platformOptions = platforms.map(({ value, icon }) => ({
        value,
        icon,
        label: t(`bot.platform.${value}`),
        description: t(`bot.platform.${value}_desc`),
    }));
    const selected = platformOptions.find(option => option.value === botConfig.selected_platform);
    const platform = selected?.value;
    const running = platform === "telegram"
        ? status?.running ?? false
        : Boolean(platform && botStatus?.[platform]?.running);

    const qqIssue = platform === "qq" ? botStatus?.qq?.connection_issue : undefined;

    const runPlatformAction = async (id: BotPlatformId, action: "start" | "stop") => {
        setActionErrors(current => ({ ...current, [id]: undefined }));
        try {
            if (action === "start") {
                if (id === "telegram") await startTelegramBot();
                else await startBotPlatform(id);
            } else {
                if (id === "telegram") await stopTelegramBot();
                else await stopBotPlatform(id);
            }
        } catch (e) {
            console.error(`[BotTab] ${id} ${action} failed:`, e);
            setActionErrors(current => ({ ...current, [id]: action }));
            return;
        }

        // A failed status read does not undo a successful start or stop.
        // Keep the last status visible until the normal poll or manual refresh.
        try {
            if (id === "telegram") setStatus(await getTelegramStatus());
            else setBotStatus(await getBotStatus());
        } catch (e) {
            console.error(`[BotTab] ${id} status refresh failed:`, e);
        }
    };

    const handleStart = async (id: BotPlatformId) => {
        try {
            await onStartWithBotConfig(() => runPlatformAction(id, "start"));
        } catch (e) {
            // Saving and conflict feedback belong to SettingsPanel.
            console.error(`[BotTab] ${id} settings save before start failed:`, e);
        }
    };

    const characterOptions = [
        { value: "", label: t("telegram.character_id.auto") },
        ...characters.map(char => ({
            value: char.id,
            label: char.name,
        })),
    ];

    const settingsFor = <Id extends BotPlatformId,>(id: Id) => ({
        config: botConfig[id],
        characterOptions,
        onUpdate: (patch: Partial<BotConfig[Id]>) => {
            onBotConfigChange({ ...botConfig, [id]: { ...botConfig[id], ...patch } });
        },
    });

    return (
        <div className="space-y-6">
            <div className="space-y-3">
                <div className="flex items-center gap-2">
                    <Bot size={16} strokeWidth={1.5} className="text-[var(--color-accent)]" />
                    <div className="text-sm font-heading font-semibold">{t("bot.title")}</div>
                </div>
                <div>
                    <label className={labelClasses}>{t("bot.platform.label")}</label>
                    <Select
                        value={botConfig.selected_platform}
                        onChange={selected_platform => onBotConfigChange({ ...botConfig, selected_platform })}
                        options={platformOptions}
                    />
                </div>
            </div>

            <div className="h-px bg-[var(--color-border)]" />

            {selected && platform && (
                <div key={platform} className="space-y-6">
                    <PlatformHeader
                        icon={selected.icon}
                        title={selected.label}
                        running={running}
                        issueLabel={qqIssue ? t(qqIssue === "invalid_credentials" ? "bot.status.auth_failed" : "bot.status.reconnecting") : undefined}
                        connected={platform === "qq" ? botStatus?.qq?.connected ?? false : running}
                        stoppedLabel={platform === "telegram"
                            ? t("telegram.status.stopped")
                            : botConfig[platform].enabled ? t("bot.status.enabled") : t("bot.status.disabled")}
                        startDisabled={startDisabled}
                        onStart={() => handleStart(platform)}
                        onStop={() => runPlatformAction(platform, "stop")}
                        onRefresh={loadStatus}
                    />
                    {qqIssue && (
                        <p role="alert" className="text-sm text-red-400">{t(`bot.qq_issue.${qqIssue}`)}</p>
                    )}
                    {actionErrors[platform] && (
                        <p role="alert" className="text-sm text-red-400">
                            {t(actionErrors[platform] === "start" ? "bot.action_error.start" : "bot.action_error.stop")}
                            {actionErrors[platform] === "start" && (platform === "line" || platform === "webhook")
                                && <>{" "}{t("bot.action_error.shared_http_hint")}</>}
                        </p>
                    )}
                    <ToggleRow
                        label={platform === "telegram"
                            ? t("telegram.auto_start")
                            : t("bot.fields.enable_platform", { platform: selected.label })}
                        enabled={botConfig[platform].enabled}
                        onChange={enabled => settingsFor(platform).onUpdate({ enabled })}
                        icon={platform === "telegram" ? undefined : CheckCircle2}
                    />
                    {platform === "telegram" && <TelegramSettings {...settingsFor(platform)} />}
                    {platform === "qq" && <QQSettings {...settingsFor(platform)} />}
                    {platform === "discord" && <DiscordSettings {...settingsFor(platform)} />}
                    {platform === "line" && <LineSettings {...settingsFor(platform)} />}
                    {platform === "webhook" && <WebhookSettings {...settingsFor(platform)} />}
                </div>
            )}
        </div>
    );
}
