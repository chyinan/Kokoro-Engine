import { useTranslation } from "react-i18next";
import { ExternalLink } from "lucide-react";
import type { SttConfig } from "@/lib/kokoro-bridge";
import type { VisionTabProps } from "./VisionTab";
import type { SettingsTabId } from "./settings-groups";
import { openExternalUrl } from "./AboutTab";

interface PrivacyProps {
    vision: VisionTabProps;
    speech?: {
        sttConfig: SttConfig;
        onSttConfigChange: (config: SttConfig) => void;
        voiceInterrupt: boolean;
        onVoiceInterruptChange: (value: boolean) => void;
    } | null;
    navigate: (tab: SettingsTabId) => void;
}

export default function PrivacyTab({ vision, speech, navigate }: PrivacyProps) {
    const { t } = useTranslation();
    const config = vision.initialConfig;
    const toggle = (label: string, checked: boolean | undefined, update: (v: boolean) => void) => (
        <label className="flex cursor-pointer items-center justify-between gap-4 py-2 text-sm">
            {t(label)}
            <input type="checkbox" checked={!!checked} onChange={e => update(e.target.checked)}
                className="h-4 w-4 accent-[var(--color-accent)]" />
        </label>
    );
    const link = "text-sm text-[var(--color-accent)] hover:underline";
    return (
        <div className="space-y-5 text-[var(--color-text-primary)]">
            <p className="text-sm leading-relaxed">{t("settings.about.steam_moderation")}</p>
            <section className="divide-y divide-[var(--color-border)]">
                {config && <>
                    {toggle("settings.vision.enable.label", config.vlm_enabled,
                        vlm_enabled => vision.onConfigChange?.({ ...config, vlm_enabled }))}
                    {toggle("settings.vision.auto.label", config.auto_vision_enabled,
                        auto_vision_enabled => vision.onConfigChange?.({ ...config, auto_vision_enabled }))}
                    {toggle("settings.vision.camera.enable.label", config.camera_enabled,
                        camera_enabled => vision.onConfigChange?.({ ...config, camera_enabled }))}
                </>}
                {speech && <>
                    {toggle("settings.stt.voice_interrupt.title", speech.voiceInterrupt, speech.onVoiceInterruptChange)}
                    {toggle("settings.stt.wake_word.title", speech.sttConfig.wake_word_enabled,
                        wake_word_enabled => speech.onSttConfigChange({ ...speech.sttConfig, wake_word_enabled }))}
                    {toggle("settings.stt.continuous_listening.title", speech.sttConfig.continuous_listening,
                        continuous_listening => speech.onSttConfigChange({ ...speech.sttConfig, continuous_listening }))}
                </>}
            </section>
            <p className="text-xs leading-relaxed text-[var(--color-text-muted)]">{t("settings.privacy.apply")}</p>
            <div className="flex flex-wrap gap-4">
                {(["vision", "stt", "api", "tts", "imagegen", "memory", "mods"] as const).map(tab =>
                    <button type="button" className={link} key={tab} onClick={() => navigate(tab)}>{t("settings.tabs." + tab)}</button>)}
            </div>
            <section className="space-y-2 border-t border-[var(--color-border)] pt-4">
                <h3 className="font-semibold">{t("settings.privacy.feedback")}</h3>
                <p className="text-sm leading-relaxed">{t("settings.privacy.route")}</p>
                <div className="flex flex-wrap gap-4">
                    <button type="button" className={link} onClick={() => void openExternalUrl("https://help.steampowered.com/")}>
                        Steam Support <ExternalLink className="inline" size={13}/>
                    </button>
                    <button type="button" className={link} onClick={() => void openExternalUrl("https://github.com/chyinan/Kokoro-Engine/issues/new")}>
                        {t("settings.privacy.issue")} <ExternalLink className="inline" size={13}/>
                    </button>
                </div>
            </section>
        </div>
    );
}
