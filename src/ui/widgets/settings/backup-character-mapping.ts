// pattern: Functional Core

import type {
    BackupCharacterSummary,
    CharacterMerge,
} from "../../../lib/kokoro-bridge";

/** Selector value meaning "import this character as a new instance". */
export const NEW_CHARACTER_TARGET = "";
/** Selector value meaning "do not restore this character at all". */
export const IGNORE_CHARACTER_TARGET = "__ignore__";

/** Selected plan per backup character id. */
export type CharacterTargets = Readonly<Record<string, string>>;

export type LocalCharacterOption = Readonly<{ id: string; name: string }>;

export type CharacterPlan = Readonly<{
    merges: CharacterMerge[];
    ignored: string[];
}>;

function normalizedName(name: string): string {
    return name.trim().toLocaleLowerCase();
}

/** Prefer the original instance on repeat imports. A unique name is a fallback across installations. */
export function defaultCharacterTargets(
    backupCharacters: ReadonlyArray<BackupCharacterSummary>,
    localCharacters: ReadonlyArray<LocalCharacterOption>,
): CharacterTargets {
    const localIds = new Set(localCharacters.map(local => local.id));
    const originalIds = new Set(backupCharacters.map(character => character.id));
    const nameCounts = new Map<string, number>();
    for (const source of backupCharacters) {
        const name = normalizedName(source.name);
        nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    }
    const byName = new Map<string, string>();
    for (const local of localCharacters) {
        const name = normalizedName(local.name);
        // A name can suggest a single pair, never join distinct histories by default.
        if (!name || nameCounts.get(name) !== 1) continue;
        byName.set(name, byName.has(name) || originalIds.has(local.id) ? NEW_CHARACTER_TARGET : local.id);
    }
    return Object.fromEntries(backupCharacters.map(({ id, name }) => [
        id,
        localIds.has(id) ? id : byName.get(normalizedName(name)) ?? NEW_CHARACTER_TARGET,
    ]));
}

/** The backend applies the selected conflict strategy directly to unchanged IDs. */
export function buildCharacterPlan(targets: CharacterTargets): CharacterPlan {
    const merges: CharacterMerge[] = [];
    const ignored: string[] = [];
    for (const [importedId, targetId] of Object.entries(targets)) {
        if (targetId === IGNORE_CHARACTER_TARGET) {
            ignored.push(importedId);
        } else if (targetId !== NEW_CHARACTER_TARGET && targetId !== importedId) {
            merges.push({ imported_id: importedId, target_id: targetId });
        }
    }
    return { merges, ignored };
}
