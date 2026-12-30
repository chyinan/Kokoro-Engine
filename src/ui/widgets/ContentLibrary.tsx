// pattern: Imperative Shell

import { AlertCircle, Download, ExternalLink, Package, RefreshCw, Settings2, Square, Trash2, Upload, X } from "lucide-react";
import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { open } from "@tauri-apps/plugin-dialog";
import { distribution } from "@/lib/distribution";
import {
  installCharacterFromRegistry, installCharacterFromUrl, installMod, installModFromRegistry, installModFromUrl,
  listCharacterTemplates, listMods, listRegistryEntries, loadMod, removeCharacterPackage, removeMod, unloadMod,
  type InstalledCharacterPackage, type InstalledContentPackage, type ModManifest, type RegistryEntry, type RegistryIndex,
} from "@/lib/kokoro-bridge";
import { activeModIds, disableMod } from "@/lib/kokoro-bridge";
import { Activity, BookOpen, CloudSun, Dices, GlassWater, ListChecks, Mail, Music, Sunrise, Timer, Hourglass } from "lucide-react";
import { conflictingMod, isCompanion, openCompanion } from "../mods/companion-tools";
import { modCopy } from "../mods/mod-metadata";
import { ModList } from "../mods/ModList";
import {
  groupMods, type ModFilter, createContentLibraryState, contentKey, getActionableContentError, getContentTrustLabel, getContentVersionState,
  getSafePreviewUrl, getUrlInstallWarning, reduceContentLibraryState, selectRegistryEntries,
  type ContentActionableError, type ContentLibraryEvent, type ContentLibraryEntry,
  type ContentOperation, type ContentUrlWarning, type InstalledContentPackage as CharacterPackage,
} from "./content-library-state";
import "./content-workspace.css";

// Only show bundled samples for matching official releases.
const toolIcons = {
  "joint-diary": BookOpen, "music-companion": Music, "daily-greetings": Sunrise,
  "companion-letters": Mail, "smart-reminders": Timer,
  "weather-assistant": CloudSun, "water-reminders": GlassWater, "todo-list": ListChecks,
  "system-monitor": Activity, "daily-fortune": Dices, "memory-capsule": Hourglass,
};
const themes = import.meta.glob<{ variables: Record<string, string> }>(
  "../../../mods/{pine-study,amber-break,lunar-desk,rose-mist,tidal-blue}/theme.json", { eager: true, import: "default" });
export type ContentLibraryDependencies = {
  readonly listRegistry: (registryUrl?: string) => Promise<RegistryIndex>;
  readonly listInstalled: () => Promise<Array<InstalledContentPackage>>;
  readonly listMods: () => Promise<ModManifest[]>;
  readonly installCharacter: (characterId: string, version: string, registryUrl?: string) => Promise<InstalledCharacterPackage>;
  readonly installCharacterFromUrl?: (url: string) => Promise<InstalledCharacterPackage>;
  readonly installMod: (entry: Readonly<RegistryEntry>, permissionConfirmed: boolean, registryUrl?: string) => Promise<ModManifest | void>;
  readonly installModFromUrl?: (url: string, permissionConfirmed: boolean) => Promise<ModManifest | void>;
  readonly update: (entry: Readonly<RegistryEntry>, permissionConfirmed: boolean, registryUrl?: string) => Promise<ModManifest | void>;
  readonly removeCharacter?: (entry: Readonly<Pick<RegistryEntry, "id" | "version">>) => Promise<unknown>;
  readonly removeMod: (id: string) => Promise<unknown>;
  readonly pickZip: () => Promise<string | null>;
  readonly importZip: (path: string) => Promise<ModManifest>;
  readonly loadMod: (id: string) => Promise<void>;
  readonly activeModIds: typeof activeModIds;
  readonly disableMod: typeof disableMod;
  readonly unloadMod: () => Promise<void>;
};

type ContentLibraryProps = {
  readonly dependencies?: Readonly<ContentLibraryDependencies>;
  readonly installedVersions?: Readonly<Record<string, string>>;
  readonly registryUrl?: string;
  readonly isActive?: boolean;
  readonly characters?: readonly { template_id?: string | null }[];
  readonly onCharacterCatalogChanged?: (templateId?: string) => Promise<void> | void;
};

const defaultDependencies: ContentLibraryDependencies = {
  listRegistry: listRegistryEntries,
  listInstalled: async () => (await listCharacterTemplates()).map(({ id, version, name }) => ({ content_type: "character", id, version, name })),
  listMods,
  installCharacter: installCharacterFromRegistry,
  installCharacterFromUrl,
  installMod: (entry, permissionConfirmed, registryUrl) => installModFromRegistry({ entry, registryUrl, permissionConfirmed }),
  installModFromUrl,
  update: (entry, permissionConfirmed, registryUrl) => installModFromRegistry({ entry, registryUrl, permissionConfirmed }),
  removeCharacter: entry => removeCharacterPackage(entry.id, entry.version),
  removeMod,
  pickZip: async () => {
    const selected = await open({ multiple: false, filters: [{ name: "Mod Archive", extensions: ["zip"] }] });
    return typeof selected === "string" ? selected : null;
  },
  importZip: installMod,
  loadMod,
  activeModIds,
  disableMod,
  unloadMod,
};

type View = "browse" | "installed";
type RefreshScope = "registry" | "characters" | "mods";
type ModChange = { manifest: ModManifest } | { removed: string };
type Confirmation = {
  kind: "permission" | "url" | "remove" | "conflict" | "update";
  changes?: string[];
  title: string;
  description: string;
  confirmLabel: string;
  permissions?: readonly string[];
  run: () => void;
};

