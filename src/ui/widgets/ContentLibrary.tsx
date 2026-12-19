// pattern: Imperative Shell

import { AlertCircle, Download, ExternalLink, Package, RefreshCw, Settings2, Square, Trash2, Upload, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { open } from "@tauri-apps/plugin-dialog";
import { distribution } from "@/lib/distribution";
import {
  installCharacterFromRegistry, installCharacterFromUrl, installMod, installModFromRegistry, installModFromUrl,
  listCharacterTemplates, listMods, listRegistryEntries, loadMod, removeCharacterPackage, removeMod, unloadMod,
  type InstalledCharacterPackage, type InstalledContentPackage, type ModManifest, type RegistryEntry, type RegistryIndex,
} from "@/lib/kokoro-bridge";
import { ModList } from "../mods/ModList";
import {
  createContentLibraryState, contentKey, getActionableContentError, getContentTrustLabel, getContentVersionState,
  getSafePreviewUrl, getUrlInstallWarning, reduceContentLibraryState, selectRegistryEntries,
  type ContentActionableError, type ContentLibraryEvent, type ContentLibraryEntry,
  type ContentOperation, type ContentUrlWarning,
} from "./content-library-state";
import "./content-workspace.css";

export type ContentLibraryDependencies = {
  readonly listRegistry: (registryUrl?: string) => Promise<RegistryIndex>;
  readonly listInstalled: () => Promise<Array<InstalledContentPackage>>;
  readonly listMods: () => Promise<ModManifest[]>;
  readonly installCharacter: (characterId: string, version: string, registryUrl?: string) => Promise<InstalledCharacterPackage>;
  readonly installCharacterFromUrl?: (url: string) => Promise<InstalledCharacterPackage>;
  readonly installMod: (entry: Readonly<RegistryEntry>, permissionConfirmed: boolean, registryUrl?: string) => Promise<ModManifest | void>;
  readonly installModFromUrl?: (url: string, permissionConfirmed: boolean) => Promise<ModManifest | void>;
  readonly update: (entry: Readonly<RegistryEntry>, permissionConfirmed: boolean, registryUrl?: string) => Promise<ModManifest | void>;
  readonly removeCharacter?: (entry: Readonly<RegistryEntry>) => Promise<unknown>;
  readonly removeMod: (id: string) => Promise<unknown>;
  readonly pickZip: () => Promise<string | null>;
  readonly importZip: (path: string) => Promise<ModManifest>;
  readonly loadMod: (id: string) => Promise<void>;
  readonly unloadMod: () => Promise<void>;
};

type ContentLibraryProps = {
  readonly dependencies?: Readonly<ContentLibraryDependencies>;
  readonly installedVersions?: Readonly<Record<string, string>>;
  readonly registryUrl?: string;
  readonly isActive?: boolean;
  readonly onCharacterCatalogChanged?: () => Promise<void> | void;
};

const defaultDependencies: ContentLibraryDependencies = {
  listRegistry: listRegistryEntries,
  listInstalled: async () => (await listCharacterTemplates()).map(({ id, version }) => ({ content_type: "character", id, version })),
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
  unloadMod,
};

type View = "browse" | "installed";
type RefreshScope = "registry" | "characters" | "mods";
type ModChange = { manifest: ModManifest } | { removed: string };
type Confirmation = {
  kind: "permission" | "url" | "remove";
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
  const { t } = useTranslation();
  const id = useId();
  const { registryUrl, isActive = true } = props;
  const dependencyOverrides = props.dependencies;
  const dependencies = useMemo(() => ({ ...defaultDependencies, ...dependencyOverrides }), [dependencyOverrides]);
  const [state, setState] = useState(() => createContentLibraryState(props.installedVersions));
  const [view, setView] = useState<View>("browse");
  const [entries, setEntries] = useState<RegistryEntry[]>([]);
  const [mods, setMods] = useState<ModManifest[]>([]);
  const [inventoryReady, setInventoryReady] = useState({ characters: false, mods: false });
  const [url, setUrl] = useState("");
  const [loading, setLoading] = useState({ registry: false, characters: false, mods: false });
  const sequence = useRef({ registry: 0, characters: 0, mods: 0 });
  const [readErrors, setReadErrors] = useState<Record<RefreshScope, ContentActionableError | null>>({ registry: null, characters: null, mods: null });
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [lastAction, setLastAction] = useState<(() => Promise<void>) | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const locked = useRef(false);
  const focusMod = useRef<string | null>(null);
  const installedHeading = useRef<HTMLHeadingElement>(null);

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

  const loadRegistry = () => read("registry", () => dependencies.listRegistry(registryUrl), result => setEntries(result.entries));
  const loadCharacters = () => read("characters", dependencies.listInstalled, result => {
    setInventoryReady(current => ({ ...current, characters: true }));
    dispatch({
      type: "installed-refreshed", scope: "character",
      packages: result.filter(pkg => pkg.content_type === "character").map(pkg => ({ contentType: "character", id: pkg.id, version: pkg.version })),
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
      (row ?? installedHeading.current)?.focus();
      focusMod.current = null;
    }
  }, [id, isActive, mods, view]);

  const reconcileCharacters = async () => {
    try {
      await props.onCharacterCatalogChanged?.();
    } catch (error) {
      console.warn("[ContentLibrary] Failed to reconcile the character catalog:", error);
    }
  };

  async function run(task: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setWorking(true);
    setSuccess(null);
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

  function showInstalled(modId: string) {
    focusMod.current = modId;
    setView("installed");
  }

  function actOnEntry(entry: Readonly<ContentLibraryEntry>, operation: ContentOperation) {
    const handle = () => run(async () => {
      dispatch({ type: "operation-started", operation, contentType: entry.content_type, entryId: entry.id });
      try {
        if (entry.content_type === "character") {
          if (operation === "remove") {
            if (!dependencies.removeCharacter) throw new Error("Character removal is unavailable");
            await dependencies.removeCharacter(entry);
            invalidateCharacterScan();
          }
          else {
            const manifest = await dependencies.installCharacter(entry.id, entry.version, registryUrl);
            invalidateCharacterScan();
            dispatch({ type: "operation-succeeded", operation, contentType: "character", entryId: entry.id, version: manifest.version || entry.version });
          }
          if (operation === "remove") dispatch({ type: "operation-succeeded", operation, contentType: "character", entryId: entry.id });
          await reconcileCharacters();
        } else if (operation !== "remove") {
          const manifest = await dependencies[operation === "install" ? "installMod" : "update"](entry, true, registryUrl);
          dispatch({ type: "operation-succeeded", operation, contentType: "mod", entryId: entry.id, version: manifest?.version || entry.version });
          if (manifest) await recordMod(manifest);
        }
      } catch (error) {
        setLastAction(() => handle);
        dispatch({ type: "operation-failed", operation, contentType: entry.content_type, entryId: entry.id, error });
      }
    });
    if (entry.content_type === "mod") {
      if (operation === "remove") return;
      setConfirmation({
        kind: "permission",
        title: t("contentLibrary.permissionWarningTitle", { defaultValue: "Review MOD permissions" }),
        description: t("contentLibrary.permissionWarning", { defaultValue: "This MOD contains executable code and requests permissions. Review the registry entry before installing." }),
        permissions: entry.permissions,
        confirmLabel: t("contentLibrary.confirmPermissions", { defaultValue: "Review and install" }),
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
          dispatch({ type: "operation-succeeded", operation: "install", contentType: "character", entryId: installed.id, version: installed.version });
          await reconcileCharacters();
        }
        setUrl("");
      } catch (error) {
        setLastAction(() => handle);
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
        setSuccess(t("contentLibrary.removedMod", { name: mod.name }));
        await loadMods({ removed: mod.id });
        installedHeading.current?.focus();
      } catch (error) {
        setLastAction(() => handle);
        dispatch({ type: "operation-failed", contentType: "mod", operation: "remove", entryId: mod.id, error });
      }
    });
    setConfirmation({
      kind: "remove", title: t("contentLibrary.removeModTitle"),
      description: t("contentLibrary.removeModDesc", { name: mod.name }),
      confirmLabel: t("contentLibrary.remove"),
      run: () => { setConfirmation(null); void handle(); },
    });
  }

  function localCommand(command: () => Promise<void>, failureId: string) {
    return () => run(async () => {
      try {
        await command();
      } catch (error) {
        setLastAction(() => localCommand(command, failureId));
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
      setSuccess(t("mods.status.installed", { name: manifest.name }));
      showInstalled(manifest.id);
      await recordMod(manifest);
    }, "local-zip")();
  }

  const relevantScopes: RefreshScope[] = view === "installed" ? ["mods"] : ["registry", state.activeTab === "character" ? "characters" : "mods"];
  const readFunctions = { registry: loadRegistry, characters: loadCharacters, mods: () => loadMods() };
  const refreshing = relevantScopes.some(scope => loading[scope]);
  const error = state.error && state.error.message.includes("steam_mod_restricted")
    ? errorFor("steam_mod_restricted") : state.error;
  const notices = [
    { key: "operation", error, retry: lastAction, dismiss: () => dispatch({ type: "error-dismissed" }) },
    ...relevantScopes.map(scope => ({ key: scope, error: readErrors[scope], retry: readFunctions[scope], dismiss: () => setReadError(scope, null) })),
  ];
  const visibleEntries = selectRegistryEntries(entries, state.activeTab);

  return (
    <section data-content-library className="settings-section content-workspace" aria-labelledby={id + "-title"}>
      <header className="content-workspace-header">
        <h3 id={id + "-title"} className="settings-heading">{t("contentLibrary.title", { defaultValue: "Characters & MODs" })}</h3>
        <div className="content-workspace-toolbar">
          <button type="button" className="content-action" data-content-action="import-zip" disabled={working} onClick={importZip}>
            <Upload size={15} aria-hidden="true" />{t("contentLibrary.importZip")}
          </button>
          <button type="button" className="content-action" data-content-action="refresh" disabled={refreshing}
            onClick={() => { void Promise.all(relevantScopes.map(scope => readFunctions[scope]())); }}>
            <RefreshCw size={15} className={refreshing ? "animate-spin" : ""} aria-hidden="true" />{t("common.actions.refresh")}
          </button>
        </div>
      </header>

      <div className="content-viewbar">
        <div className="content-tabs" role="group" aria-label={t("contentLibrary.title")}>
          {(["browse", "installed"] as const).map(next => (
            <button type="button" key={next} data-content-view={next} aria-pressed={view === next} onClick={() => setView(next)}>
              {t(next === "browse" ? "contentLibrary.browse" : "contentLibrary.installedMods")}
            </button>
          ))}
        </div>
        <p className="settings-description">{t(view === "browse" ? "contentLibrary.browseDesc" : "contentLibrary.installedDesc")}</p>
      </div>

      {distribution.channel === "steam" && <p className="settings-description" data-content-steam-policy>{t("settings.privacy.mods")}</p>}

      {success && <p className="settings-description" role="status">{success}</p>}
      {notices.map(notice => notice.error && (
        <div key={notice.key} role="alert" data-content-error={notice.key} className="content-notice">
          <span><AlertCircle size={14} aria-hidden="true" />{t(notice.error.messageKey, { defaultValue: notice.error.message })}</span>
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

      {view === "browse" ? (
        <>
          <div className="content-source">
            <div className="content-source-actions">
              <div className="content-tabs" role="group" aria-label={t("contentLibrary.browse")}>
                {(["character", "mod"] as const).map(tab => (
                  <button key={tab} type="button" data-content-tab={tab} aria-pressed={state.activeTab === tab}
                    onClick={() => { setUrl(""); dispatch({ type: "tab-selected", tab }); }}>
                    {t(tab === "character" ? "contentLibrary.characters" : "contentLibrary.mods")}
                  </button>
                ))}
              </div>
            </div>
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
          <div className="content-list">
            {loading.registry && entries.length === 0 && <p className="content-empty" role="status">{t("contentLibrary.loading")}</p>}
            {!loading.registry && visibleEntries.length === 0 && !readErrors.registry && <p className="content-empty">
              {t(state.activeTab === "character" ? "contentLibrary.emptyCharacters" : "contentLibrary.emptyMods")}
            </p>}
            {visibleEntries.map(entry => {
              const key = contentKey(entry.content_type, entry.id);
              const versionState = getContentVersionState(entry, state.installedVersions[key]);
              const active = state.pending?.key === key;
              const trust = getContentTrustLabel(entry, registryUrl);
              const action = versionState === "available" ? "install" : versionState === "update-available" ? "update" :
                entry.content_type === "mod" ? "manage" : "remove";
              const preview = getSafePreviewUrl(entry.preview[0] ?? "", entry.download_url);
              const StatusIcon = action === "install" ? Download : action === "update" ? RefreshCw : action === "manage" ? Settings2 : Trash2;
              return (
                <article key={key} data-content-entry={entry.id} className="content-row">
                  <div className="content-row-main">
                    <div className="content-icon">{preview ? <img src={preview} alt="" /> : <Package size={19} aria-hidden="true" />}</div>
                    <div className="content-row-copy">
                      <div className="content-row-title">
                        <h4>{entry.name}</h4>
                        <span data-content-trust={entry.id} className="content-badge">{trust}</span>
                        <span data-content-status={entry.id} className="content-badge">
                          {t(versionState === "installed" ? "contentLibrary.statusInstalled" : versionState === "update-available" ?
                            "contentLibrary.statusUpdate" : "contentLibrary.statusAvailable", { defaultValue: versionState })}
                        </span>
                      </div>
                      <p className="settings-description">v{entry.version} · {entry.author}</p>
                      <p className="content-description">{entry.description}</p>
                    </div>
                    <div className="content-actions">
                      <button type="button" className="content-action" data-content-action={action + ":" + entry.id}
                        disabled={working || !(entry.content_type === "mod" ? inventoryReady.mods : inventoryReady.characters)}
                        onClick={() => action === "manage" ? showInstalled(entry.id) : actOnEntry(entry, action)}>
                        {active ? <RefreshCw size={14} className="animate-spin" aria-hidden="true" /> : <StatusIcon size={14} aria-hidden="true" />}
                        {t(active ? "contentLibrary.working" : "contentLibrary." + action)}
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
          </div>
        </>
      ) : (
        <section className="content-list" aria-labelledby={id + "-installed"}>
          <header className="content-workspace-header">
            <h4 id={id + "-installed"} tabIndex={-1} ref={installedHeading} className="settings-caption">{t("contentLibrary.localInventory")}</h4>
            <button type="button" className="content-action content-action--quiet" data-content-action="stop-active" disabled={working}
              onClick={localCommand(async () => { await dependencies.unloadMod(); setSuccess(t("mods.status.unloaded")); }, "runtime-stop")}>
              <Square size={14} aria-hidden="true" />{t("contentLibrary.stopActive")}
            </button>
          </header>
          <ModList mods={mods} loading={loading.mods} busy={working}
            allowModUi={isActive && distribution.channel !== "steam"} rowPrefix={id + "-mod-"}
            onRemove={removeInstalled} onLoad={modId => void localCommand(async () => {
              await dependencies.loadMod(modId);
              setSuccess(t("mods.status.loaded", { id: modId }));
            }, modId)()} />
        </section>
      )}

      {isActive && confirmation && <ConfirmContentAction target={confirmation} id={id + "-confirm"}
        cancel={() => setConfirmation(null)} cancelLabel={t("contentLibrary.cancel", { defaultValue: "Cancel" })} />}
    </section>
  );
}
