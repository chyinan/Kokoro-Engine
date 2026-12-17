// pattern: Imperative Shell

import { clsx } from "clsx";
import { Hash, MessageCircle, Volume2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SelectOption } from "@/components/ui/select";
import type {
    DiscordBotConfig,
    LineBotConfig,
    QQBotConfig,
    TelegramConfig,
    WebhookBotConfig,
} from "../../../lib/kokoro-bridge";
import { inputClasses, labelClasses } from "../../styles/settings-primitives";
import { AllowListEditor, CharacterSelect, CredentialField, ToggleRow } from "./BotSettingsFields";

interface PlatformSettingsProps<Config> {
    config: Config;
    characterOptions: SelectOption[];
    onUpdate: (patch: Partial<Config>) => void;
}

export function TelegramSettings({ config, characterOptions, onUpdate }: PlatformSettingsProps<TelegramConfig>) {
    const { t } = useTranslation();
    return (
        <>
            <CredentialField
                label={t("telegram.bot_token.label")}
                value={config.bot_token}
                placeholder={t("telegram.bot_token.placeholder")}
                fallbackEnv="TELEGRAM_BOT_TOKEN"
                onValueChange={value => onUpdate({ bot_token: value })}
            />

            <AllowListEditor
                label={t("telegram.whitelist.label")}
                description={t("telegram.whitelist.desc")}
                placeholder={t("telegram.whitelist.placeholder")}
                values={config.allowed_chat_ids.map(String)}
                onChange={values => onUpdate({ allowed_chat_ids: values.map(value => Number(value)) })}
                numeric
            />

            <CharacterSelect
                value={config.character_id}
                options={characterOptions}
                onChange={character_id => onUpdate({ character_id })}
            />

            <ToggleRow
                label={t("telegram.voice_reply")}
                enabled={config.send_voice_reply}
                onChange={send_voice_reply => onUpdate({ send_voice_reply })}
                icon={Volume2}
            />
        </>
    );
}

export function QQSettings({ config, characterOptions, onUpdate }: PlatformSettingsProps<QQBotConfig>) {
    const { t } = useTranslation();
    return (
        <>
            <CredentialField
                type="text"
                label={t("bot.qq.app_id")}
                value={config.app_id}
                placeholder={t("bot.qq.app_id_placeholder")}
                fallbackEnv="QQBOT_APP_ID"
                onValueChange={app_id => onUpdate({ app_id })}
            />
            <CredentialField
                label={t("bot.qq.app_secret")}
                value={config.app_secret}
                placeholder={t("bot.qq.app_secret_placeholder")}
                fallbackEnv="QQBOT_APP_SECRET"
                onValueChange={app_secret => onUpdate({ app_secret })}
            />
            <ToggleRow
                label={t("bot.qq.allow_c2c")}
                enabled={config.allow_c2c}
                onChange={allow_c2c => onUpdate({ allow_c2c })}
                icon={MessageCircle}
            />
            <AllowListEditor
                label={t("bot.qq.allowed_users")}
                description={t("bot.qq.allowed_users_desc")}
                placeholder={t("bot.qq.user_placeholder")}
                values={config.allowed_user_openids}
                onChange={allowed_user_openids => onUpdate({ allowed_user_openids })}
            />
            <AllowListEditor
                label={t("bot.qq.allowed_groups")}
                description={t("bot.qq.allowed_groups_desc")}
                placeholder={t("bot.qq.group_placeholder")}
                values={config.allowed_group_openids}
                onChange={allowed_group_openids => onUpdate({ allowed_group_openids })}
            />
            <CharacterSelect
                value={config.character_id}
                options={characterOptions}
                onChange={character_id => onUpdate({ character_id })}
            />
        </>
    );
}

