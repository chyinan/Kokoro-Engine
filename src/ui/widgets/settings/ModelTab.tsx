import { SettingsSwitch } from "./SettingsSwitch";
import { useState, useEffect, useId, useLayoutEffect, useRef } from "react";
import { useActionDialog } from "@/ui/widgets/ActionDialog";
import { clsx } from "clsx";
import { useTranslation } from "react-i18next";
import { EyeOff, Eye, FolderOpen, SlidersHorizontal, RefreshCw, Trash2, Check, Download, Pencil, Globe2, ChevronLeft } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { open, save } from "@tauri-apps/plugin-dialog";
import { labelClasses } from "../../styles/settings-primitives";
import { Select } from "@/components/ui/select";
import { distribution } from "@/lib/distribution";
import { DEFAULT_VRM_MODEL_ID, DEFAULT_VRM_MODEL_NAME } from "@/lib/generated/ipc";
import { ModelCard, ModelPreview, type PreviewModel } from "./ModelPreview";
import { Live2dCuePreview, type CuePreviewRequest } from "./Live2dCuePreview";
import { Live2dCueSuggestions } from "./Live2dCueSuggestions";
import VrmModelPicker, { type VrmMutation } from "./VrmModelPicker";
import {
    importLive2dZip,
    importLive2dFolder,
    exportLive2dModel,
    getKokoroErrorMessage,
    listLive2dModels,
    deleteLive2dModel,
    renameLive2dModel,
    getLive2dModelProfile,
    saveLive2dModelProfile,
    BUILTIN_LIVE2D_MODEL_PATH,
} from "../../../lib/kokoro-bridge";
import type { Live2dCueBinding, Live2dModelInfo, Live2dModelProfile } from "../../../lib/kokoro-bridge";
import type { AvatarDisplayMode } from "@/features/avatar/AvatarStage";
import type { VrmQuality } from "@/features/vrm/vrm-quality";

const INTERACTION_GESTURES = [
    { value: "tap" },
    { value: "long_press" },
    { value: "rapid_tap" },
    { value: "*" },
] as const;

const INTERACTION_AREAS = [
    { value: "eyes" },
    { value: "lips" },
    { value: "face" },
    { value: "head" },
    { value: "hair" },
    { value: "hand" },
    { value: "arm" },
    { value: "chest" },
    { value: "body" },
    { value: "leg" },
    { value: "skirt" },
    { value: "accessory" },
    { value: "*" },
] as const;

const PRESET_INTERACTION_AREA_VALUES = INTERACTION_AREAS.map((area) => area.value);

const emptyCueDraft = { key: null as string | null, name: "", expression: "", motionGroup: "" };
const emptyInteractionDraft = { key: null as string | null, gesture: "tap", area: "face", cue: "" };

// Closing the panel can unmount this editor before its full-profile write completes.
const pendingProfileWrites = new Map<string, Promise<Live2dModelProfile>>();

function finishDraft<T extends { key: string | null }>(submitted: T, savedKey: string, empty: T) {
    return (current: T): T => {
        if (current === submitted) return empty;
        // A further edit of the renamed entry must target its new key.
        if (submitted.key && current.key === submitted.key) return { ...current, key: savedKey };
        return current;
    };
}

export function sanitizeSemanticCueMap(input: Record<string, string>): Record<string, string> {
    return Object.fromEntries(
        Object.entries(input).filter(([key]) => key.startsWith("interaction:")),
    );
}

const buildInteractionSemanticKey = (gesture: string, area: string) =>
    `interaction:${gesture.toLowerCase()}_${area.toLowerCase()}`;

const parseInteractionSemanticKey = (key: string) => {
    const suffix = key.startsWith("interaction:") ? key.slice("interaction:".length) : key;
    // Both the gesture and a model-defined hit area can contain underscores.
    const gesture = INTERACTION_GESTURES.find(({ value }) => suffix.startsWith(`${value}_`));
    const separator = gesture?.value.length ?? suffix.lastIndexOf("_");
    if (separator === -1) return { gesture: suffix || "tap", area: "face" };
    return { gesture: suffix.slice(0, separator) || "tap", area: suffix.slice(separator + 1) || "face" };
};

export interface ModelTabProps {
    isActive?: boolean;
    displayMode: AvatarDisplayMode;
    onDisplayModeChange: (mode: AvatarDisplayMode) => void;
    customModelPath: string | null;
    onCustomModelPathChange: (path: string | null) => void;
    vrmModel?: string | null;
    vrmQuality?: VrmQuality;
    onVrmQualityChange?: (quality: VrmQuality) => void;
    savedVrmModel?: string | null;
    onVrmModelChange?: (id: string | null) => void;
    onVrmMutationChange?: (operation: VrmMutation | null) => void;
    vrmDeletePending?: boolean;
    settingsWritePending?: boolean;
    gazeTracking?: boolean;
    onGazeTrackingChange?: (enabled: boolean) => void;
    renderFps: number;
    onRenderFpsChange: (fps: number) => void;
}

