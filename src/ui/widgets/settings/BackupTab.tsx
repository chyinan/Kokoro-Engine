// pattern: Imperative Shell

import { useState, useEffect, useId, useMemo, useRef, type ReactNode } from 'react';
import { Download, Upload, Loader2, Check, AlertTriangle, Database, FileJson, Clock, FolderOpen, Play, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { save, open, open as openDialog } from '@tauri-apps/plugin-dialog';
import { exportData, previewImport, importData, getAutoBackupConfig, saveAutoBackupConfig, runAutoBackupNow, listCharacters } from '../../../lib/kokoro-bridge';
import type { ImportPreview, AutoBackupConfig, CharacterRecord } from '../../../lib/kokoro-bridge';
import { migrateLegacyCharactersToSqlite } from '../../../lib/legacy-character-migration';
import { SettingsSwitchRow } from './SettingsSwitch';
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
import './backup-settings.css';

function BackupHeading({ id, icon: Icon, title, description }: { id: string; icon: LucideIcon; title: string; description: string }) {
    return (
        <header className="backup-heading">
            <span className="backup-heading-icon"><Icon size={18} aria-hidden="true" /></span>
            <div>
                <h3 id={id} className="settings-heading">{title}</h3>
                <p className="settings-description">{description}</p>
            </div>
        </header>
    );
}

function BackupFeedback({ id, kind, children }: { id?: string; kind: 'success' | 'warning' | 'error'; children: ReactNode }) {
    const Icon = kind === 'success' ? Check : AlertTriangle;
    return (
        <div id={id} className={'backup-feedback backup-feedback--' + kind}
            role={kind === 'error' ? 'alert' : kind === 'success' ? 'status' : undefined}>
            <Icon size={15} aria-hidden="true" />
            <div>{children}</div>
        </div>
    );
}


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
    const id = useId();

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
    const hasBackupFolder = typeof autoBackup.backup_dir === 'string' && autoBackup.backup_dir.trim().length > 0;
    const canRunNow = autoBackup.enabled && hasBackupFolder && !dirty && !busy;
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
        if (!canRunNow) return;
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
                message: [summary, ...notes, ...(result.imported_configs > 0
                    ? [t('settings.backup.restore_exit_completed')] : [])].join('\n'),
                reloadRequired: Boolean(legacyTelegramSkip && importDb && result.imported_configs === 0),
            });
            setSelection(null);
            // The native import owner closes the process after settings are
            // actually installed. A WebView reload must not race that exit.
            if (!legacyTelegramSkip && result.imported_configs === 0) {
                setTimeout(() => window.location.reload(), 1500);
            }
        } catch (e: any) {
            const msg = typeof e === 'string' ? e : (e?.message ?? JSON.stringify(e));
            setImportError(msg);
        } finally {
            setImporting(false);
        }
    };

    const scheduleRunHint = !autoBackup.enabled ? t('settings.backup.auto_run_disabled')
        : !hasBackupFolder ? t('settings.backup.auto_run_no_dir')
        : dirty ? t('settings.backup.auto_save_first')
        : t('settings.backup.auto_run_ready');
    const filename = selection?.path.split(/[\\/]/).pop();

    return (
        <div className="settings-stack backup-settings">
            <section className="settings-section backup-card" aria-labelledby={id + '-schedule'}>
                <BackupHeading id={id + '-schedule'} icon={Clock} title={t('settings.backup.auto_title')}
                    description={t('settings.backup.auto_desc')} />
                {loading ? (
                    <p className="backup-feedback settings-description" role="status">
                        <Loader2 size={15} className="animate-spin" aria-hidden="true" />
                        {t('settings.backup.auto_loading')}
                    </p>
                ) : (
                    <>
                        <SettingsSwitchRow label={t('settings.backup.auto_enable')} checked={autoBackup.enabled}
                            onClick={() => setAutoBackup(prev => ({ ...prev, enabled: !prev.enabled }))} />
                        {autoBackup.enabled && (
                            <div className="backup-schedule-fields">
                                <div className="backup-schedule-grid">
                                    <div className="backup-field">
                                        <label htmlFor={id + '-folder'} className="settings-caption">{t('settings.backup.auto_dir')}</label>
                                        <div className="backup-folder">
                                            <input id={id + '-folder'} type="text" readOnly value={autoBackup.backup_dir}
                                                placeholder={t('settings.backup.auto_dir_placeholder')} className="backup-input" />
                                            <button type="button" className="backup-action" onClick={handlePickDir}>
                                                <FolderOpen size={15} aria-hidden="true" />{t('settings.backup.auto_dir_pick')}
                                            </button>
                                        </div>
                                    </div>
                                    <fieldset className="backup-field backup-fieldset">
                                        <legend className="settings-caption">{t('settings.backup.auto_interval')}</legend>
                                        <div className="backup-choices">
                                            {[1, 2, 3, 7].map(days => (
                                                <button type="button" className="backup-choice" key={days}
                                                    aria-pressed={autoBackup.interval_days === days}
                                                    onClick={() => setAutoBackup(prev => ({ ...prev, interval_days: days }))}>
                                                    {t('settings.backup.auto_interval_days', { count: days })}
                                                </button>
                                            ))}
                                        </div>
                                    </fieldset>
                                </div>
                                <div className="backup-retention">
                                    <SettingsSwitchRow label={t('settings.backup.auto_cleanup')}
                                        description={t('settings.backup.auto_cleanup_desc')} checked={autoBackup.auto_cleanup}
                                        onClick={() => setAutoBackup(prev => ({ ...prev, auto_cleanup: !prev.auto_cleanup }))} />
                                    {autoBackup.auto_cleanup && (
                                        <div className="backup-retention-days">
                                            <label htmlFor={id + '-keep'} className="settings-caption">{t('settings.backup.auto_keep_days')}</label>
                                            <input id={id + '-keep'} type="number" min={1} max={365} value={autoBackup.keep_days} aria-describedby={id + '-keep-unit'}
                                                onChange={e => {
                                                    const days = Math.trunc(e.currentTarget.valueAsNumber || 1);
                                                    setAutoBackup(prev => ({ ...prev, keep_days: Math.min(365, Math.max(1, days)) }));
                                                }} className="backup-input" />
                                            <span id={id + '-keep-unit'} className="settings-description">{t('settings.backup.days_unit')}</span>
                                        </div>
                                    )}
                                </div>
                            </div>
                        )}
                        <div className="backup-action-bar">
                            <p id={id + '-run-hint'} className="settings-description">{scheduleRunHint}</p>
                            <div className="settings-actions">
                                <button type="button" className="backup-action backup-action--quiet"
                                    onClick={() => void runSettingsWrite(handleSaveAutoBackup)} disabled={busy || !dirty}>
                                    {saving ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> :
                                        autoBackupSaved && !dirty ? <Check size={15} aria-hidden="true" /> : null}
                                    {autoBackupSaved && !dirty ? t('common.actions.saved') : t('settings.backup.schedule_save')}
                                </button>
                                <button type="button" className="backup-action" aria-describedby={id + '-run-hint'}
                                    onClick={() => void runSettingsWrite(handleRunNow)}
                                    disabled={!canRunNow}>
                                    {runningNow ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
                                    {t('settings.backup.auto_run_now')}
                                </button>
                            </div>
                        </div>
                        {runNowResult && !isAutoBackupConfigDirty(runNowResult.config, autoBackup) && (
                            <BackupFeedback kind="success">{t('settings.backup.auto_run_success', { path: runNowResult.path })}</BackupFeedback>
                        )}
                        {autoBackupError && <BackupFeedback kind="error">{autoBackupError}</BackupFeedback>}
                    </>
                )}
            </section>

            <section className="settings-section backup-card" aria-labelledby={id + '-export'}>
                <BackupHeading id={id + '-export'} icon={Download} title={t('settings.backup.export_title')}
                    description={t('settings.backup.export_desc')} />
                <div className="backup-options">
                    <div className="backup-file-content">
                        <SettingsSwitchRow className="backup-export-switch" label={t('settings.backup.include_character_resources')}
                            checked={backupResourceMode === 'include-resources'} disabled={exporting}
                            onClick={() => setBackupResourceMode(mode => mode === 'include-resources' ? 'data-only' : 'include-resources')} />
                        <button type="button" className="backup-action" onClick={handleExport} disabled={exporting}
                            aria-describedby={id + '-export-warning'}>
                            {exporting ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : <Download size={16} aria-hidden="true" />}
                            {exporting ? t('settings.backup.exporting') : t('settings.backup.export_button')}
                        </button>
                    </div>
                    <BackupFeedback id={id + '-export-warning'} kind="warning">{t(backupCredentialWarningKey)}</BackupFeedback>
                </div>
                {exportResult && (
                    <BackupFeedback kind="success">
                        {t('settings.backup.export_success', { size: exportResult.size })} · {exportResult.stats}
                    </BackupFeedback>
                )}
                {exportError && <BackupFeedback kind="error">{exportError}</BackupFeedback>}
            </section>

            <section className="settings-section backup-card" aria-labelledby={id + '-restore'}>
                <BackupHeading id={id + '-restore'} icon={Upload} title={t('settings.backup.import_title')}
                    description={t('settings.backup.import_desc')} />
                <div className="backup-file-content">
                    <p className="settings-description">{t('settings.backup.restore_preview_first')}</p>
                    <button type="button" className="backup-action" onClick={handleSelectImport}
                        disabled={importing || importDone?.reloadRequired}>
                        <FolderOpen size={16} aria-hidden="true" />{t('settings.backup.import_button')}
                    </button>
                </div>

                {preview && (
                    <div className="backup-restore-preview" aria-labelledby={id + '-preview'} role="region">
                        <div className="backup-options">
                            <h4 id={id + '-preview'} className="settings-caption">{t('settings.backup.restore_preview')}</h4>
                            <p className="backup-filename">{filename}</p>
                            <p className="settings-description">
                                {t('settings.backup.preview_created', { date: new Date(preview.manifest.created_at).toLocaleString() })}
                                {' · v'}{preview.manifest.app_version}
                            </p>
                            <div className="backup-preview-stats settings-description">
                                {preview.has_database && (
                                    <span><Database size={14} aria-hidden="true" />
                                        {preview.stats.memories} {t('settings.backup.memories')} · {preview.stats.conversations} {t('settings.backup.conversations')}
                                    </span>
                                )}
                                {preview.has_configs && (
                                    <span><FileJson size={14} aria-hidden="true" />
                                        {preview.config_files.length} {t('settings.backup.config_files')}
                                    </span>
                                )}
                            </div>
                        </div>

                        <div className="backup-options">
                            {preview.has_database && (
                                <label className="backup-checkbox">
                                    <input type="checkbox" checked={importDb} disabled={importing} onChange={e => setImportDb(e.target.checked)} />
                                    {t('settings.backup.option_database')}
                                </label>
                            )}
                            {preview.has_configs && (
                                <label className="backup-checkbox">
                                    <input type="checkbox" checked={importConfigs} disabled={importing} onChange={e => setImportConfigs(e.target.checked)} />
                                    {t('settings.backup.option_configs')}
                                </label>
                            )}
                        </div>

                        {importDb && (preview.characters?.length ?? 0) > 0 && (
                            <div className="backup-options">
                                <h5 className="settings-caption">{t('settings.backup.character_mapping_label')}</h5>
                                <p className="settings-description">{t('settings.backup.character_mapping_hint')}</p>
                                <div className="backup-mapping">
                                    {preview.characters.map(character => (
                                        <div className="backup-field" key={character.id}>
                                            <span className="settings-caption">{character.name}</span>
                                            <Select
                                                value={characterTargets[character.id] ?? NEW_CHARACTER_TARGET}
                                                onChange={value => setCharacterTargets(prev => ({ ...prev, [character.id]: value }))}
                                                options={optionsForCharacter(character.id)} disabled={importing}
                                            />
                                            <p className="settings-description">
                                                {t('settings.backup.character_data_summary', {
                                                    memories: character.memory_count, conversations: character.conversation_count,
                                                })}
                                            </p>
                                        </div>
                                    ))}
                                </div>
                                {ignoredCharacterCount > 0 && (
                                    <BackupFeedback kind="warning">{t('settings.backup.character_ignore_warning')}</BackupFeedback>
                                )}
                            </div>
                        )}

                        <fieldset className="backup-field backup-fieldset">
                            <legend className="settings-caption">{t('settings.backup.conflict_label')}</legend>
                            <div className="backup-choices">
                                {(["overwrite", "skip"] as const).map(strategy => (
                                    <button type="button" className="backup-choice" key={strategy}
                                        aria-pressed={conflictStrategy === strategy} disabled={importing}
                                        onClick={() => setConflictStrategy(strategy)}>
                                        {t('settings.backup.conflict_' + strategy)}
                                    </button>
                                ))}
                            </div>
                            {importDb && conflictStrategy === "overwrite" && (
                                <BackupFeedback kind="warning">{t('settings.backup.overwrite_history_warning')}</BackupFeedback>
                            )}
                        </fieldset>

                        <div className="backup-action-bar">
                            <p id={id + '-restore-hint'} className="settings-description">
                                {t(!importDb && !importConfigs ? 'settings.backup.restore_select_content'
                                    : importConfigs ? 'settings.backup.restore_exit_hint' : 'settings.backup.restore_confirm_hint')}
                            </p>
                            <button type="button" className={'backup-action' + (conflictStrategy === 'overwrite' ? ' backup-action--caution' : '')}
                                onClick={() => void runSettingsWrite(handleImport)} disabled={settingsWritePending || importing || (!importDb && !importConfigs)}
                                aria-describedby={id + '-restore-hint'}>
                                {importing ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : <Upload size={16} aria-hidden="true" />}
                                {importing ? t('settings.backup.importing') : t('settings.backup.confirm_import')}
                            </button>
                        </div>
                    </div>
                )}
                {importDone && (
                    <BackupFeedback kind="success">
                        <p className="backup-result">{importDone.message}</p>
                        {importDone.reloadRequired && (
                            <button type="button" className="backup-action" onClick={() => window.location.reload()}>
                                {t('settings.backup.reload_now')}
                            </button>
                        )}
                    </BackupFeedback>
                )}
                {importError && <BackupFeedback kind="error">{importError}</BackupFeedback>}
            </section>
        </div>
    );
}
