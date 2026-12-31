import { characterAvatarPath } from "./character-avatar-url";
import { SettingsSwitchRow } from "@/ui/widgets/settings/SettingsSwitch";
// pattern: Imperative Shell
/**
 * CharacterManager — Persona tab replacement
 *
 * Full character management UI: list, create, edit, delete,
 * and import SillyTavern character cards (JSON / PNG).
 */
import { useState, useEffect, useLayoutEffect, useRef, forwardRef, useImperativeHandle, type ChangeEvent } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { clsx } from "clsx";
import { Plus, Upload, Trash2, UserCircle, Check, X, User } from "lucide-react";
import { parseCharacterCard } from "../../lib/character-card-parser";
import { deleteCharacterWithLegacySource, migrateLegacyCharactersToSqlite } from "../../lib/legacy-character-migration";
import { getKokoroErrorMessage, setUserName, setUserPersona, getProactiveEnabled, listCharacters, createCharacter, createCharacterWithAvatar, updateCharacter, updateCharacterWithAvatar } from "../../lib/kokoro-bridge";
import type { CharacterRecord } from "../../lib/kokoro-bridge";
import { emptyCharacterDetails } from "@/features/characters/character-record";
import { isCharacterEditDirty, isUserProfileDirty } from "./settings-dirty-check";
export { isCharacterEditDirty, isUserProfileDirty };
import {
    readCharacterRuntimeProfile,
    type CharacterRuntimeOverrides,
} from "../../features/characters/character-runtime-overrides";
import { normalizeCharacterPersona } from "./character-persona";
import { Languages, MessageCircle } from "lucide-react";
import { inputClasses, labelClasses } from "../styles/settings-primitives";
import { Select } from "@/components/ui/select";
import { useTranslation, Trans } from "react-i18next";

export const RESPONSE_LANGUAGE_PRESETS = ["日本語", "English", "中文", "繁體中文", "한국어", "Русский"] as const;
export const USER_LANGUAGE_PRESETS = ["中文", "繁體中文", "English", "日本語", "한국어", "Русский"] as const;

const LANGUAGE_CODE_TO_DISPLAY: Readonly<Record<string, string>> = {
    en: "English",
    "en-us": "English",
    ja: "日本語",
    "ja-jp": "日本語",
    zh: "中文",
    "zh-cn": "中文",
    "zh-tw": "繁體中文",
    "zh-hant": "繁體中文",
    ko: "한국어",
    "ko-kr": "한국어",
    ru: "Русский",
    "ru-ru": "Русский",
};

function normalizeLanguageValue(value?: string | null): string {
    if (!value) return "";
    return LANGUAGE_CODE_TO_DISPLAY[value.trim().toLowerCase()] ?? value;
}

export function getLanguageSelectValue(value?: string | null, presets: readonly string[] = []) {
    const normalizedValue = normalizeLanguageValue(value);
    if (normalizedValue === "" || normalizedValue === "auto") {
        return "auto";
    }

    return normalizedValue === "__custom__" || presets.includes(normalizedValue) ? normalizedValue : "__custom__";
}

export function shouldShowCustomLanguageInput(value?: string | null, presets: readonly string[] = []) {
    const normalizedValue = normalizeLanguageValue(value);
    return normalizedValue === "__custom__" || (normalizedValue !== "" && normalizedValue !== "auto" && !presets.includes(normalizedValue));
}

const languageLabels = {
    "日本語": "日本語 (Japanese)",
    "English": "English",
    "中文": "中文 (Simplified Chinese)",
    "繁體中文": "繁體中文 (Traditional Chinese)",
    "한국어": "한국어 (Korean)",
    "Русский": "Русский (Russian)",
};

function LanguageField({ kind, value, onChange }: {
    kind: "response_lang" | "user_lang";
    value: string;
    onChange: (language: string) => void;
}) {
    const { t } = useTranslation();
    const presets = kind === "response_lang" ? RESPONSE_LANGUAGE_PRESETS : USER_LANGUAGE_PRESETS;
    const selected = getLanguageSelectValue(value, presets);
    return (
        <div>
            <label className={labelClasses}>
                <Languages size={12} strokeWidth={2} className="inline-block mr-1.5 -mt-0.5" />
                {t(`settings.persona.${kind}.label`)}
            </label>
            <p className="text-[10px] text-[var(--color-text-muted)] mb-3 -mt-1">
                {t(`settings.persona.${kind}.desc`)}
            </p>
            <Select
                value={selected}
                onChange={v => onChange(v === "auto" ? "" : v)}
                options={[
                    { value: "auto", label: t(`settings.persona.${kind}.auto`) },
                    ...presets.map(language => ({ value: language, label: languageLabels[language] })),
                    { value: "__custom__", label: t("settings.persona.user_lang.custom") },
                ]}
            />
            {selected === "__custom__" && (
                <input
                    type="text"
                    value={value === "__custom__" ? "" : value}
                    onChange={e => onChange(e.target.value === "__custom__" ? "" : e.target.value)}
                    placeholder={t("settings.persona.response_lang.placeholder")}
                    className={clsx(inputClasses, "mt-2")}
                />
            )}
        </div>
    );
}