export default function ModelTab(props: ModelTabProps) {
    const { vrmModel = null, onVrmModelChange, onVrmMutationChange, isActive = true } = props;
    const { t } = useTranslation();
    const libraryId = useId();
    const [libraryOpen, setLibraryOpen] = useState(!import.meta.env.KOKORO_HAS_HIYORI && !import.meta.env.KOKORO_HAS_DEFAULT_VRM);
    const previousLibraryOpen = useRef(libraryOpen);
    const openLibraryButton = useRef<HTMLButtonElement>(null);
    const closeLibraryButton = useRef<HTMLButtonElement>(null);
    useLayoutEffect(() => {
        if (previousLibraryOpen.current === libraryOpen) return;
        previousLibraryOpen.current = libraryOpen;
        // The triggering button is removed or hidden when opening or closing the library.
        (libraryOpen ? closeLibraryButton : openLibraryButton).current?.focus();
    }, [libraryOpen]);
    const [vrmNotice, setVrmNotice] = useState<string | null>(null);
    const [vrmName, setVrmName] = useState<string>();
    const [liveName, setLiveName] = useState<string>();
    const lastVrm = useRef<string | null>(null);
    const [choosingVrm, setChoosingVrm] = useState(false);
    const showVrm = choosingVrm || vrmModel !== null || !import.meta.env.KOKORO_HAS_HIYORI;

    const cueOnly = !showVrm && !distribution.allowCustomLive2d;
    const editorLabel = t(cueOnly ? "settings.model.preview.cueManagement" : "settings.model.preview.library");
    const EditorIcon = cueOnly ? SlidersHorizontal : FolderOpen;

    const switchModelType = (vrm: boolean) => {
        if (vrm === showVrm) {
            if (vrm && !vrmModel && !import.meta.env.KOKORO_HAS_DEFAULT_VRM) setLibraryOpen(true);
            return;
        }
        if (vrm && !lastVrm.current && !import.meta.env.KOKORO_HAS_DEFAULT_VRM) {
            setChoosingVrm(true);
            setLibraryOpen(true);
            return;
        }
        setChoosingVrm(false);
        if (!vrm) lastVrm.current = vrmModel;
        // The built-in ID is available even before an asynchronous library scan finishes.
        onVrmModelChange?.(vrm ? lastVrm.current ?? DEFAULT_VRM_MODEL_ID : null);
    };

    const liveBuiltin = !distribution.allowCustomLive2d || !props.customModelPath ||
        props.customModelPath === BUILTIN_LIVE2D_MODEL_PATH;
    const vrmBuiltin = import.meta.env.KOKORO_HAS_DEFAULT_VRM &&
        (vrmModel ?? lastVrm.current ?? DEFAULT_VRM_MODEL_ID) === DEFAULT_VRM_MODEL_ID;
    const vrm: PreviewModel = {
        format: "vrm",
        builtin: vrmBuiltin,
        name: vrmBuiltin ? DEFAULT_VRM_MODEL_NAME : vrmName || (vrmModel ? t("settings.model.preview.custom") : "VRM"),
        notice: vrmNotice,
        empty: !vrmModel && !import.meta.env.KOKORO_HAS_DEFAULT_VRM,
    };
    const live: PreviewModel = {
        format: "live",
        builtin: liveBuiltin,
        name: liveBuiltin ? "Hiyori" : liveName || t("settings.model.preview.custom"),
    };
    const selected = showVrm ? vrm : live;

    return (
        <div className="model-workspace">
            {!libraryOpen && <div className="model-preview-grid">
                {isActive && <ModelPreview model={selected} displayMode={props.displayMode}
                    onDisplayModeChange={props.onDisplayModeChange} />}
                <div className="model-options">
                    <section>
                        <div className="model-section-title">
                            <h3>{t("settings.model.preview.select")}</h3>
                            <button ref={openLibraryButton} type="button" className="model-library-toggle" aria-controls={libraryId}
                                onClick={() => setLibraryOpen(true)}>
                                <EditorIcon size={16} aria-hidden="true" />{editorLabel}
                            </button>
                        </div>
                        <div role="group" aria-label={t("settings.model.type")} className="model-cards">
                            {onVrmModelChange && <ModelCard model={vrm} active={showVrm} disabled={props.vrmDeletePending}
                                onSelect={() => switchModelType(true)} />}
                            {import.meta.env.KOKORO_HAS_HIYORI && <ModelCard model={live} active={!showVrm} disabled={props.vrmDeletePending}
                                onSelect={() => switchModelType(false)} />}
                        </div>
                        {showVrm && vrmNotice && <p className="mt-3 text-xs text-amber-300 break-words" role="alert">{vrmNotice}</p>}
                    </section>
                    <ModelDisplayControls {...props} showVrm={showVrm} />
                </div>
            </div>}
            {/* Keep editors mounted while browsing the preview so draft edits and file operations survive. */}
            <section id={libraryId} hidden={!libraryOpen} className="model-library">
                <div className="model-section-title">
                    <button ref={closeLibraryButton} type="button" className="model-library-toggle" onClick={() => {
                            setChoosingVrm(false);
                            setLibraryOpen(false);
                        }}>
                        <ChevronLeft size={17} />{t("settings.model.preview.select")}
                    </button>
                    <h3>{showVrm ? "VRM" : "Live2D"} · {editorLabel}</h3>
                </div>
                {showVrm && onVrmModelChange && (
                    <VrmModelPicker
                        selectedId={vrmModel ?? (import.meta.env.KOKORO_HAS_DEFAULT_VRM ? DEFAULT_VRM_MODEL_ID : null)}
                        onSelectedName={setVrmName}
                        onNotice={setVrmNotice}
                        onSelect={id => {
                            setChoosingVrm(false);
                            onVrmModelChange(id ?? props.savedVrmModel ?? (import.meta.env.KOKORO_HAS_DEFAULT_VRM ? DEFAULT_VRM_MODEL_ID : null));
                        }}
                        onMutationChange={onVrmMutationChange}
                        deleteDisabled={props.settingsWritePending}
                    />
                )}
                {!showVrm && <Live2DModelEditor {...props} isActive={libraryOpen && isActive} onSelectedName={setLiveName} />}
            </section>
        </div>
    );
}

function ModelDisplayControls({
    showVrm, vrmQuality, onVrmQualityChange,
    gazeTracking = true, onGazeTrackingChange,
    renderFps, onRenderFpsChange,
}: ModelTabProps & { showVrm: boolean }) {
    const { t } = useTranslation();
    const renderFpsPreset = renderFps === 30 || renderFps === 60 || renderFps === 0
        ? String(renderFps)
        : "custom";

    const handleRenderFpsPresetChange = (value: string) => {
        if (value === "custom") {
            onRenderFpsChange(renderFps > 0 && renderFps !== 30 && renderFps !== 60 ? renderFps : 45);
            return;
        }

        onRenderFpsChange(Number(value));
    };

    const handleCustomRenderFpsChange = (value: string) => {
        const parsed = Number.parseInt(value, 10);
        onRenderFpsChange(Number.isFinite(parsed) && parsed > 0 ? parsed : 1);
    };

    return (
        <section>
            <div className="model-section-title">
                <h3>{t("settings.model.preview.display")}</h3>
                <span className="model-global"><Globe2 size={13} />{t("settings.model.preview.global")}</span>
            </div>
            {showVrm && vrmQuality && onVrmQualityChange && (
                <div className="model-setting">
                    <span>{t("settings.model.vrm_quality.label")}</span>
                    <div className="model-switcher" role="group" aria-label={t("settings.model.vrm_quality.label")}>
                        {(["eco", "standard", "high"] as const).map(quality => (
                            <button type="button" key={quality} data-vrm-quality-option={quality}
                                title={t(`settings.model.vrm_quality.${quality}_desc`)}
                                aria-pressed={vrmQuality === quality} onClick={() => onVrmQualityChange(quality)}>
                                {t(`settings.model.vrm_quality.${quality}`)}
                            </button>
                        ))}
                    </div>
                    <span className="sr-only" aria-live="polite">{t(`settings.model.vrm_quality.${vrmQuality}_desc`)}</span>
                </div>
            )}
            <div className="model-setting">
                <span>{t("settings.model.render_fps.label")}</span>
                <div className="model-fps">
                    <Select
                        value={renderFpsPreset}
                        onChange={handleRenderFpsPresetChange}
                        options={[
                            { value: "30", label: t("settings.model.render_fps.options.fps_30") },
                            { value: "60", label: t("settings.model.render_fps.options.fps_60") },
                            { value: "0", label: t("settings.model.render_fps.options.unlimited") },
                            { value: "custom", label: t("settings.model.render_fps.options.custom") },
                        ]}
                    />
                    {renderFpsPreset === "custom" && (
                        <input type="number" min={1} step={1} value={renderFps}
                            aria-label={t("settings.model.render_fps.options.custom")}
                            onChange={(e) => handleCustomRenderFpsChange(e.target.value)} />
                    )}
                </div>
            </div>
            <div className="model-setting">
                <div>
                    {t("settings.model.gaze_tracking.label")}
                    <p>{t("settings.model.gaze_tracking.desc")}</p>
                </div>
                <SettingsSwitch onClick={() => onGazeTrackingChange?.(!gazeTracking)}
                    className="model-gaze-toggle" checked={gazeTracking}
                    label={t("settings.model.gaze_tracking.label")} />
            </div>
        </section>
    );
}

