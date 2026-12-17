// pattern: Imperative Shell

import { useState, useEffect, useMemo, useRef } from 'react';
import { motion } from 'framer-motion';
import { clsx } from 'clsx';
import { Download, Upload, Loader2, Check, AlertTriangle, Database, FileJson, Clock, FolderOpen, Trash2, Play } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { save, open, open as openDialog } from '@tauri-apps/plugin-dialog';
import { exportData, previewImport, importData, getAutoBackupConfig, saveAutoBackupConfig, runAutoBackupNow, listCharacters } from '../../../lib/kokoro-bridge';
import type { ImportPreview, AutoBackupConfig, CharacterRecord } from '../../../lib/kokoro-bridge';
import { migrateLegacyCharactersToSqlite } from '../../../lib/legacy-character-migration';
import { sectionHeadingClasses, labelClasses } from '../../styles/settings-primitives';
import { isAutoBackupConfigDirty } from '../settings-dirty-check';
import { Select } from '../../../components/ui/select';
import { backupCredentialWarningKey, buildManualExportOptions, type BackupResourceMode } from './backup-resource-options';
import {
    buildCharacterPlan,
    defaultCharacterTargets,
    IGNORE_CHARACTER_TARGET,
    NEW_CHARACTER_TARGET,
    type CharacterTargets,
} from './backup-character-mapping';

import { formatBytes } from "@/lib/utils";

export interface BackupTabProps {
    autoBackupConfig?: AutoBackupConfig | null;
    savedAutoBackupConfig?: AutoBackupConfig | null;
    settingsWritePending?: boolean;
    runSettingsWrite?: (action: () => Promise<void>) => Promise<void>;
    loading?: boolean;
    onAutoBackupConfigChange?: (cfg: AutoBackupConfig) => void;
    onAutoBackupSaved?: (cfg: AutoBackupConfig) => void;
}

