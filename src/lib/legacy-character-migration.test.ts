// pattern: Imperative Shell

import { describe, expect, it, vi } from "vitest";
import type { CharacterProfile } from "./db";
import type { createCharacter } from "./kokoro-bridge";
import {
    deleteCharacterWithLegacySource,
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

describe("deleteCharacterWithLegacySource", () => {
    it("prevents resurrection after an interrupted migration and preserves unrelated sources", async () => {
        const legacy = [createLegacyCharacter(), createLegacyCharacter({ id: 8, stableId: "unrelated" })];
        const saved = new Map<string, Awaited<ReturnType<LegacyCharacterMigrationDependencies["listCharacters"]>>[number]>();
        const deps = {
            ...createDependencies(legacy),
            getAll: async () => legacy.slice(),
            listCharacters: async () => [...saved.values()],
            createCharacter: vi.fn(async (record: Parameters<typeof createCharacter>[0]) => {
                saved.set(record.id, record as Awaited<ReturnType<LegacyCharacterMigrationDependencies["listCharacters"]>>[number]);
            }),
            remove: vi.fn(async (id: number) => {
                const index = legacy.findIndex(row => row.id === id);
                if (index !== -1) legacy.splice(index, 1);
            }),
            deleteCharacter: vi.fn(async (id: string) => { saved.delete(id); }),
        };
        deps.remove.mockRejectedValueOnce(new Error("interrupted cleanup"));
        await expect(migrateLegacyCharactersToSqlite(deps)).rejects.toThrow("interrupted cleanup");
        expect(saved.has("legacy-character")).toBe(true);
        // Only the original interrupted source remains; the other migration
        // completed. Add an unrelated record that must survive deletion.
        legacy.push(createLegacyCharacter({ id: 9, stableId: "not-deleted" }));
        await deleteCharacterWithLegacySource("legacy-character", deps);
        expect(saved.has("legacy-character")).toBe(false);
        expect(legacy.map(row => row.stableId)).toEqual(["not-deleted"]);
        await migrateLegacyCharactersToSqlite(deps);
        expect(saved.has("legacy-character")).toBe(false);
        expect(saved.has("not-deleted")).toBe(true);
    });

    it("does not delete the saved profile when the legacy cleanup fails", async () => {
        const deps = {
            ...createDependencies([createLegacyCharacter()]),
            deleteCharacter: vi.fn(async () => undefined),
        };
        vi.mocked(deps.remove).mockRejectedValueOnce(new Error("IndexedDB unavailable"));
        await expect(deleteCharacterWithLegacySource("legacy-character", deps)).rejects.toThrow("IndexedDB unavailable");
        expect(deps.deleteCharacter).not.toHaveBeenCalled();
        await deleteCharacterWithLegacySource("legacy-character", deps);
        expect(deps.deleteCharacter).toHaveBeenCalledExactlyOnceWith("legacy-character");
    });

    it("waits for an in-flight migration before deleting", async () => {
        let release!: () => void;
        const writeStarted = new Promise<void>(resolve => { release = resolve; });
        let entered!: () => void;
        const enteredMigration = new Promise<void>(resolve => { entered = resolve; });
        const order: string[] = [];
        const deps = {
            ...createDependencies([createLegacyCharacter()]),
            createCharacter: vi.fn(async () => {
                entered();
                await writeStarted;
                order.push("created");
            }),
            remove: vi.fn(async () => { order.push("removed source"); }),
            deleteCharacter: vi.fn(async () => { order.push("deleted"); }),
        };
        const migration = migrateLegacyCharactersToSqlite(deps);
        await enteredMigration;
        const deletion = deleteCharacterWithLegacySource("legacy-character", deps);
        expect(deps.deleteCharacter).not.toHaveBeenCalled();
        release();
        await Promise.all([migration, deletion]);
        expect(order[order.length - 1]).toBe("deleted");
        expect(order[0]).toBe("created");
    });
});
