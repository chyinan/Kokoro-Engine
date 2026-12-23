import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import {
    CircleHelp, X, Plug, UserRound, AudioLines, Blocks, Box, Check, Sparkles, Search, ChevronRight,
    BrainCircuit, Mic, ScanEye, Server, Bot, Shield, DatabaseBackup, Ghost, Info, RotateCcw, Globe2, Monitor,
} from "lucide-react";
import { APP_SETTING_KEYS, readBooleanSetting, writeBooleanSetting } from "@/lib/app-settings";
import logo from "../../../../src-tauri/icons/128x128.png";
import { version } from "../../../../package.json";
import { SETTINGS_GROUPS, getSettingsGroupForTab, relatedSettingsTabs, type SettingsTabId } from "./settings-groups";
import { settingsApplyMode } from "./settings-workflow";
import "./settings-dialog.css";

const tourPages = Object.values(SETTINGS_GROUPS).flatMap(group => group.tabs);

const icons = {
    persona: UserRound, model: Box, tts: AudioLines, stt: Mic, bg: Monitor, imagegen: Sparkles,
    vision: ScanEye, memory: BrainCircuit, mcp: Server, mods: Blocks, bot: Bot, api: Plug,
    privacy: Shield, jailbreak: Shield, pet: Ghost, backup: DatabaseBackup, about: Info,
} satisfies Record<SettingsTabId, typeof Box>;

const keywords: Partial<Record<SettingsTabId, string>> = {
    api: "api llm openai ollama anthropic deepseek", model: "vrm live2d hiyori fps",
    tts: "tts edge gpt-sovits", stt: "stt whisper", bot: "bot qq telegram discord line webhook",
    mcp: "mcp", mods: "mod", about: "kokoro engine",
};

// Search only localized control labels and fixed provider names, never user-entered values.
const searchableLabels: Partial<Record<SettingsTabId, string[]>> = {
    bg: ["app_language.label"],
    api: ["api.api_key", "api.provider_label", "api.endpoint_url"],
    bot: ["sidebar.bot_terms"],
    persona: ["sidebar.profile_terms", "persona.proactive.label", "persona.user_profile.title", "persona.edit.avatar"],
    model: ["sidebar.model_terms", "model.preview.display", "model.gaze_tracking.label", "model.render_fps.label", "model.preview.library", "model.preview.cueManagement"],
    memory: ["memory.toggle.label", "memory.dream.title", "memory.tabs.timeline"],
    tts: ["sidebar.voice_terms", "tts.active_settings.voice", "tts.active_settings.speed", "tts.active_settings.pitch", "tts.alignment.title"],
    stt: ["stt.voice_input.title", "stt.voice_interrupt.title", "stt.wake_word.title"],
    vision: ["vision.auto.label", "vision.proactive.label", "vision.camera.enable.label"],
    backup: ["backup.auto_title"],
    pet: ["sidebar.pet_terms", "pet.title", "pet.shortcut_label"],
};

interface SettingsDialogProps {
    tourFromWelcome?: boolean;
    isOpen: boolean;
    activeTab: SettingsTabId;
    onTabChange: (tab: SettingsTabId) => void;
    onCancel: () => void;
    onSave: () => void;
    saved: boolean;
    saveError: string | null;
    settingsWritePending: boolean;
    characterName?: string;
    portrait?: string;
    displayDirty: boolean;
    resetDisplay: () => void;
    children: ReactNode;
}

