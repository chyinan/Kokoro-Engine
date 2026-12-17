// pattern: Imperative Shell

import { useEffect, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AnimatePresence, motion } from "framer-motion";
import { clsx } from "clsx";
import {
    X, Key, User, Volume2, Package, Image, PersonStanding, Save, Check, Sparkles,
    Brain, Mic, Eye, Server, Bot, Shield, HardDrive, Ghost, Info,
} from "lucide-react";
import { Select } from "@/components/ui/select";
import { APP_SETTING_KEYS, writeStringSetting } from "@/lib/app-settings";
import { SETTINGS_GROUPS, type SettingsTabId } from "./settings-groups";

const tabIcons = {
    persona: User, model: PersonStanding, tts: Volume2, stt: Mic, bg: Image, imagegen: Sparkles,
    vision: Eye, memory: Brain, mcp: Server, mods: Package, bot: Bot, api: Key,
    privacy: Shield, jailbreak: Shield, pet: Ghost, backup: HardDrive, about: Info,
} satisfies Record<SettingsTabId, typeof Key>;

const APP_LANGUAGE_OPTIONS = [
    { value: "en", label: "English" },
    { value: "zh", label: "简体中文" },
    { value: "zh-TW", label: "繁體中文" },
    { value: "ja", label: "日本語" },
    { value: "ko", label: "한국어" },
    { value: "ru", label: "Русский" },
];

function getAppLanguageSelectValue(language: string | undefined) {
    const normalized = language?.trim().toLowerCase() ?? "";
    if (
        normalized.startsWith("zh-tw") ||
        normalized.startsWith("zh-hant") ||
        normalized.startsWith("zh-hk") ||
        normalized.startsWith("zh-mo")
    ) {
        return "zh-TW";
    }

    const base = normalized.split("-")[0];
    return APP_LANGUAGE_OPTIONS.some(option => option.value === base) ? base : "en";
}

interface SettingsDialogProps {
    isOpen: boolean;
    activeTab: SettingsTabId;
    onTabChange: (tab: SettingsTabId) => void;
    onCancel: () => void;
    onSave: () => void;
    saved: boolean;
    saveError: string | null;
    settingsWritePending: boolean;
    children: ReactNode;
}