export function DiscordSettings({ config, characterOptions, onUpdate }: PlatformSettingsProps<DiscordBotConfig>) {
    const { t } = useTranslation();
    return (
        <>
            <CredentialField
                label={t("bot.discord.bot_token")}
                value={config.bot_token}
                placeholder={t("bot.discord.bot_token_placeholder")}
                fallbackEnv="DISCORD_BOT_TOKEN"
                onValueChange={bot_token => onUpdate({ bot_token })}
            />
            <ToggleRow
                label={t("bot.discord.allow_dm")}
                enabled={config.allow_direct_messages}
                onChange={allow_direct_messages => onUpdate({ allow_direct_messages })}
                icon={MessageCircle}
            />
            <ToggleRow
                label={t("telegram.voice_reply")}
                enabled={config.send_voice_reply}
                onChange={send_voice_reply => onUpdate({ send_voice_reply })}
                icon={Volume2}
            />
            <AllowListEditor
                label={t("bot.discord.allowed_channels")}
                description={t("bot.discord.allowed_channels_desc")}
                placeholder={t("bot.discord.channel_placeholder")}
                values={config.allowed_channel_ids}
                onChange={allowed_channel_ids => onUpdate({ allowed_channel_ids })}
            />
            <CharacterSelect
                value={config.character_id}
                options={characterOptions}
                onChange={character_id => onUpdate({ character_id })}
            />
        </>
    );
}

export function LineSettings({ config, characterOptions, onUpdate }: PlatformSettingsProps<LineBotConfig>) {
    const { t } = useTranslation();
    return (
        <>
            <CredentialField
                label={t("bot.line.access_token")}
                value={config.channel_access_token}
                placeholder={t("bot.line.access_token_placeholder")}
                fallbackEnv="LINE_CHANNEL_ACCESS_TOKEN"
                onValueChange={channel_access_token => onUpdate({ channel_access_token })}
            />
            <CredentialField
                label={t("bot.line.channel_secret")}
                value={config.channel_secret}
                placeholder={t("bot.line.channel_secret_placeholder")}
                fallbackEnv="LINE_CHANNEL_SECRET"
                onValueChange={channel_secret => onUpdate({ channel_secret })}
            />
            <div>
                <label className={labelClasses}>{t("bot.line.webhook_path")}</label>
                <input
                    type="text"
                    value={config.webhook_path}
                    onChange={e => onUpdate({ webhook_path: e.target.value || "/line/webhook" })}
                    placeholder="/line/webhook"
                    className={inputClasses}
                />
            </div>
            <AllowListEditor
                label={t("bot.line.allowed_users")}
                description={t("bot.line.allowed_users_desc")}
                placeholder={t("bot.line.user_placeholder")}
                values={config.allowed_user_ids}
                onChange={allowed_user_ids => onUpdate({ allowed_user_ids })}
            />
            <CharacterSelect
                value={config.character_id}
                options={characterOptions}
                onChange={character_id => onUpdate({ character_id })}
            />
        </>
    );
}

export function WebhookSettings({ config, characterOptions, onUpdate }: PlatformSettingsProps<WebhookBotConfig>) {
    const { t } = useTranslation();
    return (
        <>
            <div className="grid grid-cols-[1fr_110px] gap-3">
                <div>
                    <label className={labelClasses}>{t("bot.webhook.bind_host")}</label>
                    <input
                        type="text"
                        value={config.bind_host}
                        onChange={e => onUpdate({ bind_host: e.target.value || "127.0.0.1" })}
                        placeholder="127.0.0.1"
                        className={inputClasses}
                    />
                </div>
                <div>
                    <label className={labelClasses}>{t("bot.webhook.port")}</label>
                    <input
                        type="number"
                        min={1}
                        max={65535}
                        value={config.port}
                        onChange={e => onUpdate({ port: Number(e.target.value) || 8787 })}
                        className={inputClasses}
                    />
                </div>
            </div>
            <div>
                <label className={labelClasses}>{t("bot.webhook.endpoint_path")}</label>
                <div className="relative">
                    <Hash size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)]" />
                    <input
                        type="text"
                        value={config.endpoint_path}
                        onChange={e => onUpdate({ endpoint_path: e.target.value || "/webhook/message" })}
                        placeholder="/webhook/message"
                        className={clsx(inputClasses, "pl-9")}
                    />
                </div>
            </div>
            <CredentialField
                label={t("bot.webhook.bearer_token")}
                value={config.bearer_token}
                placeholder={t("bot.webhook.bearer_token_placeholder")}
                fallbackEnv="KOKORO_WEBHOOK_TOKEN"
                onValueChange={bearer_token => onUpdate({ bearer_token })}
            />
            <ToggleRow
                label={t("telegram.voice_reply")}
                enabled={config.send_voice_reply}
                onChange={send_voice_reply => onUpdate({ send_voice_reply })}
                icon={Volume2}
            />
            <CharacterSelect
                value={config.character_id}
                options={characterOptions}
                onChange={character_id => onUpdate({ character_id })}
            />
        </>
    );
}