export function SettingsDialog({
    isOpen, tourFromWelcome, activeTab, onTabChange, onCancel, onSave, characterName, portrait,
    saved, saveError, settingsWritePending, displayDirty, resetDisplay, children,
}: SettingsDialogProps) {
    const { t } = useTranslation();
    const dialog = useRef<HTMLDivElement>(null);
    const pageHeading = useRef<HTMLHeadingElement>(null);
    const focusNextPage = useRef(false);
    const search = useRef<HTMLInputElement>(null);
    const reduceMotion = useReducedMotion();
    const nav = useRef<HTMLElement>(null);
    const [query, setQuery] = useState("");
    const [tour, setTour] = useState<"invite" | "active" | "closed">(() =>
        readBooleanSetting(APP_SETTING_KEYS.settingsTourSeen, false) ? "closed" : "invite");
    const index = tourPages.indexOf(activeTab);
    const last = index === tourPages.length - 1;
    const nextPage = tourPages[index + 1];
    const guide = (key: string) => t(`settingsTour.${key}`);
    const term = query.trim().toLowerCase();
    const group = getSettingsGroupForTab(activeTab);
    const peers = relatedSettingsTabs(activeTab);
    const workflow = settingsApplyMode[activeTab];
    const label = (id: SettingsTabId) => t(`settings.tabs.${id}`);
    const heading = (id: SettingsTabId) => {
        const pages = relatedSettingsTabs(id);
        const category = pages[0];
        return pages.length > 1 || category === "api"
            ? t(`settings.sidebar.${category}`) : label(id);
    };
    const matches = (id: SettingsTabId) => {
        if (!term) return id !== "about" && relatedSettingsTabs(id)[0] === id;
        const controls = searchableLabels[id]?.map(key => t(`settings.${key}`)) ?? [];
        if (id === "mods") controls.push(t("contentLibrary.browse"), t("contentLibrary.installedMods"), t("contentLibrary.mods"));
        return [label(id), heading(id), keywords[id], id, t(`settings.sidebar.${getSettingsGroupForTab(id)}`), ...controls]
            .join(" ").toLowerCase().includes(term);
    };
    const navigate = (id: SettingsTabId, focusHeading = false) => {
        focusNextPage.current = Boolean(term) || (focusHeading && id !== activeTab);
        setQuery("");
        onTabChange(id);
        if (!term && focusHeading && id === activeTab) pageHeading.current?.focus({ preventScroll: true });
    };

    // Selected search results can disappear when the paired sidebar entry returns.
    const changeTour = (state: "active" | "closed", firstPage = false) => {
        writeBooleanSetting(APP_SETTING_KEYS.settingsTourSeen, true);
        setTour(state);
        if (firstPage) navigate(tourPages[0], true);
    };
    useLayoutEffect(() => {
        if (isOpen && tourFromWelcome) {
            writeBooleanSetting(APP_SETTING_KEYS.settingsTourSeen, true);
            setTour("active");
        }
    }, [isOpen, tourFromWelcome]);
    useEffect(() => {
        if (!isOpen && tour === "active") setTour("closed");
    }, [isOpen, tour]);

    // Move focus after the new heading has rendered, rather than blurring to the page.
    useLayoutEffect(() => {
        if (!isOpen) {
            focusNextPage.current = false;
        } else if (!term && focusNextPage.current) {
            focusNextPage.current = false;
            pageHeading.current?.focus({ preventScroll: true });
        }
    }, [isOpen, term, activeTab]);

    useEffect(() => {
        if (!isOpen) return;
        const previous = document.activeElement;
        pageHeading.current?.focus({ preventScroll: true });
        return () => {
            if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
        };
    }, [isOpen]);

    useEffect(() => {
        if (!isOpen) { setQuery(""); return; }
        const handleKey = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return;
            if (event.key === "Tab" && dialog.current) {
                const focusable = Array.from(dialog.current.querySelectorAll<HTMLElement>(
                    'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], summary, [tabindex="0"]',
                )).filter(element => element.tabIndex >= 0 && element.getClientRects().length > 0 && !element.closest('[inert]'));
                const first = focusable[0];
                const last = focusable[focusable.length - 1];
                const current = document.activeElement;
                if (first && last && (event.shiftKey ? current === first : current === last)) {
                    event.preventDefault();
                    (event.shiftKey ? last : first).focus();
                }
            }
            if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "k") {
                event.preventDefault();
                search.current?.focus();
                search.current?.select();
            }
            if (event.key === "Escape" && !event.repeat) {
                if (query || document.activeElement === search.current) {
                    event.preventDefault();
                    setQuery("");
                    const focused = document.activeElement;
                    if (focused === search.current || nav.current?.contains(focused)) {
                        pageHeading.current?.focus();
                    }
                } else onCancel();
            }
        };
        // Handle shortcuts after the select portal and pet key recorder.
        window.addEventListener("keydown", handleKey);
        return () => window.removeEventListener("keydown", handleKey);
    }, [isOpen, onCancel, query]);

    useEffect(() => {
        if (!isOpen || !nav.current) return;
        if (term) nav.current.scrollTop = 0;
        else nav.current.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: "nearest" });
    }, [isOpen, activeTab, term]);

    const entry = (id: SettingsTabId) => {
        const Icon = icons[id];
        const selected = term ? id === activeTab : peers.includes(id);
        const title = term ? label(id) : heading(id);
        return (
            <button key={id} type="button" title={title} aria-current={selected ? "page" : undefined}
                data-settings-group-tab={getSettingsGroupForTab(id)} data-settings-tab={id}
                data-onboarding-id={id === "api" || id === "persona" ? `settings-tab-${id}` : undefined}
                className="settings-nav-item" onClick={() => navigate(id)}>
                {selected && (
                    <motion.i aria-hidden="true" className="settings-nav-highlight"
                        layoutId={reduceMotion || term ? undefined : "settings-nav-highlight"}
                        transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }} />
                )}
                <Icon size={17} strokeWidth={1.7} /><span>{title}</span>
                {id === "about" && !term && <small>v{version}</small>}
            </button>
        );
    };
    const groups = Object.values(SETTINGS_GROUPS).map(({ id, tabs }) => ({ id, tabs: tabs.filter(matches) }));

    return (
        <AnimatePresence>
            {isOpen && (
                <motion.div className="settings-overlay"
                    onMouseDown={event => { if (event.target === event.currentTarget) onCancel(); }}
                    initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                    transition={{ duration: 0.16 }}>
                    <motion.div ref={dialog} className="settings-window" role="dialog" aria-modal="true"
                        aria-label={t("settings.title")} initial={{ scale: 0.98, y: 10 }} animate={{ scale: 1, y: 0 }}
                        exit={{ scale: 0.98, y: 10 }} transition={{ duration: 0.18 }}>
                        <aside className="settings-rail">
                            <div className="settings-brand"><img src={logo} alt="" />Kokoro Engine</div>
                            <label className="settings-filter">
                                <Search size={16} />
                                <input type="search" ref={search} value={query} autoComplete="off"
                                    aria-label={t("settings.sidebar.search")} placeholder={t("settings.sidebar.search")}
                                    onChange={event => setQuery(event.target.value)}
                                    onKeyDown={event => {
                                        if (event.nativeEvent.isComposing) return;
                                        const first = nav.current?.querySelector<HTMLButtonElement>("button");
                                        if (event.key === "Enter" && term && first) {
                                            event.preventDefault();
                                            first.click();
                                        }
                                        if (event.key === "ArrowDown") {
                                            event.preventDefault();
                                            first?.focus();
                                        }
                                    }}/>
                                {!query && <kbd>Ctrl K</kbd>}
                            </label>
                            <motion.nav layoutScroll ref={nav} aria-label={t("settings.title")} className="settings-nav scrollable">
                                {groups.map(({ id, tabs }) => tabs.length > 0 && (
                                    <div key={id} data-settings-group={id}>
                                        <h3>{t(`settings.sidebar.${id}`)}</h3>
                                        {tabs.map(entry)}
                                    </div>
                                ))}
                                {groups.every(({ tabs }) => !tabs.length) && <p role="status">{t("settings.sidebar.empty")}</p>}
                            </motion.nav>
                            {!term && <div className="settings-about">{entry("about")}</div>}
                        </aside>
                        <div className="settings-workspace">
                            <header className="settings-header">
                                <h2 ref={pageHeading} tabIndex={-1}>{heading(activeTab)}</h2>
                                {(activeTab === "model" || activeTab === "tts") && characterName && (
                                    <button type="button" className="settings-role" onClick={() => navigate("persona")}
                                        title={t("settings.sidebar.role")}>
                                        {portrait ? <img src={portrait} alt="" /> : <UserRound size={16} />}
                                        <span>{characterName}</span><ChevronRight size={14} />
                                    </button>
                                )}
                                {group !== "character" && activeTab !== "about" && (
                                    <span className="settings-scope"><Globe2 size={13} />{t("settings.model.preview.global")}</span>
                                )}
                                {tour === "closed" && (
                                    <button type="button" className="settings-close" title={guide("start")}
                                        aria-label={guide("start")} onClick={() => changeTour("active")}>
                                        <CircleHelp size={17} />
                                    </button>
                                )}
                                <button className="settings-close" type="button" onClick={onCancel}
                                    data-onboarding-id="settings-close-button" aria-label={t("settings.sidebar.close")}>
                                    <X size={18} />
                                </button>
                            </header>
                            {peers.length > 1 && (
                                <div className="settings-related">
                                    {peers.map(id => (
                                        <button type="button" key={id} aria-pressed={id === activeTab}
                                            data-settings-subtab={id} onClick={event => navigate(id, event.detail === 0)}>{label(id)}</button>
                                    ))}
                                </div>
                            )}
                            {tour !== "closed" && (
                                <div className="settings-tour" data-settings-tour={tour}>
                                    <div className="settings-tour-copy" aria-live="polite" aria-atomic="true">
                                        {tour === "active" ? <>
                                            <strong>
                                                <span>{index + 1} / {tourPages.length}</span>
                                                {label(activeTab)}
                                            </strong>
                                            <p>{guide(activeTab)}</p>
                                        </> : guide("intro")}
                                    </div>
                                    {tour === "active" && (
                                        <div className="settings-tour-progress" aria-hidden="true"
                                            style={{ width: `${100 * (index + 1) / tourPages.length}%` }} />
                                    )}
                                    {tour === "active" && index > 0 && (
                                        <button type="button" onClick={() => navigate(tourPages[index - 1])}>{guide("prev")}</button>
                                    )}
                                    {(tour === "invite" || !last) && (
                                        <button type="button" onClick={() => changeTour("closed")}>{guide("skip")}</button>
                                    )}
                                    <button type="button" className="settings-tour-next"
                                        title={tour === "active" && nextPage ? label(nextPage) : undefined}
                                        onClick={() => {
                                            if (tour === "invite") changeTour("active", true);
                                            else if (last) changeTour("closed");
                                            else navigate(nextPage);
                                        }}>{guide(tour === "invite" ? "start" : last ? "finish" : "next")}</button>
                                </div>
                            )}
                            {children}
                            <footer className="settings-footer">
                                <span className="settings-mode" data-settings-apply-mode={workflow}>
                                    {t(`settings.workflow.${workflow}`)}
                                </span>
                                {activeTab === "model" && <button type="button" onClick={resetDisplay}
                                    disabled={settingsWritePending} className="settings-reset" title={t("settings.sidebar.reset")}>
                                    <RotateCcw size={15} /><span>{t("settings.sidebar.reset")}</span>
                                </button>}
                                {saveError
                                    ? <span role="alert" className="settings-error" title={saveError}>{saveError}</span>
                                    : activeTab === "model" && displayDirty && <small>{t("settings.sidebar.dirty")}</small>}
                                <button type="button" data-onboarding-id="settings-cancel-button" onClick={onCancel}
                                    title={t("settings.workflow.cancelAll")}>
                                    {t("common.actions.cancel")}
                                </button>
                                <button type="button" className="settings-save" onClick={onSave}
                                    disabled={settingsWritePending} data-onboarding-id="settings-save-button">
                                    <Check size={17}/>{saved ? t("common.actions.saved") : t("settings.workflow.saveAll")}
                                </button>
                            </footer>
                        </div>
                    </motion.div>
                </motion.div>
            )}
        </AnimatePresence>
    );
}