// ── Default character (always present, cannot be deleted) ─

const DEFAULT_PERSONA = "You are a friendly, warm companion character. Respond with personality and emotion.";

function makeDefaultCharacter(): CharacterRecord {
    return {
        ...emptyCharacterDetails,
        id: crypto.randomUUID(),
        name: "Kokoro",
        persona: DEFAULT_PERSONA,
        user_nickname: "User",
        source_format: "manual",
        created_at: 0,
        updated_at: 0,
    };
}

// ── User profile storage ───────────────────────────

const USER_NAME_KEY = "kokoro_user_name";
const USER_PERSONA_KEY = "kokoro_user_persona";

export interface UserProfile {
    name: string;
    persona: string;
}

function loadUserProfile(): UserProfile {
    return {
        name: localStorage.getItem(USER_NAME_KEY) || "User",
        persona: localStorage.getItem(USER_PERSONA_KEY) || "",
    };
}

function normalizeCharacterRecord(character: CharacterRecord, userProfile: UserProfile): CharacterRecord {
    const persona = normalizeCharacterPersona(
        character.persona,
        { name: character.name, userNickname: character.user_nickname },
        userProfile.name,
        userProfile.persona,
    );
    return persona === character.persona ? character : { ...character, persona };
}

function saveUserProfile(profile: UserProfile) {
    localStorage.setItem(USER_NAME_KEY, profile.name);
    localStorage.setItem(USER_PERSONA_KEY, profile.persona);
}

const editableFields = ["name", "user_nickname", "persona"] as const;
type CharacterDraft = Partial<Pick<CharacterRecord, typeof editableFields[number]>>;

// The backend keeps optional fields on omission. In particular, sending a stale
// avatar_path (including null) would replace or delete the current avatar.
function characterTextUpdate({ id, name, persona, user_nickname, source_format, updated_at }: CharacterRecord) {
    return { id, name, persona, user_nickname, source_format, updated_at };
}

type ImportFeedback = {
    readonly kind: "success" | "error" | "activation_error";
    readonly message: string;
    readonly dismissAfterMs?: number;
};

// ── Storage key for active character ───────────────

const ACTIVE_CHAR_KEY = "kokoro_active_character_id";

// ── Props & Ref ────────────────────────────────────

export interface CharacterSaveResult {
    hasChanges: boolean;
    characterDirty?: boolean;
    userProfileDirty?: boolean;
    changedCharacter?: CharacterRecord;
    userProfile?: UserProfile;
    failedDraftIds?: string[];
    errors?: string[];
}

export interface CharacterManagerRef {
    saveDraft: () => Promise<CharacterSaveResult>;
    resetDraft: () => void;
}

interface CharacterManagerProps {
    /** Routes every user-initiated selection through the activation transaction owner. */
    onActivateCharacter: (characterId: string) => Promise<void>;
    onCharacterRuntimeChange: (overrides: Readonly<CharacterRuntimeOverrides>) => Promise<void>;
    onCharactersChanged?: (characters: ReadonlyArray<CharacterRecord>) => void;
    characters?: ReadonlyArray<CharacterRecord>;
    resolveAvatarUrl?: (path: string) => string;
    characterToEditId?: string | null;
    activeCharacterId?: string;
    /** Current response language setting */
    responseLanguage: string;
    /** Called when the response language dropdown changes */
    onResponseLanguageChange: (lang: string) => void;
    /** Current user language setting (for inline translation) */
    userLanguage: string;
    /** Called when the user language dropdown changes */
    onUserLanguageChange: (lang: string) => void;
}

// ── Component ──────────────────────────────────────

