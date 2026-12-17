import { commands, events, type PetConfig } from "@/lib/generated/ipc";
import { getKokoroErrorMessage } from "@/lib/kokoro-bridge";
import { useIsPresent } from "framer-motion";
import { useState, useEffect, useCallback, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

const isMac = navigator.platform.toUpperCase().includes("MAC");

// Convert Tauri shortcut string to display string
function shortcutToDisplay(shortcut: string): string {
    return shortcut
        .replace("CmdOrCtrl", isMac ? "⌘" : "Ctrl")
        .replace("Alt", isMac ? "⌥" : "Alt")
        .replace("Shift", "Shift")
        .split("+")
        .join(" + ");
}

// Convert recorded keys to Tauri shortcut string
function keysToTauri(keys: Set<string>): string {
    const parts: string[] = [];
    if (keys.has("Meta") || keys.has("Control")) parts.push("CmdOrCtrl");
    if (keys.has("Shift")) parts.push("Shift");
    if (keys.has("Alt")) parts.push("Alt");
    // Find the main key (non-modifier)
    const modifiers = new Set(["Meta", "Control", "Shift", "Alt"]);
    for (const k of keys) {
        if (!modifiers.has(k)) {
            parts.push(k.length === 1 ? k.toUpperCase() : k);
        }
    }
    return parts.join("+");
}

export default function PetTab({ isActive }: { isActive: boolean }) {
    const isPresent = useIsPresent();
    const [config, setConfig] = useState<PetConfig | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [windowBusy, setWindowBusy] = useState(false);
    const [windowError, setWindowError] = useState<string | null>(null);
    const mounted = useRef(false);
    const lastUpdate = useRef<PetConfig | null>(null);
    const recordingKeys = useRef(new Set<string>());
    const [saved, setSaved] = useState(false);
    const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const [shortcutBusy, setShortcutBusy] = useState(false);
    const [shortcutError, setShortcutError] = useState<string | null>(null);
    const [recording, setRecording] = useState(false);
    const [recordingDisplay, setRecordingDisplay] = useState("");
    const { t } = useTranslation();

    const persistShortcut = useCallback(async (nextConfig: PetConfig) => {
        const before = lastUpdate.current;
        clearTimeout(savedTimer.current);
        setSaved(false);
        setShortcutError(null);
        setShortcutBusy(true);
        try {
            await commands.savePetConfig(nextConfig);
            if (!mounted.current) return;
            const latest = lastUpdate.current;
            if (latest === before) {
                setConfig(config => config && { ...config, shortcut: nextConfig.shortcut });
            } else if (latest?.shortcut !== nextConfig.shortcut) {
                return;
            }
            setSaved(true);
            savedTimer.current = setTimeout(() => setSaved(false), 2000);
        } catch (error) {
            // The command can persist/emit the config before registration fails.
            // Keep observed state and report that applying the shortcut failed.
            if (mounted.current) setShortcutError(getKokoroErrorMessage(error));
        } finally {
            if (mounted.current) setShortcutBusy(false);
        }
    }, []);

    const startRecording = () => {
        recordingKeys.current.clear();
        setShortcutError(null);
        setRecordingDisplay("");
        setRecording(true);
    };

    // Settings keeps hidden tabs mounted, and the overlay stays mounted during its exit.
    useLayoutEffect(() => {
        if (!recording) return;
        if (!isActive || !isPresent || !config) {
            setRecording(false);
            return;
        }

        const pressedKeys = recordingKeys.current;
        const onKeyDown = (e: KeyboardEvent) => {
            e.preventDefault();
            pressedKeys.add(e.key === " " ? "Space" : e.key);
            // Build display string live
            const parts: string[] = [];
            if (pressedKeys.has("Meta")) parts.push(isMac ? "⌘" : "Win");
            if (pressedKeys.has("Control")) parts.push("Ctrl");
            if (pressedKeys.has("Shift")) parts.push("Shift");
            if (pressedKeys.has("Alt")) parts.push(isMac ? "⌥" : "Alt");
            const modifiers = new Set(["Meta", "Control", "Shift", "Alt"]);
            for (const k of pressedKeys) {
                if (!modifiers.has(k)) parts.push(k.length === 1 ? k.toUpperCase() : k);
            }
            setRecordingDisplay(parts.join(" + "));
        };

        const onKeyUp = () => {
            const tauri = keysToTauri(pressedKeys);
            if (tauri) {
                void persistShortcut({ ...config, shortcut: tauri });
            }
            pressedKeys.clear();
            setRecording(false);
        };

        document.addEventListener("keydown", onKeyDown);
        document.addEventListener("keyup", onKeyUp);
        return () => {
            document.removeEventListener("keydown", onKeyDown);
            document.removeEventListener("keyup", onKeyUp);
        };
    }, [config, isActive, isPresent, persistShortcut, recording]);

    const loadConfig = useCallback(() => {
        setLoadError(null);
        // A full update from the pet window may arrive before this snapshot.
        commands.getPetConfig()
            .then(snapshot => setConfig(current => current ?? snapshot))
            .catch(error => setLoadError(getKokoroErrorMessage(error)));
    }, []);

    useEffect(() => {
        mounted.current = true;
        loadConfig();

        const unlistenClosed = events.petWindowClosed.listen(() => {
            console.log("[PetTab] Pet window closed, updating config");
            setConfig(c => c && { ...c, enabled: false });
        });

        const unlistenConfig = events.petConfigUpdated.listen((event) => {
            lastUpdate.current = event.payload;
            setConfig(event.payload);
        });

        return () => {
            mounted.current = false;
            clearTimeout(savedTimer.current);
            unlistenClosed.then(fn => fn()).catch(console.error);
            unlistenConfig.then(fn => fn()).catch(console.error);
        };
    }, [loadConfig]);

    // savePetConfig replaces the entire snapshot; never write guessed settings.
    if (!config) {
        return loadError === null ? (
            <p role="status">{t("settings.pet.title")}…</p>
        ) : (
            <div role="alert">
                <p>{t("settings.pet.title")}: {loadError}</p>
                <button type="button" onClick={loadConfig}>{t("common.actions.refresh")}</button>
            </div>
        );
    }

    const handleWindowAction = async (action: "show" | "hide" | "reset") => {
        setWindowBusy(true);
        setWindowError(null);
        const before = lastUpdate.current;
        try {
            if (action === "reset") await commands.movePetWindow(100, 100);
            else if (action === "show") await commands.showPetWindow();
            else await commands.hidePetWindow();

            // Native show/hide already persist visibility and broadcast the full config.
            // A later event (including another window hiding the pet) wins over this action.
            const superseded = () => !mounted.current || before !== lastUpdate.current;
            if (action !== "reset" && superseded()) return;

            const beforeRead = lastUpdate.current;
            const snapshot = await commands.getPetConfig();
            const latest = lastUpdate.current;
            const current = latest && latest !== beforeRead ? latest : snapshot;
            let next: PetConfig;
            if (action === "reset") {
                next = { ...current, position_x: 100, position_y: 100 };
            } else {
                if (superseded()) return;
                // Hide can succeed without an existing window to update the saved flag.
                const enabled = action === "show";
                if (current.enabled === enabled) {
                    setConfig(current);
                    return;
                }
                next = { ...current, enabled };
            }
            await commands.savePetConfig(next);
            if (latest === lastUpdate.current) setConfig(next);
        } catch (error) {
            setWindowError(getKokoroErrorMessage(error));
        } finally {
            setWindowBusy(false);
        }
    };

    const labelStyle: React.CSSProperties = {
        fontSize: "12px",
        color: "var(--color-text-secondary)",
        textTransform: "uppercase",
        letterSpacing: "0.08em",
        fontWeight: 600,
        marginBottom: "6px",
    };

    const inputStyle: React.CSSProperties = {
        width: "100%",
        background: "var(--color-bg-surface-soft)",
        border: "1px solid var(--color-border)",
        borderRadius: "8px",
        padding: "8px 12px",
        color: "var(--color-text-primary)",
        fontSize: "13px",
        outline: "none",
    };

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
            {/* Enable toggle */}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <div>
                    <div style={{ fontSize: "14px", fontWeight: 600, color: "var(--color-text-primary)" }}>
                        {t("settings.pet.title")}
                    </div>
                    <div style={{ fontSize: "12px", color: "var(--color-text-muted)", marginTop: "2px" }}>
                        {t("settings.pet.description")}
                    </div>
                </div>
                <button
                    role="switch"
                    aria-label={t("settings.pet.title")}
                    aria-checked={config.enabled}
                    disabled={windowBusy || shortcutBusy}
                    onClick={() => handleWindowAction(config.enabled ? "hide" : "show")}
                    style={{
                        width: "44px", height: "24px", borderRadius: "12px", border: "none",
                        background: config.enabled ? "var(--color-accent)" : "var(--color-border)",
                        cursor: "pointer", position: "relative", transition: "background 0.2s",
                    }}
                >
                    <div style={{
                        position: "absolute", top: "3px",
                        left: config.enabled ? "23px" : "3px",
                        width: "18px", height: "18px", borderRadius: "50%",
                        background: "#fff", transition: "left 0.2s",
                    }} />
                </button>
            </div>

            {windowError && <p role="alert">{windowError}</p>}

            {/* Shortcut */}
            <div>
                <div style={labelStyle}>{t("settings.pet.shortcut_label")}</div>
                <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                    <div style={{
                        flex: 1, ...inputStyle,
                        display: "flex", alignItems: "center",
                        color: recording ? "var(--color-accent)" : "var(--color-text-primary)",
                        fontFamily: "var(--font-mono)",
                        fontSize: "12px",
                        fontWeight: 500,
                        letterSpacing: 0,
                        minHeight: "36px",
                    }}>
                        {recording ? recordingDisplay || t("settings.pet.record_prompt") : shortcutToDisplay(config.shortcut)}
                    </div>
                    <button
                        onClick={startRecording}
                        disabled={recording || windowBusy || shortcutBusy}
                        style={{
                            padding: "8px 14px", borderRadius: "8px",
                            border: "1px solid var(--color-border)",
                            background: recording ? "var(--color-accent)" : "var(--color-bg-surface-soft)",
                            color: recording ? "#fff" : "var(--color-text-secondary)",
                            fontSize: "12px", cursor: recording ? "default" : "pointer",
                            whiteSpace: "nowrap",
                        }}
                    >
                        {recording ? t("settings.pet.recording") : t("settings.pet.record")}
                    </button>
                </div>
                <div style={{ fontSize: "11px", color: "var(--color-text-muted)", marginTop: "4px" }}>
                    {saved ? t("settings.pet.saved") : t("settings.pet.shortcut_hint")}
                </div>
                {shortcutError !== null && (
                    <p role="alert">{t("settings.pet.shortcut_apply_failed", { error: shortcutError })}</p>
                )}
            </div>

            {/* Reset position */}
            <div>
                <div style={labelStyle}>{t("settings.pet.position_label")}</div>
                <button
                    disabled={windowBusy || shortcutBusy}
                    onClick={() => handleWindowAction("reset")}
                    style={{
                        padding: "8px 16px", borderRadius: "8px", border: "1px solid var(--color-border)",
                        background: "var(--color-bg-surface-soft)", color: "var(--color-text-secondary)",
                        fontSize: "13px", cursor: "pointer",
                    }}
                >
                    {t("settings.pet.reset_position")}
                </button>
            </div>

        </div>
    );
}
