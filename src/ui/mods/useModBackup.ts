import { useState } from "react";
import { useTranslation } from "react-i18next";
import { confirm, open, save } from "@tauri-apps/plugin-dialog";
import { migrateLegacyCharactersToSqlite } from "@/lib/legacy-character-migration";
import {
  exportData, getKokoroErrorMessage, importData, previewImport, runAutoBackupNow, saveAutoBackupConfig,
  type AutoBackupConfig, type CharacterMerge, type ImportPreview,
} from "@/lib/kokoro-bridge";

import { formatBytes } from "@/lib/utils";

// Mod settings consume the progress and preview as part of the settings slot.
export function useModBackup() {
  const { t } = useTranslation();
  const [autoBackupConfig, setAutoBackupConfig] = useState<AutoBackupConfig | undefined>(undefined);
  const [backupStatus, setBackupStatus] = useState<{
    phase: "idle" | "exporting" | "exported" | "preview" | "importing" | "imported" | "auto-running" | "auto-ran" | "error";
    message?: string;
    error?: string;
    preview?: ImportPreview;
    importFilePath?: string;
  }>({ phase: "idle" });

  const handleExportBackup = async () => {
    setBackupStatus({ phase: "exporting", message: t("settings.backup.exporting") });
    try {
      const filePath = await save({
        defaultPath: `kokoro-backup-${new Date().toISOString().slice(0, 10)}.kokoro`,
        filters: [{ name: 'Kokoro Backup', extensions: ['kokoro'] }],
      });
      if (!filePath) {
        setBackupStatus({ phase: "idle" });
        return;
      }
      await migrateLegacyCharactersToSqlite();
      const result = await exportData(filePath, { include_character_resources: false });
      setBackupStatus({
        phase: "exported",
        message: [
          t("settings.backup.export_success", { size: formatBytes(result.size_bytes) }),
          t("settings.backup.export_stats", { ...result.stats }),
        ].join(" · "),
      });
    } catch (error) {
      setBackupStatus({ phase: "error", error: getKokoroErrorMessage(error) });
    }
  };

  const handleSelectImportBackup = async () => {
    try {
      const selected = await open({
        multiple: false,
        filters: [{ name: 'Kokoro Backup', extensions: ['kokoro'] }],
      });
      if (!selected) return;
      const filePath = Array.isArray(selected) ? selected[0] : selected;
      const preview = await previewImport(filePath);
      setBackupStatus({ phase: "preview", preview, importFilePath: filePath });
    } catch (error) {
      setBackupStatus({ phase: "error", error: getKokoroErrorMessage(error) });
    }
  };

  const handleConfirmImportBackup = async (options: {
    import_database?: boolean;
    import_configs?: boolean;
    conflict_strategy?: "skip" | "overwrite";
    character_merges?: CharacterMerge[];
    ignored_characters?: string[];
  }) => {
    const filePath = backupStatus.importFilePath;
    if (!filePath) return;
    try {
      const importDb = options.import_database ?? true;
      const importConfigs = options.import_configs ?? true;
      const conflictStrategy = options.conflict_strategy ?? "overwrite";
      // Mod settings use the same native import owner. Confirm the conditional
      // process exit before applying settings rather than treating a reload as a restart.
      if (importConfigs && !await confirm(t("settings.backup.restore_exit_hint"))) return;
      setBackupStatus(prev => ({ ...prev, phase: "importing", message: t("settings.backup.importing") }));

      if (importDb) {
        await migrateLegacyCharactersToSqlite();
      }

      // The backup's own `characters` rows are authoritative. Callers may route a
      // character into an existing local instance with `character_merges`, or
      // leave one out entirely with `ignored_characters`; anything unlisted is
      // imported as a new character.
      const result = await importData(filePath, {
        import_database: importDb,
        import_configs: importConfigs,
        conflict_strategy: conflictStrategy,
        character_merges: importDb ? options.character_merges ?? [] : [],
        ignored_characters: importDb ? options.ignored_characters ?? [] : [],
      });

      const legacyTelegramSkip = result.legacy_telegram_config_skip_reason;
      const summary = t("settings.backup.import_stats", {
        memories: result.imported_memories,
        conversations: result.imported_conversations,
        configs: result.imported_configs,
      });
      setBackupStatus({
        phase: "imported",
        message: [
          summary,
          ...(legacyTelegramSkip ? [t('settings.backup.legacy_telegram_skipped.' + legacyTelegramSkip)] : []),
          ...(result.imported_configs > 0 ? [t('settings.backup.restore_exit_completed')] : []),
        ].join('\n'),
      });
      if (result.imported_configs === 0 && (!legacyTelegramSkip || importDb)) {
        window.setTimeout(() => window.location.reload(), 1500);
      }
    } catch (error) {
      setBackupStatus(prev => ({ ...prev, phase: "error", importFilePath: prev.importFilePath, preview: prev.preview, error: getKokoroErrorMessage(error) }));
    }
  };

  const handlePickAutoBackupDir = async () => {
    try {
      const selected = await open({ directory: true, multiple: false });
      if (!selected || Array.isArray(selected)) return;
      const next = {
        ...(autoBackupConfig ?? { enabled: false, backup_dir: "", interval_days: 1, auto_cleanup: false, keep_days: 30 }),
        backup_dir: selected,
      };
      setAutoBackupConfig(next);
      await saveAutoBackupConfig(next);
    } catch (error) {
      setBackupStatus({ phase: "error", error: getKokoroErrorMessage(error) });
    }
  };

  function saveSchedule(config: AutoBackupConfig) {
    setAutoBackupConfig(config);
    saveAutoBackupConfig(config)
      .then(() => setBackupStatus({ phase: "idle", message: t("common.actions.saved") }))
      .catch(error => setBackupStatus({ phase: "error", error: getKokoroErrorMessage(error) }));
  }

  function runNow() {
    setBackupStatus({ phase: "auto-running", message: t("settings.backup.exporting") });
    runAutoBackupNow()
      .then(path => setBackupStatus({ phase: "auto-ran", message: t("settings.backup.auto_run_success", { path }) }))
      .catch(error => setBackupStatus({ phase: "error", error: getKokoroErrorMessage(error) }));
  }

  return {
    autoBackupConfig, backupStatus, setAutoBackupConfig, saveSchedule, runNow,
    exportBackup: handleExportBackup,
    selectBackup: handleSelectImportBackup,
    importBackup: handleConfirmImportBackup,
    pickDirectory: handlePickAutoBackupDir,
  };
}
