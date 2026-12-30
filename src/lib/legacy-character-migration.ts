// pattern: Imperative Shell

import { characterDb, type CharacterProfile } from "./db";
import {
    createCharacter,
    createCharacterWithAvatar,
    deleteCharacter,
    listCharacters,
} from "./kokoro-bridge";

export type LegacyCharacterMigrationDependencies = {
    readonly getAll: () => Promise<ReadonlyArray<CharacterProfile>>;
    readonly remove: (id: number) => Promise<void>;
    readonly createCharacter: typeof createCharacter;
    readonly createCharacterWithAvatar: typeof createCharacterWithAvatar;
    readonly listCharacters: typeof listCharacters;
};

const defaultDependencies: LegacyCharacterMigrationDependencies = {
    getAll: () => characterDb.getAll(),
    remove: (id) => characterDb.remove(id),
    createCharacter,
    createCharacterWithAvatar,
    deleteCharacter,
    listCharacters,
};

function toCharacterRecord(character: CharacterProfile): Parameters<typeof createCharacter>[0] {
    return {
        id: character.stableId,
        name: character.name,
        persona: character.persona,
        user_nickname: character.userNickname,
        source_format: character.sourceFormat ?? "manual",
        created_at: character.createdAt ?? 0,
        updated_at: character.updatedAt ?? 0,
    };
}

// The main window's startup, catalog refresh, backup and deletion all use
// this module. Do not let a migration snapshot outlive a confirmed deletion.
// A failed operation must not poison the queue for the next user action.
let legacyMutation: Promise<void> = Promise.resolve();

function serializeLegacyMutation<T>(action: () => Promise<T>): Promise<T> {
    const operation = legacyMutation.then(action);
    legacyMutation = operation.then(() => undefined, () => undefined);
    return operation;
}

type LegacyCharacterDeletionDependencies = Pick<LegacyCharacterMigrationDependencies, "getAll" | "remove"> & {
    readonly deleteCharacter: typeof deleteCharacter;
};

/**
 * Delete a character explicitly selected by the user, including any source
 * rows left behind when a previous IndexedDB-to-SQLite migration was interrupted.
 * Never delete a database character until its exact stable-ID source is gone:
 * an IndexedDB cleanup failure would otherwise allow it to reappear on startup.
 */
export function deleteCharacterWithLegacySource(
    characterId: string,
    dependencies: LegacyCharacterDeletionDependencies = {
        getAll: defaultDependencies.getAll,
        remove: defaultDependencies.remove,
        deleteCharacter: id => deleteCharacter(id),
    },
): Promise<void> {
    return serializeLegacyMutation(async () => {
        for (const legacy of await dependencies.getAll()) {
            if (legacy.stableId !== characterId) continue;
            if (legacy.id === undefined) {
                throw new Error("Cannot delete the character's legacy source: missing IndexedDB key");
            }
            await dependencies.remove(legacy.id);
        }
        await dependencies.deleteCharacter(characterId);
    });
}

/**
 * Migrate legacy IndexedDB character rows before any catalog or backup reads.
 * Keep the original until both the profile and its optional avatar are stored.
 */
export function migrateLegacyCharactersToSqlite(
    dependencies: LegacyCharacterMigrationDependencies = defaultDependencies,
): Promise<number> {
    return serializeLegacyMutation(() => migrateLegacyCharacters(dependencies));
}

async function migrateLegacyCharacters(dependencies: LegacyCharacterMigrationDependencies): Promise<number> {
    let migrated = 0;
    let failure: Error | undefined;
    const legacyCharacters = await dependencies.getAll();
    if (!legacyCharacters.length) return 0;
    const existing = new Set((await dependencies.listCharacters()).map(row => row.id));
    for (const character of legacyCharacters) {
        // A previous migration may have committed before IndexedDB cleanup failed.
        // A matching ID alone does not authorize replacing edits or deleting the original.
        if (!character.stableId || existing.has(character.stableId)) continue;
        const record = toCharacterRecord(character);
        try {
            if (character.avatarBlob) {
                const avatarBytes = new Uint8Array(await character.avatarBlob.arrayBuffer());
                await dependencies.createCharacterWithAvatar(
                    {
                        ...record,
                        avatar_path: `character-instance-resource://${character.stableId}/avatar.png`,
                    },
                    avatarBytes,
                );
            } else {
                await dependencies.createCharacter(record);
            }
        } catch (error) {
            console.warn("[LegacyCharacterMigration] Preserving unmigrated character", character.stableId, error);
            failure ??= error instanceof Error ? error : new Error(String(error));
            continue;
        }
        existing.add(character.stableId);
        if (character.id !== undefined) {
            try {
                await dependencies.remove(character.id);
            } catch (error) {
                console.error(
                    "[LegacyCharacterMigration] Failed to remove migrated IndexedDB character:",
                    error,
                );
                failure ??= error instanceof Error ? error : new Error(String(error));
                continue;
            }
            migrated += 1;
        }
    }
    // Backup callers must not report a complete transfer when a write failed.
    if (failure) throw failure;
    return migrated;
}