const CharacterManager = forwardRef<CharacterManagerRef, CharacterManagerProps>(
    function CharacterManager(
        {
            onActivateCharacter,
            onCharacterRuntimeChange,
            onCharactersChanged,
            characters: charactersProp,
            resolveAvatarUrl,
            characterToEditId,
            activeCharacterId: activeCharacterIdProp,
            responseLanguage,
            onResponseLanguageChange,
            userLanguage,
            onUserLanguageChange,
        }: CharacterManagerProps,
        ref,
    ) {
        const { t } = useTranslation();
        const [characters, setCharacters] = useState<CharacterRecord[]>([]);
        const [activeId, setActiveId] = useState<string | null>(null);
        // Only committed records belong in the catalog shared with the runtime.
        const [editId, setEditId] = useState<string | null>(null);
        // A catalog Edit request stays in effect until a local selection succeeds.
        const catalogEditRequest = useRef({ id: characterToEditId, dismissed: false });
        useLayoutEffect(() => {
            if (catalogEditRequest.current.id !== characterToEditId) {
                catalogEditRequest.current = { id: characterToEditId, dismissed: false };
            }
        }, [characterToEditId]);
        const [drafts, setDrafts] = useState(new Map<string, CharacterDraft>());
        const [savingIds, setSavingIds] = useState(new Set<string>());
        const editingRecord = characters.find(c => c.id === editId);
        const editChar = editingRecord && { ...editingRecord, ...drafts.get(editingRecord.id) };
        const [isLoading, setIsLoading] = useState(true);
        const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
        const armedDelete = useRef<string | null>(null);
        const pendingDelete = useRef<string | null>(null);
        const [isDeleting, setIsDeleting] = useState(false);
        const cancelDeleteButton = useRef<HTMLButtonElement>(null);
        const newCharacterButton = useRef<HTMLButtonElement>(null);
        const characterList = useRef<HTMLDivElement>(null);
        const restoreDeleteFocus = useRef<string | null>(null);
        useLayoutEffect(() => {
            if (isDeleting) return;
            if (confirmDeleteId) {
                cancelDeleteButton.current?.focus({ preventScroll: true });
            } else if (restoreDeleteFocus.current) {
                const target = [...(characterList.current?.querySelectorAll<HTMLButtonElement>("[data-character-delete]") ?? [])]
                    .find(button => button.dataset.characterDelete === restoreDeleteFocus.current);
                (target ?? newCharacterButton.current)?.focus({ preventScroll: true });
                restoreDeleteFocus.current = null;
            }
        }, [confirmDeleteId, isDeleting]);
        const [importFeedback, setImportFeedback] = useState<ImportFeedback | null>(null);
        const avatarInputRef = useRef<HTMLInputElement | null>(null);
        const [avatarWrite, setAvatarWrite] = useState<Promise<void> | null>(null);
        const avatarBusy = avatarWrite !== null || (editId !== null && savingIds.has(editId));
        const [userProfile, setUserProfile] = useState<UserProfile>(loadUserProfile);
        const baselineUserProfileRef = useRef<UserProfile>(userProfile);

    useEffect(() => {
        if (!importFeedback?.dismissAfterMs) return;
        const timer = setTimeout(() => {
            setImportFeedback(current => current === importFeedback ? null : current);
        }, importFeedback.dismissAfterMs);
        return () => clearTimeout(timer);
    }, [importFeedback]);

    const onActivateCharacterRef = useRef(onActivateCharacter);
    onActivateCharacterRef.current = onActivateCharacter;
    const onCharactersChangedRef = useRef(onCharactersChanged);
    onCharactersChangedRef.current = onCharactersChanged;
    const charactersRef = useRef<CharacterRecord[]>(characters);
    charactersRef.current = characters;

    function publishCharacters(nextCharacters: Array<CharacterRecord>): void {
        charactersRef.current = nextCharacters;
        setCharacters(nextCharacters);
        onCharactersChangedRef.current?.(nextCharacters);
    }

    useEffect(() => {
        if (charactersProp === undefined) return;
        const next = Array.from(charactersProp);
        charactersRef.current = next;
        setCharacters(next);
    }, [charactersProp]);

    useEffect(() => {
        let active = true;
        const initialCatalog = charactersRef.current;
        const current = () => active && initialCatalog === charactersRef.current;
        async function loadCharacters() {
            try {
                await migrateLegacyCharactersToSqlite().catch(error => {
                    console.warn("[CharacterManager] Legacy profiles pending, loading SQLite", error);
                });
                if (!current()) return;
                const currentUser = loadUserProfile();
                const all = [...await listCharacters()];
                if (!current()) return;
                const normalized = new Set<string>();
                for (const [index, character] of all.entries()) {
                    const row = normalizeCharacterRecord(character, currentUser);
                    if (row === character) continue;
                    try {
                        await updateCharacter(characterTextUpdate(row));
                        all[index] = row;
                        normalized.add(row.id);
                    } catch (error) {
                        console.error("[CharacterManager] Failed to normalize persona:", error);
                    }
                    if (!current()) return;
                }
                setUserName(currentUser.name).catch(() => {});

                if (all.length === 0) {
                    const first = makeDefaultCharacter();
                    await createCharacter(first);
                    if (!current()) return;
                    all.push(first);
                }

                publishCharacters(all);
                const savedId = localStorage.getItem(ACTIVE_CHAR_KEY);
                const selected = all.find(c => c.id === savedId) ?? all[0];
                setActiveId(selected.id);
                setEditId(selected.id);
                if (normalized.has(selected.id)) await onActivateCharacterRef.current(selected.id);
            } catch (error) {
                console.error("[CharacterManager] Failed to load characters:", error);
            } finally {
                if (active) setIsLoading(false);
            }
        }
        void loadCharacters();
        return () => { active = false; };
    }, []);

    useEffect(() => {
        const requestedId = (catalogEditRequest.current.dismissed ? null : characterToEditId)
            ?? activeCharacterIdProp;
        if (!requestedId || !characters.some(c => c.id === requestedId)) return;
        if (activeCharacterIdProp) setActiveId(activeCharacterIdProp);
        setEditId(requestedId);
    }, [activeCharacterIdProp, characterToEditId, characters]);

    useImperativeHandle(ref, () => ({
        saveDraft: async () => {
            let characterDirty = false;
            let activeCommittedChar: CharacterRecord | undefined;
            const failedDraftIds: string[] = [];
            const errors: string[] = [];

            // Snapshot at Save, including when persisting the profile takes time.
            if (drafts.size > 0) setSavingIds(new Set(drafts.keys()));
            const userProfileDirty = isUserProfileDirty(baselineUserProfileRef.current, userProfile);
            if (userProfileDirty) {
                try {
                    await setUserName(userProfile.name);
                    await setUserPersona(userProfile.persona);
                    saveUserProfile(userProfile);
                    baselineUserProfileRef.current = { ...userProfile };
                } catch (e) {
                    console.error("[CharacterManager] Failed to persist user profile:", e);
                    errors.push(getKokoroErrorMessage(e));
                }
            }

            // Avatar and text writes share the required identity and persona fields.
            if (avatarWrite && drafts.size > 0) await avatarWrite;
            const committed = new Map<string, CharacterDraft & { updated_at: number }>();
            for (const [id, fields] of drafts) {
                const record = charactersRef.current.find(c => c.id === id);
                if (!record) continue;
                const normalized = normalizeCharacterRecord({ ...record, ...fields }, userProfile);
                if (!isCharacterEditDirty(record, normalized)) continue;
                characterDirty = true;
                const submitted = { ...normalized, updated_at: Date.now() };
                try {
                    await updateCharacter(characterTextUpdate(submitted));
                    const patch: CharacterDraft = {};
                    for (const field of editableFields) {
                        if (record[field] !== submitted[field]) patch[field] = submitted[field];
                    }
                    committed.set(id, { ...patch, updated_at: submitted.updated_at });
                } catch (err) {
                    console.error(`[CharacterManager] Failed to commit draft for ${id}:`, err);
                    failedDraftIds.push(id);
                    errors.push(getKokoroErrorMessage(err));
                }
            }
            if (committed.size > 0) {
                publishCharacters(charactersRef.current.map(record => {
                    const patch = committed.get(record.id);
                    if (!patch) return record;
                    const saved = { ...record, ...patch };
                    if (record.id === activeId) activeCommittedChar = saved;
                    return saved;
                }));
            }
            if (drafts.size > 0) {
                setSavingIds(new Set());
                setDrafts(current => {
                    const next = new Map(current);
                    for (const [id, submitted] of drafts) {
                        if (failedDraftIds.includes(id)) continue;
                        // A later edit may touch a different field while saving.
                        const remaining = { ...current.get(id) };
                        for (const field of editableFields) {
                            if (remaining[field] === submitted[field]) delete remaining[field];
                        }
                        if (Object.keys(remaining).length) next.set(id, remaining);
                        else next.delete(id);
                    }
                    return next;
                });
            }

            return {
                hasChanges: userProfileDirty || characterDirty,
                characterDirty,
                userProfileDirty,
                changedCharacter: activeCommittedChar,
                userProfile,
                failedDraftIds: failedDraftIds.length > 0 ? failedDraftIds : undefined,
                errors: errors.length > 0 ? errors : undefined,
            };
        },
        resetDraft: () => {
            setUserProfile({ ...baselineUserProfileRef.current });
            setDrafts(new Map());
        },
    }), [activeId, avatarWrite, drafts, userProfile]);

    const selectCharacter = async (char: CharacterRecord, importedMessage?: string) => {
        const editRequest = catalogEditRequest.current;
        try {
            await onActivateCharacter(char.id);
            setActiveId(char.id);
            if (catalogEditRequest.current === editRequest) {
                editRequest.dismissed = true;
                setEditId(char.id);
            }
            armedDelete.current = null;
            setConfirmDeleteId(null);
            if (importedMessage) {
                setImportFeedback({ kind: "success", message: importedMessage, dismissAfterMs: 3000 });
            } else {
                setImportFeedback(current => current?.kind === "activation_error" ? null : current);
            }
        } catch (error) {
            console.error("[CharacterManager] Failed to activate character:", error);
            const detail = getKokoroErrorMessage(error);
            const message = t("settings.errors.character_activate", {
                defaultValue: importedMessage
                    ? `${t("onboarding.workflow.errors.character_activate")} ${detail}`
                    : `Unable to activate character: ${detail}`,
                error: detail,
            });
            // The card is already saved. Retry activation from its row, not by importing again.
            setImportFeedback({
                kind: "activation_error",
                message: importedMessage ? `${importedMessage} ${message}` : message,
            });
        }
    };

    const handleCreate = async () => {
        if (pendingDelete.current) return;
        const now = Date.now();
        const newChar: CharacterRecord = {
            ...emptyCharacterDetails,
            id: crypto.randomUUID(),
            name: "New Character",
            persona: "",
            user_nickname: "User",
            source_format: "manual",
            created_at: now,
            updated_at: now,
        };
        try {
            await createCharacter(newChar);
            publishCharacters([...charactersRef.current, newChar]);
            await selectCharacter(newChar);
        } catch (err) {
            console.error("[CharacterManager] Failed to create character:", err);
            setImportFeedback({
                kind: "error",
                message: t("settings.persona.status.create_failed", {
                    defaultValue: `Unable to create character: ${getKokoroErrorMessage(err)}`,
                    error: getKokoroErrorMessage(err),
                }),
            });
        }
    };

    const handleFieldChange = (field: keyof CharacterDraft, value: string) => {
        if (!editingRecord) return;
        const { id } = editingRecord;
        // Reverting to the prior baseline while a write is pending is itself an edit.
        const saving = savingIds.has(id);
        setDrafts(current => {
            const draft = { ...current.get(id) };
            if (saving || value !== editingRecord[field]) draft[field] = value;
            else delete draft[field];
            const next = new Map(current);
            if (Object.keys(draft).length) next.set(id, draft);
            else next.delete(id);
            return next;
        });
    };

    const saveAvatar = async (id: string, file?: File) => {
        try {
            const bytes = file && new Uint8Array(await file.arrayBuffer());
            const record = charactersRef.current.find(character => character.id === id);
            if (!record) return;
            const avatar_path = file ? `character-instance-resource://${id}/avatar.png` : null;
            const updated_at = Date.now();
            const dbRecord = { ...characterTextUpdate(record), avatar_path, updated_at };
            if (bytes) {
                await updateCharacterWithAvatar(dbRecord, bytes);
            } else {
                await updateCharacter(dbRecord);
            }
            publishCharacters(charactersRef.current.map(c => c.id === record.id ? { ...c, avatar_path, updated_at } : c));
            setImportFeedback({
                kind: "success",
                message: file ? t("settings.persona.status.avatar_updated") : t("settings.persona.status.avatar_removed"),
            });
        } catch (error) {
            setImportFeedback({
                kind: "error",
                message: t("settings.persona.status.avatar_update_failed", { error: getKokoroErrorMessage(error) }),
            });
        }
    };

    const changeAvatar = (file?: File) => {
        if (!editingRecord || avatarBusy) return;
        setAvatarWrite(saveAvatar(editingRecord.id, file).finally(() => setAvatarWrite(null)));
    };

    const handleAvatarFileChange = (event: ChangeEvent<HTMLInputElement>) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) changeAvatar(file);
    };

    const handleDelete = async (charId: string) => {
        if (pendingDelete.current || armedDelete.current !== charId) return;
        // Claim the whole operation synchronously, including replacement of
        // the final character. Two events may arrive before React disables
        // the confirmation button.
        pendingDelete.current = charId;
        setIsDeleting(true);
        try {
            await deleteCharacterWithLegacySource(charId);
            setDrafts(current => {
                const next = new Map(current);
                next.delete(charId);
                return next;
            });
            const remaining = charactersRef.current.filter(c => c.id !== charId);
            publishCharacters(remaining);
            armedDelete.current = null;
            restoreDeleteFocus.current = charId;
            setConfirmDeleteId(null);

            if (activeId === charId || editId === charId) {
                setEditId(null);
                if (remaining.length > 0) {
                    await selectCharacter(remaining[0]);
                } else {
                    const defaultChar = makeDefaultCharacter();
                    await createCharacter(defaultChar);
                    publishCharacters([defaultChar]);
                    await selectCharacter(defaultChar);
                }
            }
        } catch (err) {
            console.error("[CharacterManager] Failed to delete character:", err);
            setImportFeedback({
                kind: "error",
                message: t("settings.persona.status.delete_failed", {
                    defaultValue: `Unable to delete character: ${getKokoroErrorMessage(err)}`,
                    error: getKokoroErrorMessage(err),
                }),
            });
        } finally {
            pendingDelete.current = null;
            setIsDeleting(false);
        }
    };

    const handleImport = async () => {
        if (pendingDelete.current) return;
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".json,.png";
        input.onchange = async (e) => {
            const file = (e.target as HTMLInputElement).files?.[0];
            if (!file) return;
            try {
                const profile = await parseCharacterCard(file);
                const now = Date.now();
                const id = crypto.randomUUID();
                const avatarPath = profile.avatar_bytes
                    ? `character-instance-resource://${id}/avatar.png`
                    : profile.avatar_path;
                const newChar: CharacterRecord = {
                    ...emptyCharacterDetails,
                    id,
                    name: profile.name,
                    persona: profile.persona,
                    description: profile.description,
                    avatar_path: avatarPath,
                    greeting: profile.greeting,
                    example_dialogue: profile.example_dialogue,
                    user_nickname: profile.user_nickname,
                    source_format: profile.source_format ?? "manual",
                    created_at: now,
                    updated_at: now,
                };
                if (profile.avatar_bytes) {
                    await createCharacterWithAvatar(newChar, profile.avatar_bytes);
                } else {
                    await createCharacter(newChar);
                }
                publishCharacters([...charactersRef.current, newChar]);
                await selectCharacter(newChar, t("settings.persona.status.imported", { name: profile.name }));
            } catch (err) {
                console.error("[CharacterManager] Import failed:", err);
                setImportFeedback({
                    kind: "error",
                    message: t("settings.persona.status.import_failed", { error: getKokoroErrorMessage(err) }),
                    dismissAfterMs: 5000,
                });
            }
        };
        input.click();
    };

    // ── Render ─────────────────────────────────────

    if (isLoading) {
        return (
            <div className="flex items-center justify-center py-12 text-[var(--color-text-muted)] text-sm">
                {t("settings.persona.list.loading")}
            </div>
        );
    }

    // ── User profile handlers ──────────────────────

    const handleUserProfileChange = (field: keyof UserProfile, value: string) => {
        setUserProfile(prev => ({ ...prev, [field]: value }));
    };

    return (
        <div className="settings-profile">
            <section className="settings-section min-w-0 space-y-4">
                {/* ── User Profile ── */}
                <div>
                    <label className={labelClasses}>
                        <User size={12} strokeWidth={2} className="inline-block mr-1.5 -mt-0.5" />
                        {t("settings.persona.user_profile.title")}
                    </label>
                    <p className="text-[10px] text-[var(--color-text-muted)] mb-3 -mt-1">
                        <Trans i18nKey="settings.persona.user_profile.desc" />
                    </p>
                    <div className="space-y-2">
                        <input
                            type="text"
                            aria-label={t("settings.persona.user_profile.name_placeholder")}
                            value={userProfile.name}
                            onChange={e => handleUserProfileChange("name", e.target.value)}
                            placeholder={t("settings.persona.user_profile.name_placeholder")}
                            className={inputClasses}
                        />
                        <textarea
                            aria-label={t("settings.persona.user_profile.persona_placeholder")}
                            value={userProfile.persona}
                            onChange={e => handleUserProfileChange("persona", e.target.value)}
                            placeholder={t("settings.persona.user_profile.persona_placeholder")}
                            rows={3}
                            className={clsx(inputClasses, "resize-y min-h-[60px]")}
                        />
                    </div>
                </div>

                <LanguageField kind="response_lang" value={responseLanguage} onChange={onResponseLanguageChange} />
                <LanguageField kind="user_lang" value={userLanguage} onChange={onUserLanguageChange} />
                <ProactiveMessages
                    key={activeId}
                    initialEnabled={readCharacterRuntimeProfile(characters.find(c => c.id === activeId)?.runtime_profile_json).proactive_enabled ?? true}
                    onChange={onCharacterRuntimeChange}
                />

            </section>
            <section className="settings-section min-w-0 space-y-4">
                {/* ── Header row: label + action buttons ── */}
                <div className="flex items-center justify-between">
                    <label className={labelClasses.replace("mb-2", "mb-0")}>{t("settings.persona.list.label")}</label>
                    <div className="flex gap-2">
                        <motion.button
                            whileHover={{ scale: 1.05 }}
                            whileTap={{ scale: 0.95 }}
                            ref={newCharacterButton}
                            type="button"
                            disabled={isDeleting}
                            onClick={handleCreate}
                            className="disabled:opacity-50 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[10px] font-heading font-semibold tracking-wider uppercase border border-[var(--color-border)] text-[var(--color-text-secondary)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] transition-colors"
                        >
                            <Plus size={12} strokeWidth={2} />
                            {t("settings.persona.list.new")}
                        </motion.button>
                        <motion.button
                            whileHover={{ scale: 1.05 }}
                            whileTap={{ scale: 0.95 }}
                            type="button"
                            disabled={isDeleting}
                            onClick={handleImport}
                            className="disabled:opacity-50 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[10px] font-heading font-semibold tracking-wider uppercase border border-[var(--color-border)] text-[var(--color-text-secondary)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] transition-colors"
                        >
                            <Upload size={12} strokeWidth={2} />
                            {t("settings.persona.list.import")}
                        </motion.button>
                    </div>
                </div>

                {/* ── Import feedback ── */}
                <AnimatePresence>
                    {importFeedback && (
                        <motion.div
                            initial={{ opacity: 0, y: -8 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={{ opacity: 0, y: -8 }}
                            className={clsx(
                                "text-xs px-3 py-2 rounded-md",
                                importFeedback.kind !== "success"
                                    ? "bg-[var(--color-error)]/10 text-[var(--color-error)]"
                                    : "bg-[var(--color-accent-subtle)] text-[var(--color-accent)]"
                            )}
                        >
                            {importFeedback.message}
                        </motion.div>
                    )}
                </AnimatePresence>

                {/* ── Character list ── */}
                <div ref={characterList} className="bg-black/30 border border-[var(--color-border)] rounded-lg overflow-hidden max-h-[180px] overflow-y-auto scrollable">
                    {characters.map(char => (
                        <div key={char.id} className="group relative">
                            {confirmDeleteId === char.id ? (
                                <div className="space-y-2 bg-[var(--color-error)]/10 px-4 py-2.5">
                                    <p className="text-[11px] leading-snug text-[var(--color-error)]">
                                        {t("settings.persona.list.delete_confirm", { name: drafts.get(char.id)?.name ?? char.name })}
                                    </p>
                                    <div className="flex items-center gap-1.5">
                                        <motion.button
                                            whileHover={{ scale: 1.05 }}
                                            whileTap={{ scale: 0.95 }}
                                            type="button"
                                            disabled={isDeleting}
                                            onClick={() => handleDelete(char.id)}
                                            className="disabled:opacity-50 px-2.5 py-1 rounded text-[10px] font-heading font-semibold uppercase bg-[var(--color-error)]/20 text-[var(--color-error)] hover:bg-[var(--color-error)]/30 transition-colors"
                                        >
                                            {t("settings.persona.list.delete")}
                                        </motion.button>
                                        <motion.button
                                            whileHover={{ scale: 1.1 }}
                                            whileTap={{ scale: 0.9 }}
                                            ref={cancelDeleteButton}
                                            type="button"
                                            disabled={isDeleting}
                                            onClick={() => {
                                                if (pendingDelete.current) return;
                                                armedDelete.current = null;
                                                restoreDeleteFocus.current = char.id;
                                                setConfirmDeleteId(null);
                                            }}
                                            className="disabled:opacity-50 p-1 rounded text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)] transition-colors"
                                            title={t("common.actions.cancel")}
                                        >
                                            <X size={14} strokeWidth={2} />
                                        </motion.button>
                                    </div>
                                </div>
                            ) : (
                            <>
                            <button
                                type="button"
                                disabled={isDeleting}
                                onClick={() => { if (!pendingDelete.current) void selectCharacter(char); }}
                                className="w-full flex items-center gap-3 py-2.5 pl-4 pr-12 disabled:opacity-50 text-left text-[var(--color-text-secondary)] hover:bg-white/5 transition-colors"
                            >
                                <AvatarPreview
                                    path={characterAvatarPath(char)}
                                    resolveAvatarUrl={resolveAvatarUrl}
                                    version={char.updated_at}
                                    alt={drafts.get(char.id)?.name ?? char.name}
                                    className="h-9 w-9 shrink-0 rounded-full"
                                />
                                <div className="flex-1 min-w-0">
                                    <span className="text-sm font-heading font-semibold tracking-wide truncate block">
                                        {drafts.get(char.id)?.name ?? char.name}
                                    </span>
                                    {char.source_format && char.source_format !== "manual" && (
                                        <span className="text-[10px] text-[var(--color-text-muted)] uppercase tracking-wider">
                                            {char.source_format === "template" ? t("settings.persona.list.sample_character") : char.source_format}
                                        </span>
                                    )}
                                </div>
                                {activeId === char.id && (
                                    <Check size={14} strokeWidth={2} className="text-[var(--color-accent)] shrink-0" />
                                )}
                            </button>
                            <button
                                type="button"
                                data-character-delete={char.id}
                                aria-label={`${t("settings.persona.list.delete")}: ${drafts.get(char.id)?.name ?? char.name}`}
                                disabled={isDeleting}
                                onClick={() => {
                                    if (pendingDelete.current) return;
                                    armedDelete.current = char.id;
                                    setConfirmDeleteId(char.id);
                                }}
                                className="absolute right-3 top-1/2 -translate-y-1/2 p-1 rounded opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 disabled:opacity-50 text-[var(--color-text-muted)] hover:text-[var(--color-error)] transition-all cursor-pointer"
                            >
                                <Trash2 size={13} strokeWidth={1.5} />
                            </button>
                            </>
                            )}
                        </div>
                    ))}
                </div>

                {/* ── Edit form ── */}
                {editChar && (
                    <div className="space-y-3">
                        <div className="border-t border-[var(--color-border)] pt-4">
                            <label className={labelClasses}>{t("settings.persona.edit.title")}</label>
                        </div>

                        {/* Avatar */}
                        <div>
                            <label className="block text-[10px] font-heading font-semibold tracking-wider uppercase text-[var(--color-text-muted)] mb-1">
                                {t("settings.persona.edit.avatar")}
                            </label>
                            <div className="flex items-center gap-3 rounded-md border border-[var(--color-border)] bg-black/20 p-3">
                                <AvatarPreview
                                    path={characterAvatarPath(editChar)}
                                    resolveAvatarUrl={resolveAvatarUrl}
                                    version={editChar.updated_at}
                                    alt={editChar.name}
                                    className="h-16 w-16 shrink-0 rounded-xl"
                                />
                                <div className="min-w-0 flex-1">
                                    <input
                                        ref={avatarInputRef}
                                        type="file"
                                        accept=".png,image/png"
                                        onChange={handleAvatarFileChange}
                                        disabled={avatarBusy}
                                        className="hidden"
                                    />
                                    <div className="flex flex-wrap gap-2">
                                        <button
                                            type="button"
                                            onClick={() => avatarInputRef.current?.click()}
                                            disabled={avatarBusy}
                                            className="rounded-md border border-[var(--color-border)] px-2.5 py-1.5 text-[10px] font-semibold text-[var(--color-text-secondary)] transition-colors hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
                                        >
                                            {t("settings.persona.edit.avatar_choose")}
                                        </button>
                                        {editChar.avatar_path && (
                                            <button
                                                type="button"
                                                onClick={() => changeAvatar()}
                                                disabled={avatarBusy}
                                                className="rounded-md border border-[var(--color-error)]/40 px-2.5 py-1.5 text-[10px] font-semibold text-[var(--color-error)] transition-colors hover:bg-[var(--color-error)]/10"
                                            >
                                                {t("settings.persona.edit.avatar_remove")}
                                            </button>
                                        )}
                                    </div>
                                    <p className="mt-1 text-[10px] text-[var(--color-text-muted)]">
                                        {t("settings.persona.edit.avatar_desc")}
                                    </p>
                                </div>
                            </div>
                        </div>

                        {/* Name */}
                        <div>
                            <label className="block text-[10px] font-heading font-semibold tracking-wider uppercase text-[var(--color-text-muted)] mb-1">
                                {t("settings.persona.edit.name")}
                            </label>
                            <input
                                type="text"
                                value={editChar.name}
                                onChange={e => handleFieldChange("name", e.target.value)}
                                placeholder={t("settings.persona.edit.name_placeholder")}
                                className={inputClasses}
                            />
                        </div>

                        {/* User Nickname */}
                        <div>
                            <label className="block text-[10px] font-heading font-semibold tracking-wider uppercase text-[var(--color-text-muted)] mb-1">
                                {t("settings.persona.edit.nickname")}
                            </label>
                            <input
                                type="text"
                                value={editChar.user_nickname}
                                onChange={e => handleFieldChange("user_nickname", e.target.value)}
                                placeholder={t("settings.persona.edit.nickname_placeholder")}
                                className={inputClasses}
                            />
                            <p className="text-[10px] text-[var(--color-text-muted)] mt-1 italic">
                                <Trans i18nKey="settings.persona.edit.nickname_desc" />
                            </p>
                        </div>

                        {/* Persona */}
                        <div>
                            <label className="block text-[10px] font-heading font-semibold tracking-wider uppercase text-[var(--color-text-muted)] mb-1">
                                {t("settings.persona.edit.persona")}
                            </label>
                            <textarea
                                value={editChar.persona}
                                onChange={e => handleFieldChange("persona", e.target.value)}
                                placeholder={t("settings.persona.edit.persona_placeholder")}
                                rows={6}
                                className={clsx(inputClasses, "resize-y min-h-[100px]")}
                            />
                        </div>


                    </div>
                )}
            </section>
        </div>
    );
});