function ConfirmContentAction({ target, id, cancel, cancelLabel }: {
  target: Confirmation;
  id: string;
  cancel: () => void;
  cancelLabel: string;
}) {
  const element = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const dialog = element.current;
    const previous = document.activeElement;
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
    cancelButton.current?.focus({ preventScroll: true });
    return () => {
      dialog?.close?.();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog ref={element} className="content-confirm" aria-labelledby={id + "-heading"} aria-describedby={id + "-description"}
      onCancel={event => { event.preventDefault(); cancel(); }}>
      <h3 id={id + "-heading"}>{target.title}</h3>
      <p id={id + "-description"}>{target.description}</p>
      {target.changes && <ul className="scrollable max-h-[40vh] overflow-y-auto my-4 divide-y divide-white/10">
        {target.changes.map(change => <li className="py-2 text-sm break-words" key={change}>{change}</li>)}
      </ul>}
      {target.permissions?.length ? <ul className="content-row-meta">
        {target.permissions.map(name => <li className="content-badge content-badge--permission" key={name}>{name}</li>)}
      </ul> : null}
      <div className="content-actions">
        <button type="button" className="content-action" ref={cancelButton} data-content-action={"cancel-" + target.kind} onClick={cancel}>{cancelLabel}</button>
        <button type="button" className="content-action content-action--caution" data-content-action={"confirm-" + target.kind} onClick={target.run}>
          {target.confirmLabel}
        </button>
      </div>
    </dialog>
  );
}

