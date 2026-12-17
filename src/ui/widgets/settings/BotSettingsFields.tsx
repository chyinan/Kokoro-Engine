// pattern: Imperative Shell

import { useState } from "react";
import { motion } from "framer-motion";
import { clsx } from "clsx";
import { KeyRound, Play, RefreshCw, Shield, Square, X, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { inputClasses, labelClasses } from "../../styles/settings-primitives";
import { Select, type SelectOption } from "@/components/ui/select";

export function PlatformHeader({
    icon: Icon,
    title,
    stoppedLabel,
    issueLabel,
    running,
    connected,
    startDisabled,
    onStart,
    onStop,
    onRefresh,
}: {
    icon: LucideIcon;
    title: string;
    stoppedLabel: string;
    issueLabel?: string;
    running: boolean;
    connected: boolean;
    startDisabled: boolean;
    onStart: () => void;
    onStop: () => void;
    onRefresh: () => void;
}) {
    const { t } = useTranslation();
    return (
        <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
                <Icon size={16} strokeWidth={1.5} className="text-[var(--color-accent)]" />
                <div>
                    <div className="text-sm font-heading font-semibold">{title}</div>
                    <div className="text-xs text-[var(--color-text-muted)]">
                        {issueLabel ?? (running
                            ? connected
                                ? t("telegram.status.running")
                                : t("bot.status.connecting")
                            : stoppedLabel)}
                    </div>
                </div>
                <div className={clsx(
                    "w-2 h-2 rounded-full",
                    connected ? "bg-[var(--color-accent)]" : "bg-[var(--color-text-muted)]"
                )} />
            </div>
            <div className="flex items-center gap-2">
                {running ? (
                    <motion.button
                        whileTap={{ scale: 0.95 }}
                        onClick={onStop}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-heading
                            bg-red-500/20 text-red-400 border border-red-500/30 hover:bg-red-500/30 transition-colors"
                    >
                        <Square size={12} /> {t("telegram.stop")}
                    </motion.button>
                ) : (
                    <motion.button
                        whileTap={{ scale: 0.95 }}
                        onClick={onStart}
                        disabled={startDisabled}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-heading
                            bg-[var(--color-accent)]/20 text-[var(--color-accent)] border border-[var(--color-accent)]/30
                            enabled:hover:bg-[var(--color-accent)]/30 transition-colors disabled:opacity-50"
                    >
                        <Play size={12} /> {t("telegram.start")}
                    </motion.button>
                )}
                <motion.button
                    whileTap={{ scale: 0.95 }}
                    onClick={onRefresh}
                    className="p-1.5 rounded-md text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)] transition-colors"
                    aria-label={t("common.actions.refresh")}
                    title={t("common.actions.refresh")}
                >
                    <RefreshCw size={14} />
                </motion.button>
            </div>
        </div>
    );
}

export function ToggleRow({
    label,
    enabled,
    onChange,
    icon: Icon,
}: {
    label: string;
    enabled: boolean;
    onChange: (enabled: boolean) => void;
    icon?: LucideIcon;
}) {
    return (
        <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
                {Icon && <Icon size={14} className="text-[var(--color-text-muted)]" />}
                <div className="text-sm text-[var(--color-text-secondary)]">{label}</div>
            </div>
            <motion.button
                whileTap={{ scale: 0.95 }}
                onClick={() => onChange(!enabled)}
                className={clsx(
                    "w-12 h-6 rounded-full relative transition-colors duration-200",
                    enabled
                        ? "bg-[var(--color-accent)]"
                        : "bg-[var(--color-bg-surface)] border border-[var(--color-border)]"
                )}
            >
                <motion.div
                    animate={{ x: enabled ? 24 : 2 }}
                    transition={{ type: "spring", stiffness: 500, damping: 30 }}
                    className={clsx(
                        "w-5 h-5 rounded-full absolute top-0.5",
                        enabled ? "bg-black" : "bg-[var(--color-text-muted)]"
                    )}
                />
            </motion.button>
        </div>
    );
}

export function CredentialField({
    type = "password",
    label,
    value,
    placeholder,
    fallbackEnv,
    onValueChange,
}: {
    label: string;
    value?: string | null;
    placeholder: string;
    type?: "text" | "password";
    fallbackEnv: string;
    onValueChange: (value?: string) => void;
}) {
    const { t } = useTranslation();

    return (
        <div>
            <label className={labelClasses}>{label}</label>
            <input
                type={type}
                value={value ?? ""}
                onChange={e => onValueChange(e.target.value || undefined)}
                placeholder={placeholder}
                className={inputClasses}
            />
            <div className="mt-2 flex items-center gap-2 text-xs text-[var(--color-text-muted)]">
                <KeyRound size={12} />
                <span>{t("settings.api.fallback_env")}</span>
                <code className="px-1.5 py-0.5 rounded bg-[var(--color-bg-surface)] border border-[var(--color-border)] text-[var(--color-text-secondary)]">
                    {fallbackEnv}
                </code>
            </div>
        </div>
    );
}

export function AllowListEditor({
    label,
    description,
    placeholder,
    values,
    onChange,
    numeric = false,
}: {
    label: string;
    description: string;
    placeholder: string;
    values: string[];
    onChange: (values: string[]) => void;
    numeric?: boolean;
}) {
    const { t } = useTranslation();
    const [input, setInput] = useState("");
    const addValue = () => {
        const trimmed = input.trim();
        if (!trimmed) return;
        if (numeric && (!/^-?\d+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed)))) return;
        if (values.includes(trimmed)) return;
        onChange([...values, trimmed]);
        setInput("");
    };

    return (
        <div>
            <label className={labelClasses}>
                <Shield size={12} className="inline mr-1" />
                {label}
            </label>
            <div className="text-xs text-[var(--color-text-muted)] mb-2">
                {description}
            </div>
            <div className="flex gap-2 mb-2">
                <input
                    type="text"
                    value={input}
                    onChange={e => setInput(e.target.value)}
                    onKeyDown={e => e.key === "Enter" && addValue()}
                    placeholder={placeholder}
                    className={clsx(inputClasses, "flex-1")}
                />
                <motion.button
                    whileTap={{ scale: 0.95 }}
                    onClick={addValue}
                    className="px-3 py-2 rounded-md text-xs font-heading
                        bg-[var(--color-bg-surface)] border border-[var(--color-border)]
                        hover:border-[var(--color-accent)] transition-colors"
                >
                    {t("telegram.whitelist.add")}
                </motion.button>
            </div>
            {values.length > 0 && (
                <div className="flex flex-wrap gap-2">
                    {values.map(value => (
                        <span
                            key={value}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs
                                bg-[var(--color-bg-surface)] border border-[var(--color-border)]"
                        >
                            {value}
                            <button
                                onClick={() => onChange(values.filter(item => item !== value))}
                                className="text-[var(--color-text-muted)] hover:text-red-400 transition-colors ml-1"
                                aria-label={t("common.actions.delete")}
                                title={t("common.actions.delete")}
                            >
                                <X size={10} strokeWidth={1.8} />
                            </button>
                        </span>
                    ))}
                </div>
            )}
        </div>
    );
}

export function CharacterSelect({
    value,
    options,
    onChange,
}: {
    value?: string | null;
    options: SelectOption[];
    onChange: (value?: string) => void;
}) {
    const { t } = useTranslation();
    return (
        <div>
            <label className={labelClasses}>{t("telegram.character_id.label")}</label>
            <Select
                value={value ?? ""}
                onChange={v => onChange(v || undefined)}
                options={options}
            />
            <div className="text-xs text-[var(--color-text-muted)] mt-1">
                {t("bot.character_hint")}
            </div>
        </div>
    );
}