export default CharacterManager;

function ProactiveMessages({
    initialEnabled, onChange,
}: {
    initialEnabled: boolean;
    onChange: CharacterManagerProps["onCharacterRuntimeChange"];
}) {
    const { t } = useTranslation();
    const [proactiveEnabled, setProactiveEnabledState] = useState(initialEnabled);
    const [saving, setSaving] = useState(false);
    const edited = useRef(false);

    useEffect(() => {
        let active = true;
        getProactiveEnabled().then(value => {
            if (active && !edited.current) setProactiveEnabledState(value);
        }).catch(() => {});
        return () => { active = false; };
    }, []);

    const toggle = async () => {
        const next = !proactiveEnabled;
        edited.current = true;
        setSaving(true);
        try {
            await onChange({ proactiveEnabled: next });
            setProactiveEnabledState(next);
        } catch (error) {
            console.error("[CharacterManager] Failed to set proactive:", error);
        } finally {
            setSaving(false);
        }
    };

    return (
        <div>
            <SettingsSwitchRow checked={proactiveEnabled} label={t("settings.persona.proactive.label")}
                description={t("settings.persona.proactive.desc")} icon={<MessageCircle size={14} />}
                onClick={toggle} pressed disabled={saving} />
            <p className="settings-description pt-3">{t("settings.workflow.instant")}</p>
        </div>
    );
}