function Live2DModelEditor({ isActive, customModelPath, onCustomModelPathChange, onSelectedName }: ModelTabProps & {
    onSelectedName: (name?: string) => void;
}) {
    const { t } = useTranslation();
    const { ask, dialog } = useActionDialog();
    const interactionGestureLabel = (value: string) =>
        t(`settings.model.mapping.gestures.${value === "*" ? "any" : value}`, { defaultValue: value });
    const interactionAreaLabel = (value: string) =>
        t(`settings.model.mapping.areas.${value === "*" ? "any" : value}`, { defaultValue: value });
    const interactionLabel = (key: string) => {
        const { gesture, area } = parseInteractionSemanticKey(key);
        return `${interactionGestureLabel(gesture)} · ${interactionAreaLabel(area)}`;
    };
    const [isImporting, setIsImporting] = useState(false);
    const exportInFlight = useRef(false);
    const [isExporting, setIsExporting] = useState(false);
    const [exportFeedback, setExportFeedback] = useState<
        { name: string; error?: string } | null
    >(null);
    const [models, setModels] = useState<Live2dModelInfo[]>([]);
    const latestModels = useRef(models);
    const renameInFlight = useRef(false);
    useLayoutEffect(() => { latestModels.current = models; }, [models]);
    const [isLoadingModels, setIsLoadingModels] = useState(false);
    const listRevision = useRef(0);
    const selectedPath = useRef(customModelPath);
    useLayoutEffect(() => {
        selectedPath.current = customModelPath;
        return () => { selectedPath.current = null; };
    }, [customModelPath]);
    const [showBuiltin, setShowBuiltin] = useState(
        () => localStorage.getItem("modelTab.showBuiltin") !== "false"
    );
    const [modelProfile, setModelProfile] = useState<Live2dModelProfile | null>(null);
    const [isProfileLoading, setIsProfileLoading] = useState(false);
    const [isProfileSaving, setIsProfileSaving] = useState(false);
    const [profileSaveError, setProfileSaveError] = useState<string | null>(null);
    const [preview, setPreview] = useState<CuePreviewRequest | null>(null);
    const cueEditorRef = useRef<HTMLDivElement>(null);
    const interactionEditorRef = useRef<HTMLDivElement>(null);
    const [cueDraft, setCueDraft] = useState(emptyCueDraft);
    const [excludedPromptCue, setExcludedPromptCue] = useState("");
    const [interactionDraft, setInteractionDraft] = useState(emptyInteractionDraft);
    const effectiveModelPath = distribution.allowCustomLive2d && customModelPath
        ? customModelPath
        : BUILTIN_LIVE2D_MODEL_PATH;
    const profileRevision = useRef(0);

    // Fetch available models on mount
    useEffect(() => {
        if (distribution.allowCustomLive2d) void fetchModels();
    }, []);

    const persistProfile = async (profile: Live2dModelProfile, finishEdit?: () => void) => {
        if (pendingProfileWrites.has(effectiveModelPath)) return;
        const revision = profileRevision.current;
        setProfileSaveError(null);
        setIsProfileSaving(true);
        try {
            const write = saveLive2dModelProfile(profile);
            pendingProfileWrites.set(effectiveModelPath, write);
            const saved = await write;
            if (revision !== profileRevision.current) return;
            setModelProfile(saved);
            finishEdit?.();
        } catch (error) {
            if (revision === profileRevision.current) setProfileSaveError(getKokoroErrorMessage(error));
        } finally {
            pendingProfileWrites.delete(effectiveModelPath);
            if (revision === profileRevision.current) setIsProfileSaving(false);
        }
    };

    // Clear the editor before paint. A path check alone cannot distinguish A → B → A.
    useLayoutEffect(() => {
        const revision = profileRevision.current;
        setModelProfile(null);
        setProfileSaveError(null);
        setIsProfileSaving(false);
        setPreview(null);
        setCueDraft(emptyCueDraft);
        setInteractionDraft(emptyInteractionDraft);
        setExcludedPromptCue("");
        setIsProfileLoading(true);
        const loadProfile = async () => {
            // Reread the committed file even when an earlier write failed.
            const pending = pendingProfileWrites.get(effectiveModelPath);
            if (pending) await pending.catch(() => {});
            if (revision !== profileRevision.current) return;
            const profile = await getLive2dModelProfile(effectiveModelPath);
            if (revision !== profileRevision.current) return;
            const original = profile.semantic_cue_map ?? {};
            const sanitized = sanitizeSemanticCueMap(original);
            const cleaned = { ...profile, semantic_cue_map: sanitized };
            setModelProfile(cleaned);
            if (Object.keys(sanitized).length !== Object.keys(original).length) await persistProfile(cleaned);
        };
        void loadProfile()
            .catch((error) => {
                console.error("Failed to load Live2D profile:", error);
            })
            .finally(() => {
                if (revision === profileRevision.current) setIsProfileLoading(false);
            });
        return () => { profileRevision.current++; };
    }, [effectiveModelPath]);

    const fetchModels = async () => {
        // Imports and edits may start a new scan while a manual refresh is pending.
        const revision = ++listRevision.current;
        setIsLoadingModels(true);
        try {
            const list = await listLive2dModels();
            if (revision === listRevision.current) {
                // The reserved entry is rendered by the built-in row, never
                // as an exportable import. A same-name model retains its ID.
                setModels(list.filter(model => model.path !== BUILTIN_LIVE2D_MODEL_PATH));
            }
        } catch (e) {
            console.error("Failed to list Live2D models:", e);
        } finally {
            if (revision === listRevision.current) setIsLoadingModels(false);
        }
    };

    const handleImportModel = async () => {
        const revision = profileRevision.current;
        setIsImporting(true);
        try {
            const selected = await open({
                multiple: false,
                filters: [
                    { name: 'Live2D Package (zip)', extensions: ['zip'] },
                    { name: 'Live2D Model', extensions: ['model3.json'] },
                ]
            });
            if (!selected || revision !== profileRevision.current) return;
            const importModel = selected.toLowerCase().endsWith(".zip") ? importLive2dZip : importLive2dFolder;
            const modelPath = await importModel(selected);
            // A character or renderer change invalidates the old editor.
            if (revision === profileRevision.current) onCustomModelPathChange(modelPath);
            await fetchModels();
        } catch (error) {
            console.error("Failed to import Live2D model:", error);
        } finally {
            setIsImporting(false);
        }
    };

    const handleDeleteModel = async (modelName: string, modelPath: string) => {
        try {
            await deleteLive2dModel(modelName);
            // If we deleted the currently active model, switch to default
            if (selectedPath.current === modelPath) {
                onCustomModelPathChange(null);
            }
            // Refresh list
            await fetchModels();
        } catch (e) {
            console.error("Failed to delete model:", e);
        }
    };

    const handleRenameModel = async (model: Live2dModelInfo) => {
        if (renameInFlight.current) return;
        renameInFlight.current = true;
        const { name, path } = model;
        try {
            const nextName = await ask({
                title: t("common.actions.rename"),
                text: { label: t("settings.model.rename.prompt"), initialValue: name },
                confirmLabel: t("common.actions.rename"),
                cancelLabel: t("common.actions.cancel"),
            });
            if (!nextName || nextName === name || !latestModels.current.some(item => item.path === path && item.name === name)) return;
            const nextPath = await renameLive2dModel(path, nextName);
            if (selectedPath.current === path) {
                onCustomModelPathChange(nextPath);
            }
            await fetchModels();
        } catch (e) {
            console.error("Failed to rename model:", e);
        } finally {
            renameInFlight.current = false;
        }
    };

    const selectedImportedModel = effectiveModelPath === BUILTIN_LIVE2D_MODEL_PATH
        ? null
        : models.find(model => model.path === effectiveModelPath) ?? null;

    useLayoutEffect(() => {
        onSelectedName(selectedImportedModel?.name);
    }, [onSelectedName, selectedImportedModel?.name]);

    const handleExportModel = async () => {
        if (!selectedImportedModel || exportInFlight.current) return;
        const { path, name } = selectedImportedModel;
        exportInFlight.current = true;
        setIsExporting(true);
        setExportFeedback(null);
        try {
            const filePath = await save({
                defaultPath: `${name}.zip`,
                filters: [{ name: "Live2D Package", extensions: ["zip"] }],
            });
            if (!filePath) return;

            await exportLive2dModel(path, filePath);
            setExportFeedback({ name });
        } catch (error) {
            setExportFeedback({ name, error: getKokoroErrorMessage(error) });
        } finally {
            exportInFlight.current = false;
            setIsExporting(false);
        }
    };

    const isSelected = (path: string | null) => {
        return effectiveModelPath === (path ?? BUILTIN_LIVE2D_MODEL_PATH);
    };

    const handleSaveCue = async () => {
        const cue = cueDraft.name.trim();
        if (!cue || !modelProfile) return;
        if (!cueDraft.expression && !cueDraft.motionGroup) return;

        const nextCueMap = {
            ...modelProfile.cue_map,
            [cue]: {
                expression: cueDraft.expression || null,
                motion_group: cueDraft.motionGroup || null,
                exclude_from_prompt: modelProfile.cue_map[cueDraft.key ?? cue]?.exclude_from_prompt ?? false,
            },
        };

        const renamedCue = cueDraft.key && cueDraft.key !== cue ? cueDraft.key : null;
        const nextProfile = { ...modelProfile, cue_map: nextCueMap };
        if (renamedCue) {
            delete nextCueMap[renamedCue];
            // Model interaction bindings refer to the cue name, not its motion.
            nextProfile.semantic_cue_map = Object.fromEntries(
                Object.entries(modelProfile.semantic_cue_map).map(([key, target]) => [
                    key, key.startsWith("interaction:") && target === renamedCue ? cue : target,
                ]),
            );
        }

        await persistProfile(nextProfile, () => {
            setCueDraft(finishDraft(cueDraft, cue, emptyCueDraft));
            if (renamedCue) {
                setInteractionDraft(current => current.cue === renamedCue ? { ...current, cue } : current);
                setExcludedPromptCue(current => current === renamedCue ? cue : current);
            }
        });
    };

    const handleEditCue = (cue: string, binding: Live2dCueBinding) => {
        setCueDraft({ key: cue, name: cue, expression: binding.expression ?? "", motionGroup: binding.motion_group ?? "" });
    };

    const handleDeleteCue = async (cue: string) => {
        if (!modelProfile) return;
        const nextCueMap = { ...modelProfile.cue_map };
        delete nextCueMap[cue];
        await persistProfile({ ...modelProfile, cue_map: nextCueMap }, () => {
            setCueDraft(current => (current.key === cue || (current === cueDraft && current.name.trim() === cue)) ? emptyCueDraft : current);
        });
    };

    const handleToggleCuePrompt = async (cue: string, excluded: boolean) => {
        if (!modelProfile) return;
        const binding = modelProfile.cue_map[cue];
        if (!binding) return;
        const cueMap = {
            ...modelProfile.cue_map,
            [cue]: { ...binding, exclude_from_prompt: excluded },
        };
        await persistProfile({ ...modelProfile, cue_map: cueMap }, () => {
            if (excluded) setExcludedPromptCue(current => current === cue ? "" : current);
        });
    };

    const handlePreviewCue = (name: string) => {
        const binding = modelProfile?.cue_map[name];
        if (binding) setPreview({ name, expression: binding.expression, motion: binding.motion_group });
    };

    useLayoutEffect(() => {
        if (cueDraft.key === null || !isActive) return;
        cueEditorRef.current?.querySelector("input")?.focus({ preventScroll: true });
        cueEditorRef.current?.scrollIntoView?.({ block: "nearest" });
    }, [cueDraft.key, isActive]);

    useLayoutEffect(() => {
        if (interactionDraft.key === null || !isActive) return;
        interactionEditorRef.current?.querySelector("button")?.focus({ preventScroll: true });
        interactionEditorRef.current?.scrollIntoView?.({ block: "nearest" });
    }, [interactionDraft.key, isActive]);

    const handleSaveInteractionMapping = async () => {
        if (!modelProfile) return;
        const cue = interactionDraft.cue.trim();
        if (!cue) return;

        const key = buildInteractionSemanticKey(interactionDraft.gesture, interactionDraft.area);
        const nextMap = { ...modelProfile.semantic_cue_map, [key]: cue };
        if (interactionDraft.key && interactionDraft.key !== key) {
            delete nextMap[interactionDraft.key];
        }
        await persistProfile({ ...modelProfile, semantic_cue_map: nextMap }, () => {
            setInteractionDraft(finishDraft(interactionDraft, key, emptyInteractionDraft));
        });
    };

    const handleEditInteractionMapping = (key: string, cue: string) => {
        const { gesture, area } = parseInteractionSemanticKey(key);
        setInteractionDraft({
            key, area, cue,
            gesture: INTERACTION_GESTURES.some(item => item.value === gesture) ? gesture : "tap",
        });
    };

    const handleDeleteInteractionMapping = async (key: string) => {
        if (!modelProfile) return;
        const nextMap = { ...modelProfile.semantic_cue_map };
        delete nextMap[key];
        await persistProfile({ ...modelProfile, semantic_cue_map: nextMap }, () => {
            setInteractionDraft(current => current.key === key ? emptyInteractionDraft : current);
        });
    };

    const interactionEntries = modelProfile
        ? Object.entries(modelProfile.semantic_cue_map).filter(([key]) => key.startsWith("interaction:"))
        : [];
    const availableCueNames = modelProfile
        ? Object.keys(modelProfile.cue_map).sort((a, b) => a.localeCompare(b))
        : [];
    const interactionAreaOptions = Array.from(new Set([
        ...PRESET_INTERACTION_AREA_VALUES,
        ...(modelProfile?.available_hit_areas ?? []).map((area) => area.toLowerCase()),
        interactionDraft.area,
        ...interactionEntries.map(([key]) => parseInteractionSemanticKey(key).area.toLowerCase()),
    ]));
    const excludedPromptCueNames = modelProfile
        ? Object.entries(modelProfile.cue_map)
            .filter(([, binding]) => binding.exclude_from_prompt)
            .map(([cue]) => cue)
            .sort((a, b) => a.localeCompare(b))
        : [];
    const includablePromptCueNames = modelProfile
        ? availableCueNames.filter((cue) => !modelProfile.cue_map[cue]?.exclude_from_prompt)
        : [];

    const cueEditor = modelProfile && (
        <div className="cue-editor" ref={cueEditorRef}>
            <div className="cue-fields">
                <input
                    aria-label={t("settings.model.mapping.placeholders.cue_name")}
                    value={cueDraft.name}
                    onChange={(e) => setCueDraft({ ...cueDraft, name: e.target.value })}
                    placeholder={t("settings.model.mapping.placeholders.cue_name")}
                    className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-surface-soft)] px-3 py-2 text-sm text-[var(--color-text-primary)] outline-none"
                />
                <Select
                    ariaLabel={t("settings.model.mapping.expressionLabel")}
                    value={cueDraft.expression}
                    onChange={expression => setCueDraft({ ...cueDraft, expression })}
                    options={[
                        { value: "", label: t("settings.model.mapping.options.no_expression") },
                        ...modelProfile.available_expressions.map((expression) => ({ value: expression, label: expression })),
                    ]}
                />
                <Select
                    ariaLabel={t("settings.model.mapping.motionLabel")}
                    value={cueDraft.motionGroup}
                    onChange={motionGroup => setCueDraft({ ...cueDraft, motionGroup })}
                    options={[
                        { value: "", label: t("settings.model.mapping.options.no_motion_group") },
                        ...Object.entries(modelProfile.available_motion_groups).map(([group, count]) => ({ value: group, label: `${group} (${count})` })),
                    ]}
                />
            </div>

            <div className="flex flex-wrap items-center gap-2">
                <button type="button" className="cue-try" disabled={!cueDraft.expression && !cueDraft.motionGroup}
                    onClick={() => setPreview({ name: [cueDraft.name.trim(), cueDraft.expression, cueDraft.motionGroup].filter(Boolean).join(" · "),
                        motion: cueDraft.motionGroup, expression: cueDraft.expression })}>
                    {t("settings.model.mapping.tryDraft")}
                </button>
                <button
                    onClick={handleSaveCue}
                    disabled={isProfileSaving || !cueDraft.name.trim() || (!cueDraft.expression && !cueDraft.motionGroup)}
                    className="rounded-lg bg-[var(--color-accent)] px-3 py-2 text-sm font-medium text-black disabled:cursor-not-allowed disabled:opacity-50"
                >
                    {t("settings.model.mapping.actions.save_cue")}
                </button>
                <button
                    onClick={() => setCueDraft(emptyCueDraft)}
                    className="rounded-lg border border-[var(--color-border)] px-3 py-2 text-sm text-[var(--color-text-secondary)]"
                >
                    {t(cueDraft.key ? "common.actions.cancel" : "settings.model.mapping.actions.clear")}
                </button>
            </div>
        </div>
    );

    const interactionEditor = modelProfile && (
        <div className="cue-editor" ref={interactionEditorRef}>
            <div className="cue-fields">
                <Select
                    value={interactionDraft.gesture}
                    onChange={gesture => setInteractionDraft({ ...interactionDraft, gesture })}
                    options={INTERACTION_GESTURES.map((gesture) => ({ value: gesture.value, label: interactionGestureLabel(gesture.value) }))}
                />
                <Select
                    value={interactionDraft.area}
                    onChange={area => setInteractionDraft({ ...interactionDraft, area })}
                    options={interactionAreaOptions.map((area) => ({ value: area, label: interactionAreaLabel(area) }))}
                />
                <Select
                    value={interactionDraft.cue}
                    onChange={cue => setInteractionDraft({ ...interactionDraft, cue })}
                    options={[
                        { value: "", label: t("settings.model.mapping.options.select_cue") },
                        ...availableCueNames.map((cue) => ({ value: cue, label: cue })),
                    ]}
                />
            </div>

            <div className="flex flex-wrap items-center gap-2">
                <button type="button" className="cue-try" disabled={!modelProfile.cue_map[interactionDraft.cue]}
                    onClick={() => handlePreviewCue(interactionDraft.cue)}>{t("settings.model.mapping.tryDraft")}</button>
                <button
                    onClick={handleSaveInteractionMapping}
                    disabled={isProfileSaving || !interactionDraft.cue.trim()}
                    className="rounded-lg bg-[var(--color-accent)] px-3 py-2 text-sm font-medium text-black disabled:cursor-not-allowed disabled:opacity-50"
                >
                    {t("settings.model.mapping.actions.save_interaction")}
                </button>
                <button
                    onClick={() => setInteractionDraft(emptyInteractionDraft)}
                    className="rounded-lg border border-[var(--color-border)] px-3 py-2 text-sm text-[var(--color-text-secondary)]"
                >
                    {t(interactionDraft.key ? "common.actions.cancel" : "settings.model.mapping.actions.clear")}
                </button>
            </div>
        </div>
    );

    return (
        <div className="space-y-5">
            {dialog}
            {/* Model List Section */}
            {distribution.allowCustomLive2d && <div>
                <div className="flex items-center justify-between mb-2">
                    <label className={labelClasses}>{t("settings.model.list.label")}</label>
                    {!showBuiltin && import.meta.env.KOKORO_HAS_HIYORI && (
                        <button type="button" className="ml-auto mr-2 inline-flex items-center gap-1.5 text-xs text-[var(--color-accent)]"
                            onClick={() => {
                                localStorage.removeItem("modelTab.showBuiltin");
                                setShowBuiltin(true);
                            }}>
                            <Eye size={14} />{t("settings.model.list.show_builtin")}
                        </button>
                    )}
                    <motion.button
                        whileHover={{ scale: 1.1 }}
                        whileTap={{ scale: 0.9 }}
                        onClick={fetchModels}
                        disabled={isLoadingModels}
                        className="p-1.5 rounded-md text-[var(--color-text-muted)] hover:text-[var(--color-accent)] hover:bg-[var(--color-accent-subtle)] transition-colors"
                        title={t("common.actions.refresh")}
                    >
                        <RefreshCw size={14} strokeWidth={1.5} className={isLoadingModels ? "animate-spin" : ""} />
                    </motion.button>
                </div>
                <div className="space-y-2 max-h-[220px] overflow-y-auto scrollable pr-1">
                    {/* Default Model (hideable) */}
                    {showBuiltin && <div
                        className={clsx(
                            "flex items-center gap-3 px-3 py-2.5 rounded-lg border transition-all",
                            isSelected(null)
                                ? "bg-[var(--color-accent-subtle)] border-[var(--color-accent)]/40"
                                : "bg-black/20 border-[var(--color-border)] hover:border-[var(--color-text-muted)]"
                        )}
                    >
                        <motion.button
                            whileHover={{ scale: 1.01 }}
                            whileTap={{ scale: 0.99 }}
                            aria-pressed={isSelected(null)}
                            onClick={() => onCustomModelPathChange(BUILTIN_LIVE2D_MODEL_PATH)}
                            className="flex items-center gap-3 flex-1 min-w-0 text-left"
                        >
                            {/* Selection indicator */}
                            <div className={clsx(
                                "w-5 h-5 rounded-full border-2 flex items-center justify-center flex-shrink-0 transition-colors",
                                isSelected(null)
                                    ? "border-[var(--color-accent)] bg-[var(--color-accent)]"
                                    : "border-[var(--color-border)]"
                            )}>
                                {isSelected(null) && <Check size={12} strokeWidth={3} className="text-black" />}
                            </div>
                            <div className="flex-1 min-w-0">
                                <span className={clsx(
                                    "text-sm font-medium truncate block",
                                    isSelected(null) ? "text-[var(--color-accent)]" : "text-[var(--color-text-primary)]"
                                )}>
                                    {t("settings.model.list.default")}
                                </span>
                                <span className="text-[10px] text-[var(--color-text-muted)]">{t("settings.model.list.builtin")}</span>
                            </div>
                        </motion.button>
                        <motion.button
                            whileHover={{ scale: 1.1 }}
                            whileTap={{ scale: 0.9 }}
                            onClick={() => {
                                localStorage.setItem("modelTab.showBuiltin", "false");
                                setShowBuiltin(false);
                                if (isSelected(null)) onCustomModelPathChange(models[0]?.path ?? null);
                            }}
                            className="p-1.5 rounded-md text-[var(--color-text-muted)] hover:text-[var(--color-error)] hover:bg-[var(--color-error)]/10 transition-colors flex-shrink-0"
                            title={t("settings.model.list.hide_builtin")}
                        >
                            <EyeOff size={14} strokeWidth={1.5} />
                        </motion.button>
                    </div>}

                    {/* Imported Models */}
                    <AnimatePresence>
                        {models.map((model) => (
                            <motion.div
                                key={model.path}
                                initial={{ opacity: 0, y: -10 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={{ opacity: 0, x: -20 }}
                                className={clsx(
                                    "flex items-center gap-3 px-3 py-2.5 rounded-lg border transition-all",
                                    isSelected(model.path)
                                        ? "bg-[var(--color-accent-subtle)] border-[var(--color-accent)]/40"
                                        : "bg-black/20 border-[var(--color-border)] hover:border-[var(--color-text-muted)]"
                                )}
                            >
                                <motion.button
                                    whileHover={{ scale: 1.01 }}
                                    whileTap={{ scale: 0.99 }}
                                    aria-pressed={isSelected(model.path)}
                                    onClick={() => onCustomModelPathChange(model.path)}
                                    className="flex items-center gap-3 flex-1 min-w-0 text-left"
                                >
                                    {/* Selection indicator */}
                                    <div className={clsx(
                                        "w-5 h-5 rounded-full border-2 flex items-center justify-center flex-shrink-0 transition-colors",
                                        isSelected(model.path)
                                            ? "border-[var(--color-accent)] bg-[var(--color-accent)]"
                                            : "border-[var(--color-border)]"
                                    )}>
                                        {isSelected(model.path) && <Check size={12} strokeWidth={3} className="text-black" />}
                                    </div>
                                    <div className="flex-1 min-w-0">
                                        <span className={clsx(
                                            "text-sm font-medium truncate block",
                                            isSelected(model.path) ? "text-[var(--color-accent)]" : "text-[var(--color-text-primary)]"
                                        )}>
                                            {model.name}
                                        </span>
                                        <span className="text-[10px] text-[var(--color-text-muted)] truncate block">{model.path}</span>
                                    </div>
                                </motion.button>
                                {/* Delete button */}
                                <motion.button
                                    whileHover={{ scale: 1.1 }}
                                    whileTap={{ scale: 0.9 }}
                                    onClick={() => handleRenameModel(model)}
                                    className="p-1.5 rounded-md text-[var(--color-text-muted)] hover:text-[var(--color-accent)] hover:bg-[var(--color-accent)]/10 transition-colors flex-shrink-0"
                                    title={t("common.actions.rename")}
                                >
                                    <Pencil size={14} strokeWidth={1.5} />
                                </motion.button>
                                <motion.button
                                    whileHover={{ scale: 1.1 }}
                                    whileTap={{ scale: 0.9 }}
                                    onClick={() => handleDeleteModel(model.name, model.path)}
                                    className="p-1.5 rounded-md text-[var(--color-text-muted)] hover:text-[var(--color-error)] hover:bg-[var(--color-error)]/10 transition-colors flex-shrink-0"
                                    title={`Delete ${model.name}`}
                                >
                                    <Trash2 size={14} strokeWidth={1.5} />
                                </motion.button>
                            </motion.div>
                        ))}
                    </AnimatePresence>

                    {models.length === 0 && !isLoadingModels && (
                        <p className="text-xs text-[var(--color-text-muted)] text-center py-2 italic">
                            {t("settings.model.list.empty")}
                        </p>
                    )}
                </div>

                {/* Import button */}
                <motion.button
                    whileHover={{ scale: 1.02 }}
                    whileTap={{ scale: 0.98 }}
                    onClick={handleImportModel}
                    disabled={isImporting}
                    className={clsx(
                        "w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg text-sm font-heading font-semibold tracking-wider uppercase mt-3",
                        "bg-[var(--color-bg-elevated)] border border-[var(--color-border)] text-[var(--color-text-secondary)]",
                        "hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] transition-colors",
                        isImporting && "opacity-60 cursor-not-allowed"
                    )}
                >
                    {isImporting ? (
                        <RefreshCw size={16} strokeWidth={1.5} className="animate-spin" />
                    ) : (
                        <FolderOpen size={16} strokeWidth={1.5} />
                    )}
                    <span className="relative top-[2px]">
                        {isImporting ? t("settings.model.import.loading") : t("settings.model.import.button")}
                    </span>
                </motion.button>

                <motion.button
                    whileHover={{ scale: 1.02 }}
                    whileTap={{ scale: 0.98 }}
                    onClick={handleExportModel}
                    disabled={!selectedImportedModel || isExporting}
                    className={clsx(
                        "w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg text-sm font-heading font-semibold tracking-wider uppercase mt-2",
                        "bg-[var(--color-bg-elevated)] border border-[var(--color-border)] text-[var(--color-text-secondary)]",
                        "hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] transition-colors",
                        (!selectedImportedModel || isExporting) && "opacity-60 cursor-not-allowed"
                    )}
                >
                    {isExporting ? (
                        <RefreshCw size={16} strokeWidth={1.5} className="animate-spin" />
                    ) : (
                        <Download size={16} strokeWidth={1.5} />
                    )}
                    <span className="relative top-[2px]">
                        {isExporting ? t("settings.model.export.loading") : t("settings.model.export.button")}
                    </span>
                </motion.button>
                {exportFeedback && (
                    <p role={exportFeedback.error === undefined ? "status" : "alert"}
                        className={clsx("mt-2 break-words text-xs", exportFeedback.error === undefined
                            ? "text-[var(--color-accent)]" : "text-red-400")}>
                        {exportFeedback.error === undefined
                            ? t("settings.model.export.success", { name: exportFeedback.name })
                            : t("settings.model.export.error", { name: exportFeedback.name, error: exportFeedback.error })}
                    </p>
                )}
            </div>}

            <div className="cue-workspace">
                {isActive && modelProfile && <Live2dCuePreview key={effectiveModelPath} path={effectiveModelPath} request={preview} />}
                <div className="cue-mappings space-y-3 min-w-0">
                <div>
                    <h3 className={labelClasses}>{t("settings.model.mapping.cues.title")}</h3>
                </div>

                {isProfileLoading && (
                    <p className="text-sm text-[var(--color-text-muted)]">{t("settings.model.mapping.loading_profile")}</p>
                )}

                {profileSaveError !== null && (
                    <p role="alert" className="sticky bottom-0 z-10 rounded-lg bg-[var(--color-bg-primary)] p-2 break-words text-sm text-red-400">
                        {t("settings.model.mapping.save_error", { error: profileSaveError })}
                    </p>
                )}

                {!isProfileLoading && !modelProfile && (
                    <p className="text-sm text-[var(--color-text-muted)]">
                        {t("settings.model.mapping.select_model")}
                    </p>
                )}

                {modelProfile && (
                    <>
                        <Live2dCueSuggestions
                            key={effectiveModelPath}
                            profile={modelProfile}
                            draftName={cueDraft.name}
                            saving={isProfileSaving}
                            onApply={(additions, onSaved) => persistProfile({
                                ...modelProfile,
                                cue_map: { ...additions, ...modelProfile.cue_map },
                            }, onSaved)}
                        />
                        {cueDraft.key === null && cueEditor}
                        <details className="settings-fold">
                            <summary>{t("settings.model.mapping.resources")}</summary>
                        <div className="grid grid-cols-1 gap-3 ">
                            <div hidden={!modelProfile.available_expressions.length}>
                                <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
                                    {t("settings.model.mapping.available_expressions", { count: modelProfile.available_expressions.length })}
                                </p>
                                <div className="mt-2 flex flex-wrap gap-2">
                                    {modelProfile.available_expressions.map((expression) => (
                                        <div key={expression} className="flex items-center gap-2 rounded-full bg-white/5 px-2 py-1 text-xs text-[var(--color-text-secondary)]">
                                            <span>{expression}</span>
                                            <button
                                                onClick={() => setPreview({ name: expression, expression })}
                                                className="rounded border border-[var(--color-border)] px-1.5 py-0.5 text-[10px] text-[var(--color-text-secondary)]"
                                            >
                                                {t("common.actions.preview")}
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            </div>
                            <div className="rounded-lg border border-[var(--color-border)] p-3">
                                <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
                                    {t("settings.model.mapping.available_motion_groups", { count: Object.keys(modelProfile.available_motion_groups).length })}
                                </p>
                                <div className="mt-2 flex flex-wrap gap-2">
                                    {Object.entries(modelProfile.available_motion_groups).map(([group, count]) => (
                                        <div key={group} className="flex items-center gap-2 rounded-full bg-white/5 px-2 py-1 text-xs text-[var(--color-text-secondary)]">
                                            <span>{group} ({count})</span>
                                            <button
                                                onClick={() => setPreview({ name: group, motion: group })}
                                                className="rounded border border-[var(--color-border)] px-1.5 py-0.5 text-[10px] text-[var(--color-text-secondary)]"
                                            >
                                                {t("common.actions.preview")}
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        </div>

                        </details>
                        <div className="space-y-2">
                            <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
                                {t("settings.model.mapping.configured_cues", { count: Object.keys(modelProfile.cue_map).length })}
                            </p>
                            {Object.entries(modelProfile.cue_map).length === 0 && (
                                <p className="text-sm text-[var(--color-text-muted)]">{t("settings.model.mapping.empty_cues")}</p>
                            )}
                            {Object.entries(modelProfile.cue_map).map(([cue, binding]) => (
                                <div
                                    key={cue}
                                    data-editing={cueDraft.key === cue}
                                    className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--color-border)] bg-black/10 px-3 py-2"
                                >
                                    <div className="min-w-0">
                                        <p className="text-sm font-semibold text-[var(--color-text-primary)]">{cue}</p>
                                        <p className="text-xs text-[var(--color-text-muted)]">
                                            {[
                                                binding.expression && t("settings.model.mapping.summary.expression", { value: binding.expression }),
                                                binding.motion_group && t("settings.model.mapping.summary.motion", { value: binding.motion_group }),
                                            ].filter(Boolean).join(" · ") || t("settings.model.mapping.summary.motion_none")}
                                            {binding.exclude_from_prompt ? ` · ${t("settings.model.mapping.summary.prompt_hidden")}` : ""}
                                        </p>
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <button
                                            onClick={() => handlePreviewCue(cue)}
                                            className="rounded-md border border-[var(--color-border)] px-2 py-1 text-xs text-[var(--color-text-secondary)]"
                                        >
                                            {t("common.actions.preview")}
                                        </button>
                                        <button
                                            onClick={() => handleEditCue(cue, binding)}
                                            className="rounded-md border border-[var(--color-border)] px-2 py-1 text-xs text-[var(--color-text-secondary)]"
                                        >
                                            {t("common.actions.edit")}
                                        </button>
                                        <button
                                            onClick={() => handleDeleteCue(cue)}
                                            disabled={isProfileSaving}
                                            className="rounded-md border border-red-500/40 px-2 py-1 text-xs text-red-300 disabled:opacity-50"
                                        >
                                            {t("common.actions.delete")}
                                        </button>
                                    </div>
                                    {cueDraft.key === cue && cueEditor}
                                </div>
                            ))}
                        </div>

                        <div className="space-y-3 rounded-lg border border-[var(--color-border)] p-3">
                            <div>
                                <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
                                    {t("settings.model.mapping.prompt_exclusions.title")}
                                </p>
                                <p className="mt-1 text-xs text-[var(--color-text-muted)]">
                                    {t("settings.model.mapping.prompt_exclusions.desc")}
                                </p>
                            </div>

                            <div className="flex flex-col gap-3 md:flex-row">
                                <Select
                                    value={excludedPromptCue}
                                    onChange={setExcludedPromptCue}
                                    className="flex-1"
                                    placeholder={t("settings.model.mapping.prompt_exclusions.select_cue")}
                                    options={[
                                        { value: "", label: t("settings.model.mapping.prompt_exclusions.select_cue") },
                                        ...includablePromptCueNames.map((cue) => ({ value: cue, label: cue })),
                                    ]}
                                />
                                <button
                                    onClick={async () => {
                                        const cue = excludedPromptCue.trim();
                                        if (!cue) return;
                                        await handleToggleCuePrompt(cue, true);
                                    }}
                                    disabled={isProfileSaving || !excludedPromptCue.trim()}
                                    className="rounded-lg border border-[var(--color-border)] px-3 py-2 text-sm text-[var(--color-text-secondary)] disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                    {t("settings.model.mapping.actions.exclude_from_prompt")}
                                </button>
                            </div>

                            <div className="space-y-2">
                                {excludedPromptCueNames.length === 0 && (
                                    <p className="text-sm text-[var(--color-text-muted)]">
                                        {t("settings.model.mapping.prompt_exclusions.empty")}
                                    </p>
                                )}
                                {excludedPromptCueNames.map((cue) => (
                                    <div
                                        key={cue}
                                        className="flex items-center justify-between gap-3 rounded-lg border border-[var(--color-border)] bg-black/10 px-3 py-2"
                                    >
                                        <span className="font-mono text-sm text-[var(--color-text-primary)]">{cue}</span>
                                        <button
                                            onClick={() => handleToggleCuePrompt(cue, false)}
                                            disabled={isProfileSaving}
                                            className="rounded-md border border-[var(--color-border)] px-2 py-1 text-xs text-[var(--color-text-secondary)] disabled:opacity-50"
                                        >
                                            {t("settings.model.mapping.actions.include_in_prompt")}
                                        </button>
                                    </div>
                                ))}
                            </div>
                        </div>

                        <div className="space-y-3 rounded-lg border border-[var(--color-border)] p-3">
                            <div>
                                <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
                                    {t("settings.model.mapping.interactions.title")}
                                </p>
                                <p className="mt-1 text-xs text-[var(--color-text-muted)]">
                                    {t("settings.model.mapping.interactions.desc")}
                                </p>
                            </div>

                            {interactionDraft.key === null && interactionEditor}
                            <div className="space-y-2">
                                <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
                                    {t("settings.model.mapping.interactions.configured", { count: interactionEntries.length })}
                                </p>
                                {interactionEntries.length === 0 && (
                                    <p className="text-sm text-[var(--color-text-muted)]">{t("settings.model.mapping.interactions.empty")}</p>
                                )}
                                {interactionEntries.map(([key, cue]) => (
                                    <div
                                        key={key}
                                        data-editing={interactionDraft.key === key}
                                    className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--color-border)] bg-black/10 px-3 py-2"
                                    >
                                        <div className="min-w-0">
                                            <p className="break-words text-sm text-[var(--color-text-primary)]">{interactionLabel(key)}</p>
                                            <p className="text-xs text-[var(--color-text-muted)]">{t("settings.model.mapping.summary.cue", { value: cue })}</p>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <button type="button" className="cue-try" onClick={() => handlePreviewCue(cue)}>{t("common.actions.preview")}</button>
                                            <button
                                                onClick={() => handleEditInteractionMapping(key, cue)}
                                                className="rounded-md border border-[var(--color-border)] px-2 py-1 text-xs text-[var(--color-text-secondary)]"
                                            >
                                                {t("common.actions.edit")}
                                            </button>
                                            <button
                                                onClick={() => handleDeleteInteractionMapping(key)}
                                                disabled={isProfileSaving}
                                                className="rounded-md border border-red-500/40 px-2 py-1 text-xs text-red-300 disabled:opacity-50"
                                            >
                                                {t("common.actions.delete")}
                                            </button>
                                        </div>
                                    {interactionDraft.key === key && interactionEditor}
                                    </div>
                                ))}
                            </div>
                        </div>

                    </>
                )}
                </div>
            </div>
        </div>
    );
}