export function BackupTab({
    autoBackupConfig,
    savedAutoBackupConfig,
    settingsWritePending = false,
    runSettingsWrite = action => action(),
    loading = false,
    onAutoBackupConfigChange,
    onAutoBackupSaved,
}: BackupTabProps = {}) {
    const { t } = useTranslation();

    // Export state
    const [exporting, setExporting] = useState(false);
    const [exportResult, setExportResult] = useState<{ size: string; stats: string } | null>(null);
    const [exportError, setExportError] = useState<string | null>(null);
    const [backupResourceMode, setBackupResourceMode] = useState<BackupResourceMode>('data-only');

    // Import state
    const selectionId = useRef(0);
    const [selection, setSelection] = useState<{ path: string; preview: ImportPreview } | null>(null);
    const preview = selection?.preview;
    const [importing, setImporting] = useState(false);
    const [importDone, setImportDone] = useState<{ message: string; reloadRequired: boolean } | null>(null);
    const [importError, setImportError] = useState<string | null>(null);

    // Import options
    const [importDb, setImportDb] = useState(true);
    const [importConfigs, setImportConfigs] = useState(true);
    const [conflictStrategy, setConflictStrategy] = useState<"skip" | "overwrite">("overwrite");
    const [localCharacters, setLocalCharacters] = useState<ReadonlyArray<Pick<CharacterRecord, "id" | "name">>>([]);
    const [characterTargets, setCharacterTargets] = useState<CharacterTargets>({});

    const characterTargetOptions = useMemo(() => [
        { value: NEW_CHARACTER_TARGET, label: t('settings.backup.character_target_new') },
        ...localCharacters.map(local => ({
            value: local.id,
            label: t('settings.backup.character_target_merge', { name: local.name }),
        })),
        { value: IGNORE_CHARACTER_TARGET, label: t('settings.backup.character_target_ignore') },
    ], [localCharacters, t]);

    function optionsForCharacter(id: string) {
        const original = localCharacters.find(local => local.id === id);
        if (!original) return characterTargetOptions;
        return [
            { value: id, label: t('settings.backup.character_target_existing_id', { name: original.name }) },
            ...characterTargetOptions.filter(option => option.value !== id && option.value !== NEW_CHARACTER_TARGET),
        ];
    }

    const ignoredCharacterCount = useMemo(
        () => Object.values(characterTargets).filter(target => target === IGNORE_CHARACTER_TARGET).length,
        [characterTargets],
    );

    // Auto backup state
    const [internalAutoBackup, setInternalAutoBackup] = useState<AutoBackupConfig>({
        enabled: false,
        backup_dir: '',
        interval_days: 1,
        auto_cleanup: false,
        keep_days: 30,
    });
    const isControlledAutoBackup = autoBackupConfig !== undefined && autoBackupConfig !== null;
    const autoBackup = isControlledAutoBackup ? autoBackupConfig : internalAutoBackup;

    // Run Now reads the saved configuration, not the draft shown in this tab.
    const [internalSaved, setInternalSaved] = useState(autoBackupConfig);
    const baseline = savedAutoBackupConfig === undefined ? internalSaved : savedAutoBackupConfig;
    const dirty = isAutoBackupConfigDirty(baseline, autoBackup);

    const setAutoBackup = (update: AutoBackupConfig | ((prev: AutoBackupConfig) => AutoBackupConfig)) => {
        const next = typeof update === 'function' ? update(autoBackup) : update;
        setInternalAutoBackup(next);
        setRunNowResult(null);
        setAutoBackupSaved(false);
        onAutoBackupConfigChange?.(next);
    };

    const [autoBackupSaved, setAutoBackupSaved] = useState(false);
    const [autoBackupError, setAutoBackupError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [runningNow, setRunningNow] = useState(false);
    const busy = settingsWritePending || saving || runningNow;
    const [runNowResult, setRunNowResult] = useState<{ path: string; config: AutoBackupConfig } | null>(null);

    useEffect(() => {
        if (loading || isControlledAutoBackup) return;
        let active = true;
        getAutoBackupConfig().then(cfg => {
            if (!active) return;
            setInternalAutoBackup(cfg);
            setInternalSaved(cfg);
        }).catch(() => {});
        return () => { active = false; };
    }, [loading, isControlledAutoBackup]);

    const handleSaveAutoBackup = async () => {
        setSaving(true);
        setAutoBackupError(null);
        setAutoBackupSaved(false);
        try {
            await saveAutoBackupConfig(autoBackup);
            setInternalSaved(autoBackup);
            setAutoBackupSaved(true);
            onAutoBackupSaved?.(autoBackup);
            setTimeout(() => setAutoBackupSaved(false), 2000);
        } catch (e: any) {
            setAutoBackupError(typeof e === 'string' ? e : (e?.message ?? JSON.stringify(e)));
        } finally {
            setSaving(false);
        }
    };

    const handlePickDir = async () => {
        const dir = await openDialog({ directory: true, multiple: false });
        if (dir && typeof dir === 'string') {
            setAutoBackup(prev => ({ ...prev, backup_dir: dir }));
        }
    };

    const handleRunNow = async () => {
        setRunningNow(true);
        setRunNowResult(null);
        setAutoBackupError(null);
        try {
            const path = await runAutoBackupNow();
            setRunNowResult({ path, config: autoBackup });
        } catch (e: any) {
            setAutoBackupError(typeof e === 'string' ? e : (e?.message ?? JSON.stringify(e)));
        } finally {
            setRunningNow(false);
        }
    };

    const handleExport = async () => {
        setExporting(true);
        setExportResult(null);
        setExportError(null);
        try {
            const filePath = await save({
                defaultPath: `kokoro-backup-${new Date().toISOString().slice(0, 10)}.kokoro`,
                filters: [{ name: 'Kokoro Backup', extensions: ['kokoro'] }],
            });
            if (!filePath) { setExporting(false); return; }

            // 序列化角色数据：从 SQLite 读文字数据，从 IndexedDB 匹配头像
            await migrateLegacyCharactersToSqlite();
            const result = await exportData(
                filePath,
                buildManualExportOptions(backupResourceMode),
            );
            setExportResult({
                size: formatBytes(result.size_bytes),
                stats: t('settings.backup.export_stats', {
                    memories: result.stats.memories,
                    conversations: result.stats.conversations,
                    configs: result.stats.configs,
                }),
            });
        } catch (e: any) {
            setExportError(typeof e === 'string' ? e : (e?.message ?? JSON.stringify(e)));
        } finally {
            setExporting(false);
        }
    };

    const handleSelectImport = async () => {
        // Opening a new picker supersedes every pending step, even if it is cancelled.
        const id = ++selectionId.current;
        setSelection(null);
        setImportDone(null);
        setImportError(null);
        try {
            const filePath = await open({
                filters: [{ name: 'Kokoro Backup', extensions: ['kokoro'] }],
                multiple: false,
            });
            if (!filePath || id !== selectionId.current) return;
            const path = typeof filePath === 'string' ? filePath : filePath[0];
            const p = await previewImport(path);
            if (id !== selectionId.current) return;

            // A failed lookup is not an empty local library. Keep the mapping
            // unavailable and let the existing preview error path offer a retry.
            const characters = p.has_database && p.characters?.length
                ? await listCharacters()
                : [];
            if (id !== selectionId.current) return;
            setLocalCharacters(characters);
            setCharacterTargets(defaultCharacterTargets(p.characters ?? [], characters));
            setImportDb(p.has_database);
            setImportConfigs(p.has_configs);
            setSelection({ path, preview: p });
        } catch (e: any) {
            if (id !== selectionId.current) return;
            const msg = typeof e === 'string' ? e : (e?.message ?? JSON.stringify(e));
            setImportError(msg);
        }
    };

    const handleImport = async () => {
        if (!selection || importing) return;
        setImporting(true);
        setImportError(null);
        setImportDone(null);
        try {
            // Phase 1: make sure any legacy IndexedDB characters reached SQLite
            // before the restore replaces the tables they live in.
            if (importDb) {
                await migrateLegacyCharactersToSqlite();
            }

            // Backup restore is app-wide and commits SQLite atomically. The backup's
            // own `characters` rows are authoritative, except for the characters the
            // user explicitly routed into an existing local instance.
            // App startup recovers the committed runtime after the reload below.
            const plan = importDb
                ? buildCharacterPlan(characterTargets)
                : { merges: [], ignored: [] };
            const result = await importData(selection.path, {
                import_database: importDb,
                import_configs: importConfigs,
                conflict_strategy: conflictStrategy,
                character_merges: plan.merges,
                ignored_characters: plan.ignored,
            });

            const notes: string[] = [];
            if (result.merged_characters) {
                notes.push(t('settings.backup.merged_characters', { count: result.merged_characters }));
            }
            if (result.ignored_characters) {
                notes.push(t('settings.backup.ignored_characters', { count: result.ignored_characters }));
            }
            if (result.skipped_memories) {
                notes.push(t('settings.backup.skipped_memories', { count: result.skipped_memories }));
            }

            const legacyTelegramSkip = result.legacy_telegram_config_skip_reason;
            if (legacyTelegramSkip) {
                notes.push(t('settings.backup.legacy_telegram_skipped.' + legacyTelegramSkip));
            }

            const summary = t('settings.backup.import_stats', {
                memories: result.imported_memories,
                conversations: result.imported_conversations,
                configs: result.imported_configs,
            }) + `\n${t('settings.backup.restored_characters', { count: result.imported_characters })}`;

            setImportDone({
                message: notes.length > 0 ? `${summary}\n\n${notes.join('\n')}` : summary,
                reloadRequired: Boolean(legacyTelegramSkip && (importDb || result.imported_configs > 0)),
            });
            setSelection(null);
            if (!legacyTelegramSkip) setTimeout(() => window.location.reload(), 1500);
        } catch (e: any) {
            const msg = typeof e === 'string' ? e : (e?.message ?? JSON.stringify(e));
            setImportError(msg);
        } finally {
            setImporting(false);
        }
    };

    const toggleClasses = clsx(
        "relative w-9 h-5 rounded-full transition-colors cursor-pointer",
        "after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:w-4 after:h-4 after:rounded-full after:bg-white after:transition-transform"
    );

    return (
        <div className="space-y-6">
            {/* Auto Backup Section */}
            <div>
                <div className={clsx(sectionHeadingClasses, "mb-3")}>{t('settings.backup.auto_title')}</div>
                <p className="text-xs text-[var(--color-text-muted)] mb-4">{t('settings.backup.auto_desc')}</p>

                {loading ? (
                    <div className="flex items-center gap-2 py-4 text-xs text-[var(--color-text-muted)]">
                        <Loader2 size={14} className="animate-spin" />
                        <span>{t('settings.backup.auto_loading', 'Loading auto backup configuration...')}</span>
                    </div>
                ) : (
                    <div className="space-y-3">
                        {/* Enable toggle */}
                        <label className="flex items-center gap-2 text-xs text-[var(--color-text-primary)] cursor-pointer">
                            <input type="checkbox" checked={autoBackup.enabled}
                                onChange={e => setAutoBackup(prev => ({ ...prev, enabled: e.target.checked }))}
                                className={clsx(toggleClasses, autoBackup.enabled ? "bg-[var(--color-accent)]" : "bg-[var(--color-border)]")}
                                style={{ appearance: 'none' }}
                            />
                            {t('settings.backup.auto_enable')}
                        </label>

                    {autoBackup.enabled && (
                        <div className="space-y-3 pl-1">
                            {/* Backup dir */}
                            <div>
                                <div className="text-xs text-[var(--color-text-muted)] mb-1">{t('settings.backup.auto_dir')}</div>
                                <div className="flex gap-2 items-center">
                                    <input
                                        type="text"
                                        readOnly
                                        value={autoBackup.backup_dir}
                                        placeholder={t('settings.backup.auto_dir_placeholder')}
                                        className="flex-1 px-3 py-1.5 rounded text-xs bg-black/30 border border-[var(--color-border)] text-[var(--color-text-secondary)] cursor-default"
                                    />
                                    <button onClick={handlePickDir}
                                        className="flex items-center gap-1.5 px-3 py-1.5 rounded text-xs border border-[var(--color-border)] text-[var(--color-text-muted)] hover:text-[var(--color-accent)] hover:border-[var(--color-accent)] transition-colors">
                                        <FolderOpen size={12} />
                                        {t('settings.backup.auto_dir_pick')}
                                    </button>
                                </div>
                            </div>

                            {/* Interval */}
                            <div>
                                <div className="text-xs text-[var(--color-text-muted)] mb-1">{t('settings.backup.auto_interval')}</div>
                                <div className="flex gap-1.5">
                                    {[1, 2, 3, 7].map(d => (
                                        <button key={d} onClick={() => setAutoBackup(prev => ({ ...prev, interval_days: d }))}
                                            className={clsx(
                                                "px-3 py-1.5 rounded text-xs font-heading transition-colors",
                                                autoBackup.interval_days === d
                                                    ? "bg-[var(--color-accent)] text-black"
                                                    : "bg-black/30 text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]"
                                            )}>
                                            {t('settings.backup.auto_interval_days', { count: d })}
                                        </button>
                                    ))}
                                </div>
                            </div>

                            {/* Auto cleanup */}
                            <label className="flex items-center gap-2 text-xs text-[var(--color-text-primary)] cursor-pointer">
                                <input type="checkbox" checked={autoBackup.auto_cleanup}
                                    onChange={e => setAutoBackup(prev => ({ ...prev, auto_cleanup: e.target.checked }))}
                                    className={clsx(toggleClasses, autoBackup.auto_cleanup ? "bg-[var(--color-accent)]" : "bg-[var(--color-border)]")}
                                    style={{ appearance: 'none' }}
                                />
                                {t('settings.backup.auto_cleanup')}
                            </label>

                            {autoBackup.auto_cleanup && (
                                <div className="flex items-center gap-2 pl-1">
                                    <Trash2 size={12} className="text-[var(--color-text-muted)]" />
                                    <span className="text-xs text-[var(--color-text-muted)]">{t('settings.backup.auto_keep_prefix')}</span>
                                    <input
                                        type="number"
                                        min={1} max={365}
                                        value={autoBackup.keep_days}
                                        onChange={e => {
                                            const days = Math.trunc(e.currentTarget.valueAsNumber || 1);
                                            setAutoBackup(prev => ({ ...prev, keep_days: Math.min(365, Math.max(1, days)) }));
                                        }}
                                        className="w-16 px-2 py-1 rounded text-xs bg-black/30 border border-[var(--color-border)] text-[var(--color-text-primary)] text-center"
                                    />
                                    <span className="text-xs text-[var(--color-text-muted)]">{t('settings.backup.auto_keep_suffix')}</span>
                                </div>
                            )}
                        </div>
                    )}

                    {/* Save + Run Now */}
                    <div className="flex gap-2 pt-1">
                        <motion.button whileHover={{ scale: 1.02 }} whileTap={{ scale: 0.98 }}
                            onClick={() => void runSettingsWrite(handleSaveAutoBackup)}
                            disabled={busy}
                            className={clsx(
                                "flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-heading font-semibold tracking-wider",
                                "bg-[var(--color-accent)] text-black enabled:hover:bg-white transition-colors disabled:opacity-50"
                            )}>
                            {autoBackupSaved && !dirty ? <Check size={14} /> : <Clock size={14} />}
                            {autoBackupSaved && !dirty ? t('common.actions.saved') : t('common.actions.save')}
                        </motion.button>

                        {autoBackup.enabled && autoBackup.backup_dir && (
                            <motion.button whileHover={{ scale: 1.02 }} whileTap={{ scale: 0.98 }}
                                onClick={() => void runSettingsWrite(handleRunNow)}
                                disabled={busy || dirty}
                                className={clsx(
                                    "flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-heading font-semibold tracking-wider",
                                    "border border-[var(--color-border)] text-[var(--color-text-secondary)]",
                                    "hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] transition-colors",
                                    "disabled:opacity-50 disabled:cursor-not-allowed"
                                )}>
                                {runningNow ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
                                {t('settings.backup.auto_run_now')}
                            </motion.button>
                        )}
                    </div>

                    {dirty && autoBackup.enabled && autoBackup.backup_dir && (
                        <p className="text-xs text-[var(--color-text-muted)]">{t('settings.backup.auto_save_first')}</p>
                    )}
                    {runNowResult && !isAutoBackupConfigDirty(runNowResult.config, autoBackup) && (
                        <div className="flex items-start gap-2 text-xs text-[var(--color-accent)]">
                            <Check size={14} className="mt-0.5 shrink-0" />
                            <span>{t('settings.backup.auto_run_success', { path: runNowResult.path })}</span>
                        </div>
                    )}
                    {autoBackupError && (
                        <div className="flex items-start gap-2 text-xs text-red-400">
                            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                            <span>{autoBackupError}</span>
                        </div>
                    )}
                </div>
                )}
            </div>

            <div className="border-t border-[var(--color-border)]" />

            {/* Export Section */}
            <div>
                <div className={clsx(sectionHeadingClasses, "mb-3")}>{t('settings.backup.export_title')}</div>
                <p className="text-xs text-[var(--color-text-muted)] mb-4">{t('settings.backup.export_desc')}</p>
                <label className="mb-2 flex items-center gap-2 text-xs text-[var(--color-text-primary)] cursor-pointer">
                    <input
                        type="checkbox"
                        checked={backupResourceMode === 'include-resources'}
                        onChange={(event) => setBackupResourceMode(
                            event.target.checked ? 'include-resources' : 'data-only',
                        )}
                    />
                    {t('settings.backup.include_character_resources')}
                </label>
                <div className="mb-4 flex items-start gap-2 text-xs text-amber-300">
                    <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                    <span>{t(backupCredentialWarningKey)}</span>
                </div>
                <motion.button
                    whileHover={{ scale: 1.02 }}
                    whileTap={{ scale: 0.98 }}
                    onClick={handleExport}
                    disabled={exporting}
                    className={clsx(
                        "flex items-center gap-2 px-4 py-2.5 rounded-lg text-sm font-heading font-semibold tracking-wider",
                        "bg-[var(--color-accent)] text-black hover:bg-white transition-colors",
                        "disabled:opacity-50 disabled:cursor-not-allowed"
                    )}
                >
                    {exporting ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />}
                    {exporting ? t('settings.backup.exporting') : t('settings.backup.export_button')}
                </motion.button>
                {exportResult && (
                    <div className="mt-3 flex items-start gap-2 text-xs text-[var(--color-accent)]">
                        <Check size={14} className="mt-0.5 shrink-0" />
                        <span>{t('settings.backup.export_success', { size: exportResult.size })} — {exportResult.stats}</span>
                    </div>
                )}
                {exportError && (
                    <div className="mt-3 flex items-start gap-2 text-xs text-red-400">
                        <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                        <span>{exportError}</span>
                    </div>
                )}
            </div>

            <div className="border-t border-[var(--color-border)]" />

            {/* Import Section */}
            <div>
                <div className={clsx(sectionHeadingClasses, "mb-3")}>{t('settings.backup.import_title')}</div>
                <p className="text-xs text-[var(--color-text-muted)] mb-4">{t('settings.backup.import_desc')}</p>
                <motion.button
                    whileHover={{ scale: 1.02 }}
                    whileTap={{ scale: 0.98 }}
                    onClick={handleSelectImport}
                    disabled={importing || importDone?.reloadRequired}
                    className={clsx(
                        "flex items-center gap-2 px-4 py-2.5 rounded-lg text-sm font-heading font-semibold tracking-wider",
                        "border border-[var(--color-border)] text-[var(--color-text-secondary)]",
                        "hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] transition-colors"
                    )}
                >
                    <Upload size={16} />
                    {t('settings.backup.import_button')}
                </motion.button>

                {/* Preview */}
                {preview && (
                    <div className="mt-4 p-4 rounded-lg bg-black/30 border border-[var(--color-border)] space-y-4">
                        <div className="text-xs text-[var(--color-text-muted)]">
                            {t('settings.backup.preview_created', { date: new Date(preview.manifest.created_at).toLocaleString() })}
                            {' · v'}{preview.manifest.app_version}
                        </div>

                        {/* Stats */}
                        <div className="flex gap-4 text-xs">
                            {preview.has_database && (
                                <div className="flex items-center gap-1.5 text-[var(--color-text-secondary)]">
                                    <Database size={12} />
                                    <span>{preview.stats.memories} {t('settings.backup.memories')} · {preview.stats.conversations} {t('settings.backup.conversations')}</span>
                                </div>
                            )}
                            {preview.has_configs && (
                                <div className="flex items-center gap-1.5 text-[var(--color-text-secondary)]">
                                    <FileJson size={12} />
                                    <span>{preview.config_files.length} {t('settings.backup.config_files')}</span>
                                </div>
                            )}
                        </div>

                        {/* Options */}
                        <div className="space-y-2">
                            {preview.has_database && (
                                <label className="flex items-center gap-2 text-xs text-[var(--color-text-primary)] cursor-pointer">
                                    <input type="checkbox" checked={importDb} onChange={e => setImportDb(e.target.checked)}
                                        className={clsx(toggleClasses, importDb ? "bg-[var(--color-accent)]" : "bg-[var(--color-border)]")}
                                        style={{ appearance: 'none' }}
                                    />
                                    {t('settings.backup.option_database')}
                                </label>
                            )}
                            {preview.has_configs && (
                                <label className="flex items-center gap-2 text-xs text-[var(--color-text-primary)] cursor-pointer">
                                    <input type="checkbox" checked={importConfigs} onChange={e => setImportConfigs(e.target.checked)}
                                        className={clsx(toggleClasses, importConfigs ? "bg-[var(--color-accent)]" : "bg-[var(--color-border)]")}
                                        style={{ appearance: 'none' }}
                                    />
                                    {t('settings.backup.option_configs')}
                                </label>
                            )}
                        </div>

                        {/* Character ownership */}
                        {importDb && (preview.characters?.length ?? 0) > 0 && (
                            <div className="space-y-3">
                                <div className="space-y-1">
                                    <div className="text-xs text-[var(--color-text-muted)] font-semibold">
                                        {t('settings.backup.character_mapping_label')}
                                    </div>
                                    <p className="text-[11px] text-[var(--color-text-muted)]">
                                        {t('settings.backup.character_mapping_hint')}
                                    </p>
                                </div>
                                {preview.characters.map(character => (
                                    <div key={character.id}>
                                        <label className={labelClasses}>{character.name}</label>
                                        <Select
                                            value={characterTargets[character.id] ?? NEW_CHARACTER_TARGET}
                                            onChange={value => setCharacterTargets(prev => ({
                                                ...prev,
                                                [character.id]: value,
                                            }))}
                                            options={optionsForCharacter(character.id)}
                                        />
                                        <div className="text-xs text-[var(--color-text-muted)] mt-1">
                                            {t('settings.backup.character_data_summary', {
                                                memories: character.memory_count,
                                                conversations: character.conversation_count,
                                            })}
                                        </div>
                                    </div>
                                ))}
                                {ignoredCharacterCount > 0 && (
                                    <div className="flex items-start gap-2 text-[11px] text-amber-300">
                                        <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                                        <span>{t('settings.backup.character_ignore_warning')}</span>
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Conflict strategy */}
                        <div className="space-y-1">
                            <div className="text-xs text-[var(--color-text-muted)] font-semibold">{t('settings.backup.conflict_label')}</div>
                            <div className="flex gap-2">
                                {(["overwrite", "skip"] as const).map(s => (
                                    <button key={s} onClick={() => setConflictStrategy(s)}
                                        aria-pressed={conflictStrategy === s}
                                        disabled={importing}
                                        className={clsx(
                                            "px-3 py-1.5 rounded text-xs font-heading transition-colors",
                                            conflictStrategy === s
                                                ? "bg-[var(--color-accent)] text-black"
                                                : "bg-black/30 text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]"
                                        )}
                                    >
                                        {t(`settings.backup.conflict_${s}`)}
                                    </button>
                                ))}
                            </div>
                            {importDb && conflictStrategy === "overwrite" && (
                                <p className="flex items-start gap-2 text-xs text-amber-300">
                                    <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
                                    {t('settings.backup.overwrite_history_warning')}
                                </p>
                            )}
                        </div>

                        {/* Confirm */}
                        <motion.button
                            whileHover={{ scale: 1.02 }}
                            whileTap={{ scale: 0.98 }}
                            onClick={handleImport}
                            disabled={importing || (!importDb && !importConfigs)}
                            className={clsx(
                                "flex items-center gap-2 px-4 py-2.5 rounded-lg text-sm font-heading font-semibold tracking-wider",
                                "bg-[var(--color-accent)] text-black hover:bg-white transition-colors",
                                "disabled:opacity-50 disabled:cursor-not-allowed"
                            )}
                        >
                            {importing ? <Loader2 size={16} className="animate-spin" /> : <Upload size={16} />}
                            {importing ? t('settings.backup.importing') : t('settings.backup.confirm_import')}
                        </motion.button>
                    </div>
                )}

                {importDone && (
                    <div className="mt-3 flex items-start gap-2 text-xs text-[var(--color-accent)]">
                        <Check size={14} className="mt-0.5 shrink-0" />
                        <div>
                            <p role="status" className="whitespace-pre-wrap">{importDone.message}</p>
                            {importDone.reloadRequired && (
                                <button
                                    type="button"
                                    onClick={() => window.location.reload()}
                                    className="mt-2 rounded-md border border-current px-2 py-1"
                                >
                                    {t('settings.backup.reload_now')}
                                </button>
                            )}
                        </div>
                    </div>
                )}
                {importError && (
                    <div className="mt-3 flex items-start gap-2 text-xs text-red-400">
                        <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                        <span>{importError}</span>
                    </div>
                )}
            </div>
        </div>
    );
}
