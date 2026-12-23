// pattern: Imperative Shell

import { characterDb, type CharacterProfile } from "./db";
import {
    createCharacter,
    createCharacterWithAvatar,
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

/**
 * Migrate legacy IndexedDB character rows before any catalog or backup reads.
 * Keep the original until both the profile and its optional avatar are stored.
 */
export async function migrateLegacyCharactersToSqlite(
    dependencies: LegacyCharacterMigrationDependencies = defaultDependencies,
): Promise<number> {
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