export default function ContentLibrary(props: Readonly<ContentLibraryProps>) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const { registryUrl, isActive = true } = props;
  const dependencyOverrides = props.dependencies;
  const dependencies = useMemo(() => ({ ...defaultDependencies, ...dependencyOverrides }), [dependencyOverrides]);
  const [state, setState] = useState(() => createContentLibraryState(props.installedVersions));
  const [enabled, setEnabled] = useState<string[]>([]);
  const [filter, setFilter] = useState<ModFilter>("all");
  const [search, setSearch] = useState("");
  const [view, setView] = useState<View>("browse");
  const [entries, setEntries] = useState<RegistryEntry[]>([]);
  const [mods, setMods] = useState<ModManifest[]>([]);
  const [inventoryReady, setInventoryReady] = useState({ characters: false, mods: false });
  const [url, setUrl] = useState("");
  const [loading, setLoading] = useState({ registry: false, characters: false, mods: false });
  const sequence = useRef({ registry: 0, characters: 0, mods: 0 });
  const [readErrors, setReadErrors] = useState<Record<RefreshScope, ContentActionableError | null>>({ registry: null, characters: null, mods: null });
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [lastAction, setLastAction] = useState<{ name?: string; retry: () => Promise<void> } | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [progress, setProgress] = useState("");
  const [updateErrors, setUpdateErrors] = useState<{ entry: ContentLibraryEntry; issue: ContentActionableError }[]>([]);
  const [working, setWorking] = useState(false);
  const [statusUnavailable, setStatusUnavailable] = useState(false);
  const [statusRetry, setStatusRetry] = useState(0);
  useEffect(() => {
    if (!isActive || working) return;
    let cancelled = false;
    let revision = 0;
    const refresh = async () => {
      const request = ++revision;
      try {
        const ids = await dependencies.activeModIds();
        if (cancelled || request !== revision) return;
        setEnabled(ids);
        setStatusUnavailable(false);
      } catch {
        if (!cancelled && request === revision) setStatusUnavailable(true);
      }
    };
    refresh();
    window.addEventListener("kokoro:mod-state-changed", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("kokoro:mod-state-changed", refresh);
    };
  }, [dependencies, isActive, working, mods, statusRetry]);
  const locked = useRef(false);
  const focusMod = useRef<string | null>(null);
  const installedSection = useRef<HTMLElement>(null);

  const dispatch = (event: ContentLibraryEvent) => setState(current => reduceContentLibraryState(current, event));
  const setReadError = (scope: RefreshScope, error: ContentActionableError | null) =>
    setReadErrors(current => ({ ...current, [scope]: error }));
  const setReadLoading = (scope: RefreshScope, value: boolean) =>
    setLoading(current => current[scope] === value ? current : { ...current, [scope]: value });

  function errorFor(error: unknown): ContentActionableError {
    const message = typeof error === "object" && error !== null && "message" in error ? error.message : error;
    return message === "steam_mod_restricted"
      ? { message: t("settings.privacy.mods"), messageKey: "settings.privacy.mods", action: "review" }
      : getActionableContentError(error);
  }

  async function read<T>(scope: RefreshScope, query: () => Promise<T>, update: (result: T) => void) {
    const request = ++sequence.current[scope];
    setReadLoading(scope, true);
    setReadError(scope, null);
    try {
      const result = await query();
      if (request === sequence.current[scope]) update(result);
    } catch (error) {
      if (request === sequence.current[scope]) setReadError(scope, errorFor(error));
    } finally {
      if (request === sequence.current[scope]) setReadLoading(scope, false);
    }
  }

  const loadRegistry = () => read("registry", () => dependencies.listRegistry(registryUrl), result => {
    setEntries(result.entries.filter(entry => {
      // Cached indexes can still list the factory templates as removable downloads.
      if (entry.content_type === "character") return entry.id !== "kokoro" && entry.id !== "tsumugi";
      return entry.id !== "anniversaries" || getContentTrustLabel(entry, registryUrl) !== "official";
    }));
  });
  const loadCharacters = () => read("characters", dependencies.listInstalled, result => {
    setInventoryReady(current => ({ ...current, characters: true }));
    dispatch({
      type: "installed-refreshed", scope: "character",
      packages: result.filter(pkg => pkg.content_type === "character").map(pkg => ({ contentType: "character", id: pkg.id, version: pkg.version, name: pkg.name })),
    });
  });
  const invalidateCharacterScan = () => {
    sequence.current.characters++;
    setReadLoading("characters", false);
  };
  const loadMods = (change?: ModChange) => read("mods", dependencies.listMods, result => {
    const list = new Map(result.map(mod => [mod.id, mod]));
    if (change && "manifest" in change) list.set(change.manifest.id, change.manifest);
    if (change && "removed" in change) list.delete(change.removed);
    const next = [...list.values()];
    setInventoryReady(current => ({ ...current, mods: true }));
    setMods(next);
    dispatch({ type: "installed-refreshed", scope: "mod", packages: next.map(mod => ({
      contentType: "mod", id: mod.id, version: mod.version,
    })) });
  });

  useEffect(() => {
    void loadRegistry();
    void loadCharacters();
    void loadMods();
    // A changed endpoint invalidates all in-flight snapshots for this workspace.
    return () => { sequence.current.registry++; sequence.current.characters++; sequence.current.mods++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [registryUrl, dependencies]);

  useEffect(() => {
    if (isActive && view === "installed" && focusMod.current) {
      const row = document.getElementById(id + "-mod-" + focusMod.current);
      (row ?? installedSection.current)?.focus();
      focusMod.current = null;
    }
  }, [id, isActive, mods, view]);

  const [missingInstance, setMissingInstance] = useState<string | null>(null);
  async function reconcileCharacters(templateId?: string) {
    setMissingInstance(null);
    try {
      await props.onCharacterCatalogChanged?.(templateId);
    } catch (error) {
      if (!templateId) throw error;
      setMissingInstance(templateId);
    }
  }

  async function run(task: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setWorking(true);
    setSuccess(null);
    setUpdateErrors([]);
    setLastAction(null);
    dispatch({ type: "error-dismissed" });
    try {
      await task();
    } finally {
      locked.current = false;
      setWorking(false);
    }
  }

  function recordMod(manifest: ModManifest) {
    // Invalidate any scan started before the write. Keep the returned manifest
    // visible while rescanning to register it with the native runtime manager.
    sequence.current.mods++;
    setMods(current => [...current.filter(item => item.id !== manifest.id), manifest]);
    return loadMods({ manifest });
  }

  // Keep translated copy separate from the manifest passed to the installer.
  function display(item: RegistryEntry | ModManifest) {
    return modCopy(item, i18n?.resolvedLanguage ?? i18n?.language);
  }

  function featuredTheme(entry: RegistryEntry) {
    if (entry.content_type !== "mod" || entry.permissions.length ||
        getContentTrustLabel(entry, registryUrl) !== "official") return undefined;
    return themes["../../../mods/" + entry.id + "/theme.json"]?.variables;
  }

  function isTimer(entry: RegistryEntry) {
    return entry.content_type === "mod" && entry.id === "focus-timer" &&
      !entry.permissions.length && getContentTrustLabel(entry, registryUrl) === "official";
  }

  function isTool(entry: RegistryEntry) {
    return entry.content_type === "mod" && isCompanion(entry.id) &&
      !entry.permissions.length && getContentTrustLabel(entry, registryUrl) === "official";
  }

  async function enableMod(mod: ModManifest) {
    const conflict = conflictingMod(mod, mods, await dependencies.activeModIds());
    const activate = async () => {
      await dependencies.loadMod(mod.id);
      setSuccess(t("mods.status.loaded", { id: mod.id }));
    };
    if (!conflict) return activate();
    setConfirmation({
      kind: "conflict",
      title: t("companions.conflict"),
      description: t("companions.switch", { old: display(conflict).name, next: display(mod).name }),
      confirmLabel: t("contentLibrary.enable"),
      run: () => {
        setConfirmation(null);
        void localCommand(async () => {
          await dependencies.disableMod(conflict.id);
          try { await activate(); }
          catch (error) {
            await dependencies.loadMod(conflict.id);
            throw error;
          }
        }, mod.id)();
      },
    });
  }

  function showInstalled(modId: string) {
    setFilter("all");
    setSearch("");
    focusMod.current = modId;
    setView("installed");
  }

  const updates = new Map<string, ContentLibraryEntry>();
  for (const entry of selectRegistryEntries(entries, "mod")) {
    const installed = mods.find(mod => mod.id === entry.id);
    if (!installed || (distribution.channel === "steam" && entry.permissions.length)) continue;
    if (getContentVersionState(entry, installed.version) === "update-available") updates.set(entry.id, entry);
  }

  function reviewUpdates(batch: readonly ContentLibraryEntry[]) {
    if (!batch.length) return;
    const names = batch.map(entry => {
      const previous = mods.find(mod => mod.id === entry.id);
      const trust = getContentTrustLabel(entry, registryUrl);
      return [display(entry).name, entry.id, trust, "v" + previous?.version + " → v" + entry.version, ...entry.permissions].join(" · ");
    });
    const label = t(batch.length > 1 ? "contentLibrary.updateAll" : "contentLibrary.update");
    setConfirmation({
      kind: "update", title: label, changes: names, confirmLabel: label,
      description: t("contentLibrary.updateReview"),
      run: () => {
        setConfirmation(null);
        void run(async () => {
          const failures: typeof updateErrors = [];
          let completed = 0;
          try {
            for (const [index, entry] of batch.entries()) {
              const name = display(entry).name;
              setProgress(`${index + 1}/${batch.length} · ${name}`);
              try {
                const wasActive = (await dependencies.activeModIds()).includes(entry.id);
                const manifest = await dependencies.update(entry, true, registryUrl);
                if (!manifest) {
                  await loadMods();
                } else {
                  await recordMod(manifest);
                }
                completed++;
                if (wasActive) {
                  try {
                    if ((await dependencies.activeModIds()).includes(entry.id)) await dependencies.loadMod(entry.id);
                  } catch {
                    failures.push({ entry, issue: { messageKey: "contentLibrary.reloadFailed", message: "Installed. Enable it again.", action: "review" } });
                  }
                }
              } catch (error) {
                const issue = errorFor(error);
                failures.push({ entry, issue });
              }
            }
          } finally {
            setProgress("");
            setUpdateErrors(failures);
            setSuccess(completed ? t("contentLibrary.updated", { completed, total: batch.length }) : null);
          }
        });
      },
    });
  }

  function removeInstalledCharacter(pkg: Readonly<CharacterPackage>) {
    const handle = () => run(async () => {
      dispatch({ type: "operation-started", operation: "remove", contentType: "character", entryId: pkg.id });
      try {
        if (!dependencies.removeCharacter) throw new Error("Character removal is unavailable");
        await dependencies.removeCharacter({ id: pkg.id, version: pkg.version });
        invalidateCharacterScan();
        dispatch({ type: "operation-succeeded", operation: "remove", contentType: "character", entryId: pkg.id, version: pkg.version });
        await reconcileCharacters();
      } catch (error) {
        setLastAction({ name: pkg.name ?? pkg.id, retry: handle });
        dispatch({ type: "operation-failed", operation: "remove", contentType: "character", entryId: pkg.id, error });
      }
    });
    setConfirmation({
      kind: "remove", title: t("contentLibrary.removeCharacterTitle"),
      description: t("contentLibrary.removeCharacterDesc", { name: pkg.name ?? pkg.id, version: pkg.version }),
      confirmLabel: t("contentLibrary.uninstall"),
      run: () => { setConfirmation(null); void handle(); },
    });
  }

  function actOnEntry(entry: Readonly<ContentLibraryEntry>, operation: ContentOperation) {
    if (entry.content_type === "character" && operation === "remove") {
      const version = state.installedVersions[contentKey("character", entry.id)];
      const installed = state.characterPackages.find(pkg => pkg.id === entry.id && pkg.version === version);
      if (installed) removeInstalledCharacter(installed);
      return;
    }
    if (entry.content_type === "mod" && operation === "update") {
      reviewUpdates([entry]);
      return;
    }
    const handle = () => run(async () => {
      dispatch({ type: "operation-started", operation, contentType: entry.content_type, entryId: entry.id });
      try {
        if (entry.content_type === "character") {
          const manifest = await dependencies.installCharacter(entry.id, entry.version, registryUrl);
          invalidateCharacterScan();
          dispatch({ type: "operation-succeeded", operation, contentType: "character", entryId: manifest.id,
            version: manifest.version, name: manifest.name });
          await reconcileCharacters(manifest.id);
        } else if (operation !== "remove") {
          const manifest = await dependencies.installMod(entry, true, registryUrl);
          dispatch({ type: "operation-succeeded", operation, contentType: "mod", entryId: entry.id, version: manifest?.version || entry.version });
          if (manifest) {
            await recordMod(manifest);
            if ((featuredTheme(entry) || isTimer(entry) || isTool(entry)) && !manifest.entry && !manifest.ui_entry && !manifest.scripts.length &&
                !manifest.permissions.length && !manifest.capabilities.length && !Object.keys(manifest.components).length) {
              try {
                await enableMod(manifest);
              } catch {
                setLastAction({ name: display(manifest).name, retry: localCommand(() => enableMod(manifest), manifest.id) });
                dispatch({ type: "operation-failed", operation, contentType: "mod", entryId: manifest.id, error: "installed_not_enabled" });
              }
            }
          }
        }
      } catch (error) {
        setLastAction({ name: display(entry).name, retry: handle });
        dispatch({ type: "operation-failed", operation, contentType: entry.content_type, entryId: entry.id, error });
      }
    });
    if (entry.content_type === "mod") {
      if (operation === "remove") return;
      setConfirmation({
        kind: "permission",
        title: featuredTheme(entry) || isTimer(entry) || isTool(entry) ? t("contentLibrary.installApply") : t("contentLibrary.permissionWarningTitle", { defaultValue: "Review MOD permissions" }),
        description: isTimer(entry) || isTool(entry) ? display(entry).description : featuredTheme(entry) ? t("contentLibrary.replace") : t("contentLibrary.permissionWarning", { defaultValue: "This MOD contains executable code and requests permissions. Review the registry entry before installing." }),
        permissions: entry.permissions,
        confirmLabel: featuredTheme(entry) || isTimer(entry) || isTool(entry) ? t("contentLibrary.installApply") : t("contentLibrary.confirmPermissions", { defaultValue: "Review and install" }),
        run: () => { setConfirmation(null); void handle(); },
      });
    } else void handle();
  }

  function warnUrl(target: ContentUrlWarning) {
    const handle = () => run(async () => {
      dispatch({ type: "operation-started", operation: "install", contentType: target.contentType, entryId: target.url });
      try {
        if (target.contentType === "mod") {
          if (!dependencies.installModFromUrl) throw new Error("MOD URL installation is unavailable");
          const installed = await dependencies.installModFromUrl(target.url, true);
          dispatch({ type: "operation-succeeded", operation: "install", contentType: "mod", entryId: installed?.id || target.url, version: installed?.version });
          if (installed) await recordMod(installed);
        } else {
          if (!dependencies.installCharacterFromUrl) throw new Error("Character URL installation is unavailable");
          const installed = await dependencies.installCharacterFromUrl(target.url);
          invalidateCharacterScan();
          dispatch({ type: "operation-succeeded", operation: "install", contentType: "character", entryId: installed.id, version: installed.version, name: installed.name });
          await reconcileCharacters(installed.id);
        }
        setUrl("");
      } catch (error) {
        setLastAction({ name: t("contentLibrary.installUrl"), retry: handle });
        dispatch({ type: "operation-failed", operation: "install", contentType: target.contentType, entryId: target.url, error });
      }
    });
    setConfirmation({
      kind: "url",
      title: t(target.contentType === "mod" ? "contentLibrary.modUrlWarningTitle" : "contentLibrary.urlWarningTitle", { defaultValue: "Review external package" }),
      description: t("contentLibrary.urlWarning", { defaultValue: getUrlInstallWarning(target.url), url: target.url }),
      confirmLabel: t("contentLibrary.confirmUrl", { defaultValue: "Trust and install" }),
      run: () => { setConfirmation(null); void handle(); },
    });
  }

  function removeInstalled(mod: ModManifest) {
    const handle = () => run(async () => {
      dispatch({ type: "operation-started", contentType: "mod", operation: "remove", entryId: mod.id });
      try {
        await dependencies.removeMod(mod.id);
        sequence.current.mods++;
        setMods(current => current.filter(item => item.id !== mod.id));
        dispatch({ type: "operation-succeeded", contentType: "mod", operation: "remove", entryId: mod.id });
        setSuccess(t("contentLibrary.removedMod", { name: display(mod).name }));
        await loadMods({ removed: mod.id });
        installedSection.current?.focus();
      } catch (error) {
        setLastAction({ name: display(mod).name, retry: handle });
        dispatch({ type: "operation-failed", contentType: "mod", operation: "remove", entryId: mod.id, error });
      }
    });
    setConfirmation({
      kind: "remove", title: t("contentLibrary.removeModTitle"),
      description: t("contentLibrary.removeModDesc", { name: display(mod).name }),
      confirmLabel: t("contentLibrary.uninstall"),
      run: () => { setConfirmation(null); void handle(); },
    });
  }

  function localCommand(command: () => Promise<void>, failureId: string) {
    return () => run(async () => {
      try {
        await command();
      } catch (error) {
        const item = mods.find(mod => mod.id === failureId);
        setLastAction({ name: item ? display(item).name : undefined, retry: localCommand(command, failureId) });
        dispatch({ type: "operation-failed", contentType: "mod", operation: "install", entryId: failureId, error });
      }
    });
  }

  function importZip() {
    void localCommand(async () => {
      const path = await dependencies.pickZip();
      if (!path) return;
      const manifest = await dependencies.importZip(path);
      dispatch({ type: "operation-succeeded", contentType: "mod", operation: "install", entryId: manifest.id, version: manifest.version });
      setSuccess(t("mods.status.installed", { name: display(manifest).name }));
      showInstalled(manifest.id);
      await recordMod(manifest);
    }, "local-zip")();
  }

  const relevantScopes: RefreshScope[] = view === "installed" ? ["registry", "characters", "mods"] : ["registry", state.activeTab === "character" ? "characters" : "mods"];
  const readFunctions = { registry: loadRegistry, characters: loadCharacters, mods: () => loadMods() };
  const refreshing = relevantScopes.some(scope => loading[scope]);
  const error = state.error && state.error.message.includes("steam_mod_restricted")
    ? errorFor("steam_mod_restricted") : state.error;
  const scopeNames = { registry: "browse", characters: "characters", mods: "installedMods" };
  const retryUpdates = updateErrors.flatMap(({ entry, issue }) => {
    const current = updates.get(entry.id);
    return issue.action === "retry" && current ? [current] : [];
  });
  const notices = [
    { key: "operation", name: lastAction?.name, error, retry: lastAction?.retry, dismiss: () => dispatch({ type: "error-dismissed" }) },
    ...relevantScopes.map(scope => ({ key: scope, name: t("contentLibrary." + scopeNames[scope]), error: readErrors[scope], retry: readFunctions[scope], dismiss: () => setReadError(scope, null) })),
  ];
  const toggleMod = (id: string) => localCommand(async () => {
    if (enabled.includes(id)) await dependencies.disableMod(id);
    else {
      const mod = mods.find(candidate => candidate.id === id);
      if (mod) await enableMod(mod);
    }
  }, id)();
  const restoreDefault = localCommand(async () => {
    await dependencies.unloadMod();
    setSuccess(t("mods.status.unloaded"));
  }, "runtime-stop");
  const query = search.trim().toLowerCase();
  const matches = (item: RegistryEntry | ModManifest) => {
    if (!query) return true;
    const copy = display(item);
    return [item.name, item.id, item.description, copy.name, copy.description, copy.greeting, "author" in item ? item.author : ""]
      .some(value => value?.toLowerCase().includes(query));
  };
  const results = selectRegistryEntries(entries, state.activeTab).filter(matches);
  const groups = state.activeTab === "mod" ? groupMods(results, filter) : [{ section: "", entries: results }];
  const installedCharacters = state.characterPackages.filter(pkg =>
    pkg.id !== "kokoro" && pkg.id !== "tsumugi"
    && (!query || [pkg.name, pkg.id, pkg.version].some(value => value?.toLowerCase().includes(query))));
  const installedGroups = groupMods(mods.filter(matches).map(mod => ({ ...mod, ...display(mod) })), filter);
  const filters = (
    <div className="mod-filters" role="group" aria-label={t("contentLibrary.mods")}>
      {(["all", "extensions", "themes"] as const).map(value => (
        <button key={value} type="button" data-mod-filter={value} aria-pressed={filter === value}
          onClick={() => setFilter(value)}>{t("contentLibrary.sections." + value)}</button>
      ))}
    </div>
  );
  const searchBox = <input type="search" className="explore-search" aria-label={t("contentLibrary.search")}
    placeholder={t("contentLibrary.search")} value={search} onChange={event => setSearch(event.target.value)} />;
  const heading = (section: string, count: number) => (
    <h4 className="mod-section-heading">{t("contentLibrary.sections." + section)}<span>{count}</span></h4>
  );

  return (
    <section data-content-library className="settings-section content-workspace" aria-labelledby={id + "-title"}>
      <div className="content-feedback" data-content-feedback>
        {statusUnavailable && relevantScopes.includes("mods") && (
          <div className="content-notice" role="alert">
            <span>{t("contentLibrary.errors.status")}</span>
            <button type="button" className="content-action" disabled={working}
              onClick={() => setStatusRetry(value => value + 1)}>{t("contentLibrary.retry")}</button>
          </div>
        )}
        {missingInstance && <div className="content-notice" role="alert">
          <span>{t("contentLibrary.addFailed")}</span>
          <button type="button" className="content-action" disabled={working}
            onClick={() => void run(() => reconcileCharacters(missingInstance))}>{t("contentLibrary.retry")}</button>
        </div>}
        {progress && <p className="settings-description" role="status">{progress}</p>}
        {updateErrors.length > 0 && (
          <div className="content-notice" role="alert" data-content-error="updates">
            <ul>{updateErrors.map(({ entry, issue }) => (
              <li key={entry.id}><strong>{display(entry).name}</strong> · {t(issue.messageKey, { defaultValue: issue.message })}</li>
            ))}</ul>
            <div className="content-actions">
              {retryUpdates.length > 0 && <button type="button" className="content-action" disabled={working || refreshing}
                data-content-action="retry-updates" onClick={() => reviewUpdates(retryUpdates)}>
                {t("contentLibrary.retry")} ({retryUpdates.length})
              </button>}
              <button type="button" className="content-action" onClick={() => setUpdateErrors([])}
                aria-label={t("contentLibrary.dismissError")}><X size={13} /></button>
            </div>
          </div>
        )}
        {notices.map(notice => notice.error && (
          <div key={notice.key} role="alert" data-content-error={notice.key} className="content-notice">
            <span><AlertCircle size={16} aria-hidden="true" /><span>
              {notice.name && <strong>{notice.name}</strong>}
              {t(notice.error.messageKey, { defaultValue: notice.error.message })}
            </span></span>
            <div className="content-actions">
              {notice.error.action === "retry" && notice.retry && (
                <button type="button" className="content-action" data-content-action="retry" disabled={working} onClick={() => void notice.retry?.()}>
                  {t("contentLibrary.retry", { defaultValue: "Retry" })}
                </button>
              )}
              <button type="button" className="content-action" data-content-action="dismiss-error" onClick={notice.dismiss}
                aria-label={t("contentLibrary.dismissError", { defaultValue: "Dismiss error" })}><X size={13} aria-hidden="true" /></button>
            </div>
          </div>
        ))}
      </div>
      <header className="content-workspace-header">
        <h3 id={id + "-title"} className="settings-heading">{t("contentLibrary.title", { defaultValue: "Characters & MODs" })}</h3>
        <div className="content-workspace-toolbar">
          <button type="button" className="content-action" data-content-action="stop-active"
            disabled={working} onClick={restoreDefault}><Square size={14} />{t("contentLibrary.restore")}</button>
          <button type="button" className="content-action" data-content-action="import-zip" disabled={working} onClick={importZip}>
            <Upload size={15} aria-hidden="true" />{t("contentLibrary.importZip")}
          </button>
          <button type="button" className="content-action" data-content-action="refresh" disabled={refreshing || !!progress}
            onClick={() => { void Promise.all(relevantScopes.map(scope => readFunctions[scope]())); }}>
            <RefreshCw size={15} className={refreshing ? "animate-spin" : ""} aria-hidden="true" />{t(view === "installed" ? "contentLibrary.checkUpdates" : "common.actions.refresh")}
          </button>
        </div>
      </header>

      <div className="content-viewbar">
        <div className="content-tabs" role="group" aria-label={t("contentLibrary.title")}>
          {(["browse", "installed"] as const).map(next => (
            <button type="button" key={next} data-content-view={next} aria-pressed={view === next} onClick={() => { setSearch(""); setView(next); }}>
              {t(next === "browse" ? "contentLibrary.browse" : "contentLibrary.installedContent")}
              {next === "installed" && updates.size > 0 && <span className="ml-2 text-[var(--settings-accent)]">{updates.size}</span>}
            </button>
          ))}
        </div>
        {updates.size > 0 ?
          <button type="button" className="content-action" data-content-action="update-all"
            disabled={working || refreshing} onClick={() => reviewUpdates([...updates.values()])}>
            <RefreshCw size={14} />{t("contentLibrary.updateAll")} ({updates.size})
          </button> :
          <p className="settings-description">{t(view === "browse" ? "contentLibrary.browseDesc" : "contentLibrary.installedDesc")}</p>}
      </div>

      {distribution.channel === "steam" && <p className="settings-description" data-content-steam-policy>{t("settings.privacy.mods")}</p>}

      {success && <p className="settings-description" role="status">{success}</p>}
      {view === "browse" ? (
        <>
          <div className="content-source">
            <div className="content-source-actions">
              <div className="content-tabs" role="group" aria-label={t("contentLibrary.browse")}>
                {(["character", "mod"] as const).map(tab => (
                  <button key={tab} type="button" data-content-tab={tab} aria-pressed={state.activeTab === tab}
                    onClick={() => { setUrl(""); setSearch(""); dispatch({ type: "tab-selected", tab }); }}>
                    {t(tab === "character" ? "contentLibrary.characters" : "contentLibrary.mods")}
                  </button>
                ))}
              </div>
            </div>
            {searchBox}
            <form className="content-url-form" onSubmit={event => {
              event.preventDefault();
              if (url.trim() && !working) warnUrl({ url: url.trim(), contentType: state.activeTab });
            }}>
              <input value={url} onChange={event => setUrl(event.target.value)} data-content-url-input
                aria-label={t(state.activeTab === "mod" ? "contentLibrary.modUrlPlaceholder" : "contentLibrary.urlPlaceholder")}
                placeholder={t(state.activeTab === "mod" ? "contentLibrary.modUrlPlaceholder" : "contentLibrary.urlPlaceholder")} />
              <button type="submit" className="content-action" data-content-action="install-url" disabled={!url.trim() || working}>
                <Upload size={14} aria-hidden="true" />{t("contentLibrary.installUrl")}
              </button>
            </form>
          </div>
          {state.activeTab === "mod" && filters}
          <div className="content-list explore-grid">
            {loading.registry && entries.length === 0 && <p className="content-empty" role="status">{t("contentLibrary.loading")}</p>}
            {!loading.registry && groups.every(group => !group.entries.length) && !readErrors.registry && <p className="content-empty">
              {t(query || (state.activeTab === "mod" && filter !== "all") ? "contentLibrary.sections.empty" : state.activeTab === "character" ? "contentLibrary.emptyCharacters" : "contentLibrary.emptyMods")}
            </p>}
            {groups.map(group => <Fragment key={group.section}>
              {group.section && heading(group.section, group.entries.length)}
              {group.entries.map(entry => {
                const key = contentKey(entry.content_type, entry.id);
                const versionState = getContentVersionState(entry, state.installedVersions[key]);
                const active = state.pending?.key === key;
                const trust = getContentTrustLabel(entry, registryUrl);
                const action = versionState === "available" ? "install" : versionState === "update-available" ? "update" :
                  entry.content_type === "mod" ? "manage" : "remove";
                const preview = getSafePreviewUrl(entry.preview[0] ?? "", entry.download_url);
                const installed = entry.content_type === "mod" ? mods.find(mod => mod.id === entry.id) : undefined;
                const running = !!installed && enabled.includes(entry.id);
                const copy = display(entry);
                const ToolIcon = isTool(entry) && isCompanion(entry.id) ? toolIcons[entry.id] : Package;
                const palette = featuredTheme(entry);
                const unsupported = distribution.channel === "steam" && entry.content_type === "mod" &&
                  entry.permissions.length > 0;
                const greeting = entry.content_type === "character" ? copy.greeting : undefined;
                const StatusIcon = action === "install" ? Download : action === "update" ? RefreshCw : action === "manage" ? Settings2 : Trash2;
                return (
                  <article key={key} data-content-entry={entry.id} className="content-row">
                    {palette && <div className="explore-palette" style={{ background: palette["--color-bg-primary"], color: palette["--color-accent"] }}>
                      <span>{copy.name}</span><i /><i /><i />
                    </div>}
                    {greeting && <blockquote className="explore-sample">{greeting}</blockquote>}
                    <div className="content-row-main">
                      <div className="content-icon">{preview ? <img src={preview} alt="" /> : <ToolIcon size={19} aria-hidden="true" />}</div>
                      <div className="content-row-copy">
                        <div className="content-row-title">
                          <h4>{copy.name}</h4>
                          <span data-content-trust={entry.id} className="content-badge">{trust}</span>
                          <span data-content-status={entry.id} className="content-badge">
                            {t(versionState === "installed" ? "contentLibrary.statusInstalled" : versionState === "update-available" ?
                              "contentLibrary.statusUpdate" : "contentLibrary.statusAvailable", { defaultValue: versionState })}
                          </span>
                        </div>
                        <p className="settings-description">v{entry.version} · {entry.author}</p>
                        {entry.content_type === "character" && state.installedVersions[key] && state.installedVersions[key] !== entry.version && (
                          <p className="settings-description">{t("contentLibrary.installedVersion", { version: state.installedVersions[key] })}</p>
                        )}
                        <p className="content-description">{copy.description}</p>
                      </div>
                      <div className="content-actions">
                        {entry.content_type === "character" && versionState !== "available" && props.characters &&
                          props.onCharacterCatalogChanged && !props.characters.some(item => item.template_id === entry.id) &&
                          <button type="button" className="content-action" data-content-action={"add-instance:" + entry.id}
                            disabled={working} onClick={() => void run(() => reconcileCharacters(entry.id))}>
                            {t("contentLibrary.addInstance")}
                          </button>}
                        {running && installed?.layout === "companion.json" && <button type="button" className="content-action"
                          onClick={() => openCompanion(entry.id)}>{t("companions.open")}</button>}
                        {installed && <button type="button" className="content-action" disabled={working}
                          data-content-action={"uninstall:" + entry.id} onClick={() => removeInstalled(installed)}>
                          <Trash2 size={14} />{t("contentLibrary.uninstall")}
                        </button>}
                        {installed && <button type="button" className="content-action" disabled={working}
                          aria-pressed={running} data-content-action={(running ? "disable:" : "enable:") + entry.id}
                          onClick={() => void toggleMod(entry.id)}>
                          {t(running ? "contentLibrary.disable" : "contentLibrary.enable")}
                        </button>}
                        <button type="button" className="content-action" data-content-action={action + ":" + entry.id}
                          disabled={working || (unsupported && action !== "manage") || !(entry.content_type === "mod" ? inventoryReady.mods : inventoryReady.characters)}
                          onClick={() => action === "manage" ? showInstalled(entry.id) : actOnEntry(entry, action)}>
                          {active ? <RefreshCw size={14} className="animate-spin" aria-hidden="true" /> : <StatusIcon size={14} aria-hidden="true" />}
                          {t(active ? "contentLibrary.working" : unsupported && action !== "manage" ? "contentLibrary.unavailable"
                            : (palette || isTimer(entry) || isTool(entry)) && action === "install" ? "contentLibrary.installApply" : "contentLibrary." + action)}
                        </button>
                      </div>
                    </div>
                    <div className="content-row-meta">
                      <span data-content-compatibility={entry.id}>{t("contentLibrary.compatibility")}: {entry.engine_version}</span>
                      {entry.permissions.map(permission => (
                        <span key={permission} data-content-permission={permission} className="content-badge content-badge--permission">{permission}</span>
                      ))}
                      {entry.recommendations.vision && <span>{t("contentLibrary.recommendations.vision")}</span>}
                      {entry.recommendations.memory && <span>{t("contentLibrary.recommendations.memory")}</span>}
                      {entry.recommendations.mcp_servers.map(name => <span key={"mcp:" + name}>{t("contentLibrary.recommendations.mcp", { name })}</span>)}
                      {entry.recommendations.bot_platforms.map(name => <span key={"bot:" + name}>{t("contentLibrary.recommendations.bot", { name })}</span>)}
                      <a href={entry.download_url} target="_blank" rel="noreferrer" className="content-source-link"><ExternalLink size={12} aria-hidden="true" />{t("contentLibrary.source")}</a>
                    </div>
                  </article>
                );
              })}
            </Fragment>)}
          </div>
        </>
      ) : (
        <section className="content-list" ref={installedSection} tabIndex={-1} aria-label={t("contentLibrary.installedMods")}>
          {searchBox}
          <section aria-label={t("contentLibrary.installedCharacters")}>
            <h4 className="settings-description mb-2">{t("contentLibrary.installedCharacters")}</h4>
            {inventoryReady.characters && installedCharacters.length === 0 && (
              <p className="content-empty">{t("contentLibrary.noInstalledCharacters")}</p>
            )}
            {installedCharacters.map(pkg => (
              <article key={pkg.id + "@" + pkg.version} className="content-row">
                <div className="content-row-main">
                  <div className="content-icon"><Package size={19} aria-hidden="true" /></div>
                  <div className="content-row-copy">
                    <h4>{pkg.name ?? pkg.id}</h4>
                    <p className="settings-description">{pkg.id} · v{pkg.version}</p>
                  </div>
                  <div className="content-actions">
                    {props.characters && props.onCharacterCatalogChanged && !props.characters.some(item => item.template_id === pkg.id) &&
                      <button type="button" className="content-action" disabled={working}
                        onClick={() => void run(() => reconcileCharacters(pkg.id))}>{t("contentLibrary.addInstance")}</button>}
                    <button type="button" className="content-action" disabled={working}
                      data-content-action={"remove-character:" + pkg.id + ":" + pkg.version}
                      onClick={() => removeInstalledCharacter(pkg)}><Trash2 size={14} />{t("contentLibrary.uninstall")}</button>
                  </div>
                </div>
              </article>
            ))}
          </section>
          {filters}
          {!installedGroups.length && mods.length > 0 && <p className="content-empty">{t("contentLibrary.sections.empty")}</p>}
          {(mods.length ? installedGroups : [{ section: "", entries: [] }]).map(group => (
            <Fragment key={group.section}>
              {group.section && heading(group.section, group.entries.length)}
              <ModList mods={group.entries} loading={loading.mods} busy={working}
                updates={updates} onUpdate={entry => reviewUpdates([entry])}
                allowModUi={isActive && distribution.channel !== "steam"} rowPrefix={id + "-mod-"}
                onRemove={removeInstalled} enabled={enabled} onToggle={toggleMod} />
            </Fragment>
          ))}
        </section>
      )}

      {isActive && confirmation && <ConfirmContentAction target={confirmation} id={id + "-confirm"}
        cancel={() => setConfirmation(null)} cancelLabel={t("contentLibrary.cancel", { defaultValue: "Cancel" })} />}
    </section>
  );
}
