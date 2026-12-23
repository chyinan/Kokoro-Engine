// pattern: Imperative Shell

import { describe, expect, it, vi } from "vitest";
import type { CharacterProfile } from "./db";
import type { createCharacter } from "./kokoro-bridge";
import {
    migrateLegacyCharactersToSqlite,
    type LegacyCharacterMigrationDependencies,
} from "./legacy-character-migration";

function createLegacyCharacter(overrides: Partial<CharacterProfile> = {}): CharacterProfile {
    return {
        id: 7,
        stableId: "legacy-character",
        name: "Legacy Character",
        persona: "A saved persona",
        userNickname: "User",
        sourceFormat: "manual",
        createdAt: 10,
        updatedAt: 20,
        ...overrides,
    };
}

function createDependencies(
    legacyCharacters: ReadonlyArray<CharacterProfile>,
): LegacyCharacterMigrationDependencies {
    return {
        getAll: vi.fn().mockResolvedValue(legacyCharacters),
        remove: vi.fn().mockResolvedValue(undefined),
        createCharacter: vi.fn().mockResolvedValue(undefined),
        createCharacterWithAvatar: vi.fn().mockResolvedValue(undefined),
        listCharacters: vi.fn().mockResolvedValue([]),
    };
}

describe("migrateLegacyCharactersToSqlite", () => {
    it("copies the stable identity and removes the legacy row after persistence", async () => {
        const dependencies = createDependencies([createLegacyCharacter()]);

        const migrated = await migrateLegacyCharactersToSqlite(dependencies);

        expect(migrated).toBe(1);
        expect(dependencies.createCharacter).toHaveBeenCalledWith({
            id: "legacy-character",
            name: "Legacy Character",
            persona: "A saved persona",
            user_nickname: "User",
            source_format: "manual",
            created_at: 10,
            updated_at: 20,
        } satisfies Parameters<typeof createCharacter>[0]);
        expect(dependencies.remove).toHaveBeenCalledWith(7);
    });

    it("leaves a newer SQLite profile and the old source intact after a partial transfer", async () => {
        const deps = createDependencies([createLegacyCharacter()]);
        vi.mocked(deps.listCharacters).mockResolvedValue([
            { id: "legacy-character", persona: "User edit" } as Awaited<ReturnType<typeof deps.listCharacters>>[number],
        ]);
        expect(await migrateLegacyCharactersToSqlite(deps)).toBe(0);
        expect(deps.createCharacter).not.toHaveBeenCalled();
        expect(deps.remove).not.toHaveBeenCalled();
    });

    it("never replaces the live profile when an old row collides or the database is busy", async () => {
        const deps = createDependencies([createLegacyCharacter()]);
        vi.mocked(deps.createCharacter).mockRejectedValue(new Error("database busy"));
        await expect(migrateLegacyCharactersToSqlite(deps)).rejects.toThrow("database busy");
        expect(deps.createCharacter).toHaveBeenCalledOnce();
        expect(deps.remove).not.toHaveBeenCalled();
    });

    it("keeps the only avatar copy when its file cannot be persisted", async () => {
        const avatarBlob = { arrayBuffer: async () => new ArrayBuffer(8) } as Blob;
        const deps = createDependencies([createLegacyCharacter({ avatarBlob })]);
        vi.mocked(deps.createCharacterWithAvatar).mockRejectedValue(new Error("disk full"));
        await expect(migrateLegacyCharactersToSqlite(deps)).rejects.toThrow("disk full");
        expect(deps.createCharacter).not.toHaveBeenCalled();
        expect(deps.remove).not.toHaveBeenCalled();
    });

    it("fails instead of silently succeeding when the legacy row cannot be removed", async () => {
        const dependencies = createDependencies([createLegacyCharacter()]);
        vi.mocked(dependencies.remove).mockRejectedValue(new Error("IndexedDB is unavailable"));

        await expect(migrateLegacyCharactersToSqlite(dependencies)).rejects.toThrow(
            "IndexedDB is unavailable",
        );
    });
});