export function SettingsDialog({
    isOpen, activeTab, onTabChange, onCancel, onSave,
    saved, saveError, settingsWritePending, children,
}: SettingsDialogProps) {
    const { t, i18n } = useTranslation();
    useEffect(() => {
        if (!isOpen) return;
        const handleKey = (event: KeyboardEvent) => {
            if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing && !event.repeat) {
                onCancel();
            }
        };
        document.addEventListener("keydown", handleKey);
        return () => document.removeEventListener("keydown", handleKey);
    }, [isOpen, onCancel]);

    return (
        <AnimatePresence>
            {isOpen && (
                <motion.div
                    onMouseDown={event => {
                        if (event.target === event.currentTarget) onCancel();
                    }}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.2 }}
                    className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 backdrop-blur-sm"
                    style={{ pointerEvents: "auto" }}
                >
                    <motion.div
                        initial={{ opacity: 0, scale: 0.95, y: 20 }}
                        animate={{ opacity: 1, scale: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.95, y: 20 }}
                        transition={{ type: "spring", stiffness: 300, damping: 30 }}
                        className={clsx(
                            "w-[min(640px,90vw)] h-[min(80vh,700px)]",
                            "flex flex-col",
                            "bg-[var(--color-bg-elevated)] backdrop-blur-2xl",
                            "border border-[var(--color-border)] rounded-xl shadow-lg overflow-hidden"
                        )}
                    >
                        {/* Header */}
                        <div className="flex items-center justify-between p-5 border-b border-[var(--color-border)]">
                            <h2 className="font-heading text-lg font-bold tracking-widest uppercase text-[var(--color-accent)] drop-shadow-[var(--glow-accent)]">
                                {t("settings.title")}
                            </h2>
                            <div className="flex items-center gap-2">
                                <motion.button
                                    initial={false}
                                    whileHover="hover"
                                    whileTap={{ scale: 0.97 }}
                                    transition={{ type: "spring", stiffness: 380, damping: 26 }}
                                    onClick={onCancel}
                                    data-onboarding-id="settings-close-button"
                                    className="inline-flex h-9 w-9 items-center justify-center rounded-md text-[var(--color-text-secondary)] transition-[color,border-color,box-shadow,background-color] duration-200 ease-out hover:bg-[var(--color-accent)]/8 hover:text-[var(--color-accent)]"
                                    aria-label="Close settings"
                                >
                                    <motion.span
                                        variants={{ hover: { rotate: 10, scale: 1.03 } }}
                                        transition={{ type: "spring", stiffness: 420, damping: 24 }}
                                        className="flex items-center justify-center"
                                    >
                                        <X size={18} strokeWidth={1.5} />
                                    </motion.span>
                                </motion.button>
                            </div>
                        </div>

                        {/* Tabs */}
                        <div className="border-b border-[var(--color-border)] bg-[var(--color-bg-surface-soft)]/50">
                            <div className="space-y-2 p-2">
                                {Object.values(SETTINGS_GROUPS).map((group) => (
                                    <div key={group.id} data-settings-group={group.id}>
                                        <div className="flex flex-wrap gap-1">
                                            {group.tabs.map((id) => {
                                                const Icon = tabIcons[id];
                                                return (
                                                    <button
                                                        key={id}
                                                        onClick={() => onTabChange(id)}
                                                        data-settings-group-tab={group.id}
                                                        data-onboarding-id={id === "api" || id === "persona" ? `settings-tab-${id}` : undefined}
                                                        className={clsx(
                                                            "flex items-center gap-2 px-3 py-2 text-[11px] font-heading font-semibold tracking-wider uppercase transition-all rounded-md flex-grow justify-center",
                                                            activeTab === id
                                                                ? "bg-[var(--color-bg-elevated)] text-[var(--color-accent)] shadow-sm border border-[var(--color-border)]"
                                                                : "text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-surface-soft)] border border-transparent"
                                                        )}
                                                    >
                                                        <Icon size={14} strokeWidth={1.5} />
                                                        <span className="relative top-[2px]">{t(`settings.tabs.${id}`)}</span>
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>

                        {children}

                        {/* General Settings (Language) & Footer */}
                        <div className="flex items-center justify-between p-5 border-t border-[var(--color-border)]">
                            <div className="flex items-center gap-3">
                                <div className="text-xs text-[var(--color-text-secondary)] uppercase tracking-wider font-heading font-semibold">
                                    {t("settings.app_language.label")}
                                </div>
                                <Select
                                    value={getAppLanguageSelectValue(i18n.resolvedLanguage || i18n.language)}
                                    onChange={(v) => {
                                        i18n.changeLanguage(v);
                                        writeStringSetting(APP_SETTING_KEYS.appLanguage, v);
                                    }}
                                    options={APP_LANGUAGE_OPTIONS}
                                    className="min-w-[120px]"
                                />
                            </div>

                            <div className="flex items-center gap-3">
                                {saveError && (
                                    <span className="text-xs text-red-400 font-medium mr-2 max-w-xs truncate" title={saveError}>
                                        {saveError}
                                    </span>
                                )}
                                <motion.button
                                    whileHover={{ scale: 1.02 }}
                                    whileTap={{ scale: 0.98 }}
                                    onClick={onCancel}
                                    data-onboarding-id="settings-cancel-button"
                                    className={clsx(
                                        "px-4 py-2 rounded-lg text-sm font-heading font-semibold tracking-wider uppercase",
                                        "border border-[var(--color-border)] text-[var(--color-text-secondary)]",
                                        "hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] transition-colors"
                                    )}
                                >
                                    <span className="block leading-none translate-y-px">
                                        {t("common.actions.cancel")}
                                    </span>
                                </motion.button>
                                <motion.button
                                    whileHover={{ scale: 1.05 }}
                                    whileTap={{ scale: 0.95 }}
                                    onClick={onSave}
                                    disabled={settingsWritePending}
                                    data-onboarding-id="settings-save-button"
                                    className={clsx(
                                        "inline-flex items-center gap-2 px-5 py-2 rounded-lg text-sm font-heading font-semibold tracking-wider uppercase",
                                        "bg-[var(--color-accent)] text-black",
                                        "enabled:hover:bg-white transition-colors disabled:opacity-50"
                                    )}
                                >
                                    {saved ? <Check size={16} strokeWidth={2} className="shrink-0" /> : <Save size={16} strokeWidth={1.5} className="shrink-0" />}
                                    <span className="leading-none translate-y-px">
                                        {saved ? t("common.actions.saved") : t("common.actions.save")}
                                    </span>
                                </motion.button>
                            </div>
                        </div>
                    </motion.div>
                </motion.div>
            )}
        </AnimatePresence>
    );
}
