import React, { useState, useEffect, useId, useLayoutEffect, useRef } from 'react';
import { useActionDialog } from '@/ui/widgets/ActionDialog';
import { motion } from 'framer-motion';
import { clsx } from 'clsx';
import { Shield, Download, Upload, Trash2, Save, Check, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getJailbreakPrompt, setJailbreakPrompt } from '../../../lib/kokoro-bridge';
import { save, open } from '@tauri-apps/plugin-dialog';
import { writeTextFile, readTextFile } from '@tauri-apps/plugin-fs';
import { inputClasses, labelClasses } from '../../styles/settings-primitives';

export interface JailbreakTabProps {
    value?: string;
    loading?: boolean;
    onChange?: (prompt: string) => void;
    onSaveSuccess?: (prompt: string) => void;
}

export const JailbreakTab: React.FC<JailbreakTabProps> = ({
    value,
    loading: loadingProp,
    onChange,
    onSaveSuccess,
}) => {
    const { t } = useTranslation();
    const editorId = useId();
    const { ask, dialog } = useActionDialog();
    const [internalPrompt, setInternalPrompt] = useState('');
    const [internalLoading, setInternalLoading] = useState(value === undefined);
    const loading = loadingProp !== undefined ? loadingProp : internalLoading;
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(false);
    const [actionFailed, setActionFailed] = useState(false);

    const isControlled = value !== undefined;
    const prompt = isControlled ? value : internalPrompt;
    const latestPrompt = useRef(prompt);
    useLayoutEffect(() => { latestPrompt.current = prompt; }, [prompt]);

    useEffect(() => {
        if (!isControlled) {
            loadPrompt();
        }
    }, [isControlled]);

    const loadPrompt = async () => {
        try {
            const loaded = await getJailbreakPrompt();
            setInternalPrompt(loaded);
        } catch (error) {
            console.error('Failed to load jailbreak prompt:', error);
            setActionFailed(true);
        } finally {
            setInternalLoading(false);
        }
    };

    const handlePromptChange = (next: string) => {
        setInternalPrompt(next);
        onChange?.(next);
    };

    const handleSave = async () => {
        setActionFailed(false);
        setSaving(true);
        setSaved(false);
        try {
            await setJailbreakPrompt(prompt);
            setSaved(true);
            onSaveSuccess?.(prompt);
            setTimeout(() => setSaved(false), 2000);
        } catch (error) {
            console.error('Failed to save jailbreak prompt:', error);
            setActionFailed(true);
        } finally {
            setSaving(false);
        }
    };

    const handleExport = async () => {
        setActionFailed(false);
        try {
            const filePath = await save({
                defaultPath: 'jailbreak_prompt.txt',
                filters: [{ name: 'Text', extensions: ['txt'] }],
            });

            if (filePath) {
                await writeTextFile(filePath, prompt);
            }
        } catch (error) {
            console.error('Failed to export prompt:', error);
            setActionFailed(true);
        }
    };

    const handleImport = async () => {
        setActionFailed(false);
        try {
            const selected = await open({
                multiple: false,
                filters: [{ name: 'Text', extensions: ['txt'] }],
            });

            if (selected && typeof selected === 'string') {
                const content = await readTextFile(selected);
                handlePromptChange(content);
            }
        } catch (error) {
            console.error('Failed to import prompt:', error);
            setActionFailed(true);
        }
    };

    const handleClear = async () => {
        if (!prompt) return;
        const result = await ask({
            title: t('settings.jailbreak.clearConfirm'),
            confirmLabel: t('settings.jailbreak.clear'),
            cancelLabel: t('common.actions.cancel'),
            danger: true,
        });
        if (result !== null && latestPrompt.current === prompt) {
            handlePromptChange('');
        }
    };

    if (loading) {
        return (
            <div className="flex items-center justify-center py-12">
                <Loader2 size={20} className="animate-spin text-[var(--color-text-muted)]" />
            </div>
        );
    }

    return (
        <div className="settings-stack">
            {dialog}
            <div className="settings-section space-y-4">
            {/* Header */}
            <div className="flex items-start gap-3">
                <Shield size={20} className="text-[var(--color-accent)] mt-1 flex-shrink-0" />
                <div className="flex-1">
                    <h3 className="text-xs font-heading font-semibold text-[var(--color-text-primary)] mb-1 uppercase tracking-wider">
                        {t('settings.jailbreak.title')}
                    </h3>
                    <p className="text-xs text-[var(--color-text-secondary)] leading-relaxed font-body">
                        {t('settings.jailbreak.description')}
                    </p>
                </div>
            </div>

            {/* Prompt Editor */}
            <div className="space-y-2">
                <label htmlFor={editorId} className={labelClasses}>
                    {t('settings.jailbreak.promptLabel')}
                </label>
                <textarea
                    id={editorId}
                    rows={8}
                    value={prompt}
                    onChange={(e) => handlePromptChange(e.target.value)}
                    className={clsx(
                        inputClasses,
                        'jailbreak-prompt-editor !font-mono text-xs'
                    )}
                />
                <div className="flex items-center justify-between text-xs">
                    <span className="text-[var(--color-text-muted)] font-body">
                        {t('settings.jailbreak.charCount', { count: prompt.length })}
                    </span>
                </div>
            </div>

            {/* Action Buttons */}
            <div className="settings-actions">
                <motion.button
                    onClick={handleSave}
                    disabled={saving}
                    whileHover={{ scale: 1.02 }}
                    whileTap={{ scale: 0.98 }}
                    className={clsx(
                        'flex items-center gap-2 px-4 py-2 rounded-lg font-heading font-semibold text-xs uppercase tracking-wider transition-all',
                        saved
                            ? 'bg-[var(--color-accent)]/20 text-[var(--color-accent)] border border-[var(--color-accent)]/30'
                            : 'bg-[var(--color-accent)] text-white hover:bg-[var(--color-accent-hover)]',
                        saving && 'opacity-50 cursor-not-allowed'
                    )}
                >
                    {saving ? (
                        <Loader2 size={14} className="animate-spin" />
                    ) : saved ? (
                        <Check size={14} />
                    ) : (
                        <Save size={14} />
                    )}
                    {saved
                        ? t('settings.jailbreak.saved')
                        : saving
                        ? t('settings.jailbreak.saving')
                        : t('settings.jailbreak.save')}
                </motion.button>

                <motion.button
                    onClick={handleExport}
                    whileHover={{ scale: 1.02 }}
                    whileTap={{ scale: 0.98 }}
                    className="flex items-center gap-2 px-4 py-2 rounded-lg font-heading font-semibold text-xs uppercase tracking-wider bg-[var(--color-bg-tertiary)] text-[var(--color-text-primary)] border border-[var(--color-border)] hover:bg-[var(--color-bg-secondary)] transition-all"
                >
                    <Download size={14} />
                    {t('settings.jailbreak.export')}
                </motion.button>

                <motion.button
                    onClick={handleImport}
                    whileHover={{ scale: 1.02 }}
                    whileTap={{ scale: 0.98 }}
                    className="flex items-center gap-2 px-4 py-2 rounded-lg font-heading font-semibold text-xs uppercase tracking-wider bg-[var(--color-bg-tertiary)] text-[var(--color-text-primary)] border border-[var(--color-border)] hover:bg-[var(--color-bg-secondary)] transition-all"
                >
                    <Upload size={14} />
                    {t('settings.jailbreak.import')}
                </motion.button>

                <motion.button
                    onClick={handleClear}
                    whileHover={{ scale: 1.02 }}
                    whileTap={{ scale: 0.98 }}
                    className="flex items-center gap-2 px-4 py-2 rounded-lg font-heading font-semibold text-xs uppercase tracking-wider bg-transparent text-red-400 border border-red-500/30 hover:bg-red-500/10 transition-all"
                >
                    <Trash2 size={14} />
                    {t('settings.jailbreak.clear')}
                </motion.button>
            </div>

            {actionFailed && <p role="alert">{t("settings.workflow.actionFailed")}</p>}
            </div>
            {/* Example Section */}
            <div className="mt-6 p-4 rounded-lg bg-[var(--color-bg-tertiary)] border border-[var(--color-border)]">
                <h4 className="text-xs font-heading font-semibold text-[var(--color-text-primary)] mb-2 uppercase tracking-wider">
                    {t('settings.jailbreak.exampleTitle')}
                </h4>
                <pre className="text-xs text-[var(--color-text-secondary)] whitespace-pre-wrap !font-mono leading-relaxed overflow-x-auto">
                    {t('settings.jailbreak.exampleContent')}
                </pre>
            </div>
        </div>
    );
};