type AvatarPreviewProps = {
    readonly path: string | null;
    readonly resolveAvatarUrl?: (path: string) => string;
    readonly version?: number;
    readonly alt: string;
    readonly className: string;
};

function AvatarPreview(props: Readonly<AvatarPreviewProps>) {
    const [hasError, setHasError] = useState(false);

    useEffect(() => {
        setHasError(false);
    }, [props.path, props.version]);

    const canRenderImage = props.path !== null && props.resolveAvatarUrl !== undefined && !hasError;
    const resolvedUrl = canRenderImage ? props.resolveAvatarUrl?.(props.path ?? "") ?? null : null;
    const imageUrl = resolvedUrl === null || props.version === undefined
        ? resolvedUrl
        : `${resolvedUrl}${resolvedUrl.includes("?") ? "&" : "?"}v=${props.version}`;
    return (
        <span className={clsx("grid place-items-center overflow-hidden border border-[var(--color-border)] bg-black/20 text-[var(--color-text-secondary)]", props.className)}>
            {imageUrl !== null ? (
                <img
                    src={imageUrl}
                    alt={props.alt}
                    onError={() => setHasError(true)}
                    className="h-full w-full object-cover"
                />
            ) : (
                <UserCircle size={18} strokeWidth={1.5} aria-hidden="true" />
            )}
        </span>
    );
}
