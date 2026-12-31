// @vitest-environment jsdom
// pattern: Imperative Shell

import { emptyCharacterDetails } from "@/features/characters/character-record";
import { act, createElement, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { characterDb } from "@/lib/db";
import { getProactiveEnabled, listCharacters, type CharacterRecord } from "@/lib/kokoro-bridge";
import { deferred } from "@/lib/chat/__tests__/harness";
import CharacterManager, { type CharacterManagerRef } from "./CharacterManager";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("react-i18next", () => ({
  Trans: ({ children, i18nKey }: any) => children ?? i18nKey ?? null,
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: {
      language: "en",
      resolvedLanguage: "en",
      changeLanguage: vi.fn(),
    },
  } as any),
}));

vi.mock("@/lib/db", () => ({
  characterDb: {
    getAll: vi.fn(async () => []),
    remove: vi.fn(async () => undefined),
  },
}));

const mockUpdateCharacter = vi.fn();
const mockUpdateCharacterWithAvatar = vi.fn();
const mockCreateCharacter = vi.fn();
const mockCreateCharacterWithAvatar = vi.fn();
const mockDeleteCharacter = vi.fn(async (_id?: string) => undefined);

vi.mock("@/lib/kokoro-bridge", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    listCharacters: vi.fn(async () => [char1, char2, char3]),
    updateCharacter: (c: CharacterRecord) => mockUpdateCharacter(c),
    updateCharacterWithAvatar: (c: CharacterRecord, bytes: Uint8Array) => mockUpdateCharacterWithAvatar(c, bytes),
    createCharacter: (c: CharacterRecord) => mockCreateCharacter(c),
    createCharacterWithAvatar: (c: CharacterRecord, bytes: Uint8Array) => mockCreateCharacterWithAvatar(c, bytes),
    deleteCharacter: (id: string) => mockDeleteCharacter(id),
    getProactiveEnabled: vi.fn(async () => true),
    setUserName: vi.fn(async () => undefined),
    setUserPersona: vi.fn(async () => undefined),
    getJailbreakPrompt: vi.fn(async () => ""),
    getKokoroErrorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

const char1: CharacterRecord = {
  ...emptyCharacterDetails,
  id: "char-1",
  name: "Char 1 Baseline",
  user_nickname: "User",
  persona: "Persona 1 Baseline",
  source_format: "manual",
  created_at: 100,
  updated_at: 100,
};

const char2: CharacterRecord = {
  ...emptyCharacterDetails,
  id: "char-2",
  name: "Char 2 Baseline",
  user_nickname: "User",
  persona: "Persona 2 Baseline",
  source_format: "manual",
  created_at: 200,
  updated_at: 200,
};

const char3: CharacterRecord = {
  ...emptyCharacterDetails,
  id: "char-3",
  name: "Char 3 Baseline",
  user_nickname: "User",
  persona: "Persona 3 Baseline",
  source_format: "manual",
  created_at: 300,
  updated_at: 300,
};

describe("CharacterManager lifecycle and draft management", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    localStorage.clear();
    mockUpdateCharacter.mockReset();
    mockUpdateCharacter.mockResolvedValue(undefined);
    mockCreateCharacter.mockReset();
    mockCreateCharacter.mockResolvedValue(undefined);
    mockCreateCharacterWithAvatar.mockReset();
    mockCreateCharacterWithAvatar.mockResolvedValue(undefined);
    mockDeleteCharacter.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
    vi.clearAllMocks();
  });

  it("keeps the IndexedDB source record when SQLite migration cannot persist it", async () => {
    vi.mocked(characterDb.getAll).mockResolvedValueOnce([{
      id: 17,
      stableId: "legacy-character",
      name: "Legacy Character",
      persona: "Legacy persona",
      userNickname: "User",
      sourceFormat: "manual",
      createdAt: 1,
      updatedAt: 1,
    }]);
    mockCreateCharacter.mockRejectedValueOnce(new Error("SQLite unavailable"));
    mockUpdateCharacter.mockRejectedValueOnce(new Error("SQLite unavailable"));

    await act(async () => {
      root.render(createElement(CharacterManager as any, {
        characters: [char1],
        activeCharacterId: "char-1",
        onActivateCharacter: vi.fn(async () => undefined),
      }));
      await new Promise((resolve) => setTimeout(resolve, 80));
    });

    expect(characterDb.remove).not.toHaveBeenCalledWith(17);
  });

  it("migrates a legacy PNG avatar through the managed SQLite avatar path", async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]);
    vi.mocked(characterDb.getAll).mockResolvedValueOnce([{
      id: 18,
      stableId: "legacy-avatar-character",
      name: "Legacy Avatar",
      persona: "Legacy persona",
      userNickname: "User",
      avatarBlob: {
        arrayBuffer: vi.fn(async () => pngBytes.buffer),
      } as unknown as Blob,
      sourceFormat: "manual",
      createdAt: 1,
      updatedAt: 1,
    }]);
    mockCreateCharacterWithAvatar.mockResolvedValueOnce(undefined);

    await act(async () => {
      root.render(createElement(CharacterManager as any, {
        characters: [char1],
        activeCharacterId: "char-1",
        onActivateCharacter: vi.fn(async () => undefined),
      }));
      await new Promise((resolve) => setTimeout(resolve, 80));
    });

    expect(mockCreateCharacterWithAvatar).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "legacy-avatar-character",
        avatar_path: "character-instance-resource://legacy-avatar-character/avatar.png",
      }),
      expect.any(Uint8Array),
    );
    expect(characterDb.remove).toHaveBeenCalledWith(18);
  });

  it("writes an explicit null for Remove Avatar", async () => {
    const character = { ...char1, avatar_path: "character-instance-resource://char-1/avatar.png" };
    vi.mocked(listCharacters).mockResolvedValueOnce([character]);
    await act(async () => {
      root.render(createElement(CharacterManager, {
        characters: [character],
        activeCharacterId: character.id,
        characterToEditId: character.id,
        onActivateCharacter: vi.fn(async () => undefined),
        onCharacterRuntimeChange: vi.fn(async () => undefined),
        responseLanguage: "",
        onResponseLanguageChange: vi.fn(),
        userLanguage: "",
        onUserLanguageChange: vi.fn(),
      }));
    });

    const removeAvatar = () => Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "settings.persona.edit.avatar_remove",
    );
    const button = removeAvatar();
    expect(button).toBeDefined();
    await act(async () => button?.click());

    expect(mockUpdateCharacter).toHaveBeenCalledWith(expect.objectContaining({
      id: character.id,
      avatar_path: null,
    }));
    expect(removeAvatar()).toBeUndefined();
  });

  async function mountEditor(
    first = char1,
    activate?: (id: string) => Promise<void>,
    updateRuntime = vi.fn(async () => {}),
    initialEditRequest: string | null = null,
  ) {
    const ref = createRef<CharacterManagerRef>();
    const publish = vi.fn();
    let replaceCatalog!: (catalog: CharacterRecord[]) => void;
    let editFromCatalog!: (id: string | null) => void;
    const extraCharacters = initialEditRequest ? [char3] : [];
    vi.mocked(listCharacters).mockResolvedValueOnce([first, char2, ...extraCharacters]);
    function Parent() {
      const [active, setActive] = useState(first.id);
      const [characters, setCharacters] = useState([first, char2, ...extraCharacters]);
      replaceCatalog = setCharacters;
      const [requested, setRequested] = useState(initialEditRequest);
      editFromCatalog = setRequested;
      return createElement(CharacterManager, {
        ref, characters, activeCharacterId: active, characterToEditId: requested,
        onActivateCharacter: async id => { await activate?.(id); setActive(id); },
        onCharactersChanged: next => { publish(next); setCharacters(Array.from(next)); },
        onCharacterRuntimeChange: updateRuntime,
        responseLanguage: "", onResponseLanguageChange: vi.fn(),
        userLanguage: "", onUserLanguageChange: vi.fn(),
      });
    }
    await act(async () => root.render(createElement(Parent)));
    const name = () => container.querySelector<HTMLInputElement>(
      'input[placeholder="settings.persona.edit.name_placeholder"]',
    )!;
    const typeName = (value: string) => act(async () => {
      const input = name();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const select = (index: number) => act(async () => {
      container.querySelectorAll<HTMLButtonElement>(".group.relative > button:first-child")[index].click();
    });
    const save = () => ref.current!.saveDraft();
    const refresh = (first: CharacterRecord) => act(async () => replaceCatalog([first, char2, ...extraCharacters]));
    const request = (id: string | null) => act(async () => editFromCatalog(id));
    return { name, typeName, select, save, publish, refresh, request };
  }

  it("replaces a catalog edit target only once a Settings role selection succeeds", async () => {
    const activate = vi.fn(async (_id: string) => {}).mockRejectedValueOnce(new Error("Activation failed"));
    const { name, typeName, select, save, refresh } = await mountEditor(char1, activate, undefined, char2.id);
    expect(name().value).toBe(char2.name); // catalog Edit opens a non-active role
    await refresh({ ...char1, persona: "Background refresh" });
    expect(name().value).toBe(char2.name);
    await select(2);
    expect(name().value).toBe(char2.name); // failed activation should not move the editor
    await select(2);
    expect(name().value).toBe(char3.name);
    await refresh({ ...char1, persona: "Another refresh" });
    expect(name().value).toBe(char3.name);

    await typeName("Edited explicitly selected role");
    await act(async () => { await save(); });
    expect(mockUpdateCharacter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: char3.id, name: "Edited explicitly selected role",
    }));
  });

  it("stays on a role created in Settings after opening another role from the catalog", async () => {
    const activate = vi.fn(async (_id: string) => {});
    const { name, typeName, save } = await mountEditor(char1, activate, undefined, char2.id);
    expect(name().value).toBe(char2.name);
    const add = [...container.querySelectorAll("button")].find(button => button.textContent === "settings.persona.list.new")!;
    expect(add).toBeDefined();
    await act(async () => add.click());
    expect(mockCreateCharacter).toHaveBeenCalledOnce();
    expect(activate).toHaveBeenCalledExactlyOnceWith(mockCreateCharacter.mock.calls[0][0].id);
    expect(name().value).toBe("New Character");
    await typeName("Created and edited");
    await act(async () => { await save(); });
    expect(name().value).toBe("Created and edited");
  });

  it("does not let an earlier pending activation consume a newer catalog edit target", async () => {
    const activation = deferred<void>();
    const activate = vi.fn(() => activation.promise);
    const { name, request, select } = await mountEditor(char1, activate, undefined, char2.id);
    expect(name().value).toBe(char2.name);
    await select(0); // IPC still pending
    await request(char3.id);
    expect(name().value).toBe(char3.name);
    await act(async () => activation.resolve());
    expect(name().value).toBe(char3.name);
  });

  async function importCard() {
    const json = JSON.stringify({ name: "Test Card", description: "A test character" });
    const file = new File([json], "test.json");
    // jsdom's File does not implement text().
    Object.defineProperty(file, "text", { value: async () => json });
    const picker = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementationOnce(function (this: HTMLInputElement) {
      Object.defineProperty(this, "files", { value: [file] });
      this.dispatchEvent(new Event("change"));
    });
    try {
      const button = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "settings.persona.list.import")!;
      await act(async () => button.click());
    } finally {
      picker.mockRestore();
    }
  }

  it("keeps a saved card and shows activation failure until retry without a second import", async () => {
    const activate = vi.fn(async (_id: string) => {}).mockRejectedValueOnce(new Error("activation failed"));
    const { name, select } = await mountEditor(char1, activate);
    await importCard();
    expect(mockCreateCharacter).toHaveBeenCalledOnce();
    const card = mockCreateCharacter.mock.calls[0][0];
    expect(card.name).toBe("Test Card");
    expect(activate).toHaveBeenCalledWith(card.id);
    expect(name().value).toBe(char1.name);
    expect(container.textContent).toContain("settings.persona.status.imported");
    expect(container.textContent).toContain("settings.errors.character_activate");

    await select(2);
    expect(activate).toHaveBeenCalledTimes(2);
    expect(activate).toHaveBeenLastCalledWith(card.id);
    expect(mockCreateCharacter).toHaveBeenCalledOnce();
    expect(name().value).toBe(card.name);
    await vi.waitFor(() => expect(container.textContent).not.toContain("settings.errors.character_activate"));
  });

  it("does not let an earlier import timeout dismiss a newer activation failure", async () => {
    const activate = vi.fn(async (_id: string) => {});
    const { name, select } = await mountEditor(char1, activate);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await importCard();
      expect(name().value).toBe("Test Card");
      expect(container.textContent).toContain("settings.persona.status.imported");
      activate.mockRejectedValueOnce(new Error("activation failed"));
      await select(1);
      expect(container.textContent).toContain("settings.errors.character_activate");
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    } finally {
      vi.useRealTimers();
    }
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)); });
    expect(container.textContent).toContain("settings.errors.character_activate");
    expect(name().value).toBe("Test Card");
  });

  it.each([
    { saved: true, status: "settings.persona.status.imported", duration: 3000 },
    { saved: false, status: "settings.persona.status.import_failed", duration: 5000 },
  ])("only activates saved cards and expires the $status notice", async ({ saved, status, duration }) => {
    const activate = vi.fn(async (_id: string) => {});
    const { name } = await mountEditor(char1, activate);
    if (!saved) mockCreateCharacter.mockRejectedValueOnce(new Error("write failed"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await importCard();
      expect(mockCreateCharacter).toHaveBeenCalledOnce();
      expect(activate).toHaveBeenCalledTimes(saved ? 1 : 0);
      expect(name().value).toBe(saved ? "Test Card" : char1.name);
      await act(async () => { await vi.advanceTimersByTimeAsync(duration - 1); });
      expect(container.textContent).toContain(status);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(container.textContent).not.toContain(status));
  });

  it("does not resurrect a reverted draft after two round trips or publish it as saved", async () => {
    const { name, typeName, select, save, publish } = await mountEditor();
    await typeName("Unsaved");
    await select(1);
    await select(0);
    expect(name().value).toBe("Unsaved");
    await typeName(char1.name);
    await select(1);
    await select(0);
    expect(name().value).toBe(char1.name);
    await act(async () => { expect((await save()).characterDirty).toBe(false); });
    expect(mockUpdateCharacter).not.toHaveBeenCalled();
    expect(publish.mock.calls.every(([list]) => list[0].name === char1.name)).toBe(true);
  });

  it.each(["Newer edit", char1.name])("keeps %s typed during save for the next save", async next => {
    const { name, typeName, save, publish } = await mountEditor();
    let finish!: () => void;
    mockUpdateCharacter.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    await typeName("Submitted");
    let saving!: ReturnType<typeof save>;
    await act(async () => { saving = save(); });
    expect(mockUpdateCharacter).toHaveBeenCalledWith(expect.objectContaining({ name: "Submitted" }));
    await typeName(next);
    await act(async () => {
      finish();
      expect((await saving).changedCharacter?.name).toBe("Submitted");
    });
    expect(publish.mock.lastCall![0][0].name).toBe("Submitted");
    expect(name().value).toBe(next);
    await act(async () => { await save(); });
    expect(mockUpdateCharacter).toHaveBeenNthCalledWith(2, expect.objectContaining({ id: char1.id, name: next }));
  });

  it("retains edits made during avatar removal without publishing the unsaved name", async () => {
    const { name, typeName, save, publish } = await mountEditor({
      ...char1, avatar_path: "character-instance-resource://char-1/avatar.png",
    });
    let finish!: () => void;
    mockUpdateCharacter.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const remove = Array.from(container.querySelectorAll("button")).find(
      button => button.textContent === "settings.persona.edit.avatar_remove",
    )!;
    await act(async () => remove.click());
    await typeName("After remove");
    await act(async () => finish());
    expect(name().value).toBe("After remove");
    expect(publish.mock.lastCall![0][0]).toMatchObject({ name: char1.name, avatar_path: null });
    await act(async () => { await save(); });
    expect(mockUpdateCharacter).toHaveBeenNthCalledWith(2, expect.objectContaining({
      id: char1.id, name: "After remove",
    }));
    expect(mockUpdateCharacter.mock.calls[1][0]).not.toHaveProperty("avatar_path");
    expect(publish.mock.lastCall![0][0]).toMatchObject({ name: "After remove", avatar_path: null });
  });

  it("keeps untouched fields from the latest catalog when saving a name", async () => {
    const { name, typeName, refresh, save, publish } = await mountEditor();
    await typeName("Local name");
    const current = { ...char1, user_nickname: "New nickname", persona: "New persona", runtime_profile_json: '{"proactive_enabled":false}' };
    await refresh(current);
    expect(name().value).toBe("Local name");
    const persona = container.querySelector<HTMLTextAreaElement>('textarea[placeholder="settings.persona.edit.persona_placeholder"]')!;
    expect(persona.value).toBe(current.persona);
    await act(async () => { await save(); });
    const request = mockUpdateCharacter.mock.calls[0][0];
    expect(request).toMatchObject({ name: "Local name", persona: current.persona, user_nickname: current.user_nickname });
    expect(request).not.toHaveProperty("runtime_profile_json");
    expect(request).not.toHaveProperty("avatar_path");
    expect(publish.mock.lastCall![0][0]).toMatchObject({ name: "Local name", runtime_profile_json: current.runtime_profile_json });
  });

  it("does not republish an older startup catalog after an external refresh or unmount", async () => {
    const pending = deferred<CharacterRecord[]>();
    vi.mocked(listCharacters).mockReturnValueOnce(pending.promise);
    const publish = vi.fn();
    const render = (characters: CharacterRecord[]) => act(async () => {
      root.render(createElement(CharacterManager, {
        characters, activeCharacterId: char1.id, onCharactersChanged: publish,
        onActivateCharacter: vi.fn(async () => {}), onCharacterRuntimeChange: vi.fn(async () => {}),
        responseLanguage: "", onResponseLanguageChange: vi.fn(),
        userLanguage: "", onUserLanguageChange: vi.fn(),
      }));
    });
    await render([char1]);
    await render([{ ...char1, name: "Refreshed" }]);
    await act(async () => pending.resolve([char1, char2]));
    expect(publish).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLInputElement>('input[placeholder="settings.persona.edit.name_placeholder"]')?.value).toBe("Refreshed");
    await act(async () => root.render(null));
    const late = deferred<CharacterRecord[]>();
    vi.mocked(listCharacters).mockReturnValueOnce(late.promise);
    await render([char1]);
    await act(async () => root.render(null));
    await act(async () => late.resolve([char1]));
    expect(publish).not.toHaveBeenCalled();
  });

  it("merges a committed edit into the latest catalog while a different field is still being edited", async () => {
    const { typeName, refresh, save, publish } = await mountEditor();
    const pending = deferred<void>();
    mockUpdateCharacter.mockReturnValueOnce(pending.promise);
    await typeName("Submitted");
    let saving!: ReturnType<typeof save>;
    await act(async () => { saving = save(); });
    const nickname = container.querySelector<HTMLInputElement>('input[placeholder="settings.persona.edit.nickname_placeholder"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(nickname, "Edited later");
      nickname.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const updated = { ...char1, avatar_path: "new.png", runtime_profile_json: '{"response_language":"中文"}' };
    await refresh(updated);
    await act(async () => { pending.resolve(); await saving; });
    expect(publish.mock.lastCall![0][0]).toMatchObject({ ...updated, name: "Submitted", updated_at: expect.any(Number) });
    await refresh({ ...updated, name: "New external name" });
    await act(async () => { await save(); });
    expect(mockUpdateCharacter.mock.lastCall![0]).toMatchObject({ name: "New external name", user_nickname: "Edited later" });
  });

  it("binds a delayed avatar read to its original character and the latest saved text", async () => {
    const { refresh, select, name } = await mountEditor();
    const pending = deferred<ArrayBuffer>();
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [{ arrayBuffer: () => pending.promise }] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await refresh({ ...char1, name: "New name", persona: "New persona" });
    await select(1);
    await act(async () => pending.resolve(new Uint8Array([1, 2, 3]).buffer));
    expect(mockUpdateCharacterWithAvatar).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: char1.id, name: "New name", persona: "New persona",
    }), new Uint8Array([1, 2, 3]));
    expect(name().value).toBe(char2.name);
  });

  it.each(["read", "save"])("ignores a delayed proactive %s after switching characters", async operation => {
    const pending = deferred<boolean>();
    if (operation === "read") vi.mocked(getProactiveEnabled).mockReturnValueOnce(pending.promise);
    const save = vi.fn(async () => { await pending.promise; });
    const { select } = await mountEditor(char1, undefined, save);
    const toggle = () => container.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
    if (operation === "save") {
      await act(async () => toggle().click());
      expect(save).toHaveBeenCalledWith({ proactiveEnabled: false });
    }
    await select(1);
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    await act(async () => pending.resolve(false));
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
  });

  it("serializes an immediate global save behind avatar removal on the original character", async () => {
    const { name, typeName, select, save, publish } = await mountEditor({
      ...char1, avatar_path: "character-instance-resource://char-1/avatar.png",
    });
    let finish!: () => void;
    mockUpdateCharacter.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    await typeName("Draft before remove");
    const remove = Array.from(container.querySelectorAll("button")).find(
      button => button.textContent === "settings.persona.edit.avatar_remove",
    )!;
    await act(async () => remove.click());
    expect(mockUpdateCharacter).toHaveBeenCalledWith(expect.objectContaining({ name: char1.name, avatar_path: null }));
    let saving!: ReturnType<typeof save>;
    await act(async () => { saving = save(); });
    expect(mockUpdateCharacter).toHaveBeenCalledTimes(1);
    await select(1);
    await typeName("B draft");
    await act(async () => { finish(); await saving; });
    expect(mockUpdateCharacter).toHaveBeenCalledTimes(2);
    expect(mockUpdateCharacter).toHaveBeenNthCalledWith(2, expect.objectContaining({
      id: char1.id, name: "Draft before remove",
    }));
    expect(mockUpdateCharacter.mock.calls[1][0]).not.toHaveProperty("avatar_path");
    expect(publish.mock.lastCall![0][0].avatar_path).toBeNull();
    expect(name().value).toBe("B draft");
    expect(publish.mock.lastCall![0][1].name).toBe(char2.name);
    await select(0);
    expect(name().value).toBe("Draft before remove");
  });

  it("retains failed draft when one write fails in multi-character edits and allows retry", async () => {
    const managerRef = createRef<CharacterManagerRef>();

    await act(async () => {
      root.render(
        createElement(CharacterManager as any, {
          ref: managerRef,
          characters: [char1, char2, char3],
          activeCharacterId: "char-1",
          characterToEditId: "char-2",
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // 1. Edit char-2's name (dirty draft in char-2)
    const nameInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="settings.persona.edit.name_placeholder"]',
    );
    expect(nameInput).not.toBeNull();
    await act(async () => {
      if (nameInput) {
        const nativeSetter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          "value",
        )?.set;
        nativeSetter?.call(nameInput, "Char 2 Draft Edited");
        nameInput.dispatchEvent(new Event("input", { bubbles: true }));
        nameInput.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });

    // 2. Switch editor to char-3 (storing char-2 in characterDraftsRef)
    await act(async () => {
      root.render(
        createElement(CharacterManager as any, {
          ref: managerRef,
          characters: [char1, char2, char3],
          activeCharacterId: "char-1",
          characterToEditId: "char-3",
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // Edit char-3's persona (now both char-2 and char-3 have dirty drafts)
    const personaTextarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[placeholder="settings.persona.edit.persona_placeholder"]',
    );
    expect(personaTextarea).not.toBeNull();
    await act(async () => {
      if (personaTextarea) {
        const nativeSetter = Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype,
          "value",
        )?.set;
        nativeSetter?.call(personaTextarea, "Char 3 Persona Draft");
        personaTextarea.dispatchEvent(new Event("input", { bubbles: true }));
        personaTextarea.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });

    // 3. Setup mock: char-2 update fails, char-3 update succeeds
    mockUpdateCharacter.mockImplementation(async (c: CharacterRecord) => {
      if (c.id === "char-2") {
        throw new Error("Disk error writing char-2");
      }
      return c;
    });

    // Call saveDraft()
    let saveResult1: any;
    await act(async () => {
      saveResult1 = await managerRef.current?.saveDraft();
    });

    // Verify char-2 failed, char-3 succeeded
    expect(saveResult1.failedDraftIds).toContain("char-2");
    expect(saveResult1.errors?.length).toBeGreaterThan(0);
    // Draft for char-2 MUST still be retained (characterDirty true)
    expect(saveResult1.characterDirty).toBe(true);

    // 4. Next attempt: char-2 update now succeeds
    mockUpdateCharacter.mockImplementation(async (c: CharacterRecord) => c);

    let saveResult2: any;
    await act(async () => {
      saveResult2 = await managerRef.current?.saveDraft();
    });

    // char-2 was retried and now succeeded!
    expect(saveResult2.failedDraftIds?.length ?? 0).toBe(0);
    expect(saveResult2.errors?.length ?? 0).toBe(0);
    // Char 2's edited name was persisted
    expect(mockUpdateCharacter).toHaveBeenCalledWith(
      expect.objectContaining({ id: "char-2", name: "Char 2 Draft Edited" }),
    );
  });

  it("external characters prop refresh does NOT overwrite currently edited fields", async () => {
    const managerRef = createRef<CharacterManagerRef>();

    await act(async () => {
      root.render(
        createElement(CharacterManager as any, {
          ref: managerRef,
          characters: [char1, char2],
          activeCharacterId: "char-1",
          characterToEditId: "char-1",
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // User is editing char-1's name
    const nameInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="settings.persona.edit.name_placeholder"]',
    );
    expect(nameInput).not.toBeNull();
    await act(async () => {
      if (nameInput) {
        const nativeSetter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          "value",
        )?.set;
        nativeSetter?.call(nameInput, "Char 1 Local In-Progress Typing");
        nameInput.dispatchEvent(new Event("input", { bubbles: true }));
        nameInput.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });

    expect(nameInput?.value).toBe("Char 1 Local In-Progress Typing");

    // External characters update arrives from network or external event with stale name
    const staleExternalCharacters: CharacterRecord[] = [
      { ...char1, name: "Stale Remote Name" },
      char2,
    ];

    await act(async () => {
      root.render(
        createElement(CharacterManager as any, {
          ref: managerRef,
          characters: staleExternalCharacters,
          activeCharacterId: "char-1",
          characterToEditId: "char-1",
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // CRITICAL: The input field must retain the user's local edits and NOT be overwritten!
    const updatedInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="settings.persona.edit.name_placeholder"]',
    );
    expect(updatedInput?.value).toBe("Char 1 Local In-Progress Typing");
  });

  it("admits only one deletion and one replacement when the final character is confirmed twice", async () => {
    vi.mocked(listCharacters).mockResolvedValueOnce([char1]);
    const deleteResult = deferred<undefined>();
    const createResult = deferred<void>();
    mockDeleteCharacter.mockReturnValue(deleteResult.promise);
    mockCreateCharacter.mockReturnValue(createResult.promise);
    const activate = vi.fn(async () => undefined);
    const publish = vi.fn();
    await act(async () => root.render(createElement(CharacterManager as any, {
      characters: [char1], activeCharacterId: char1.id,
      onActivateCharacter: activate, onCharactersChanged: publish,
    })));
    const row = container.querySelector(".group.relative")!;
    const trigger = row.querySelector<HTMLElement>(".cursor-pointer")!;
    await act(async () => trigger.click());
    const confirm = [...row.querySelectorAll("button")].find(
      button => button.textContent === "settings.persona.list.delete",
    )!;
    expect(confirm).toBeDefined();
    await act(async () => { confirm.click(); confirm.click(); });
    // A second click in the same tick must be ignored before React paints disabled.
    expect(mockDeleteCharacter).toHaveBeenCalledTimes(1);
    expect(confirm.disabled).toBe(true);
    await act(async () => deleteResult.resolve(undefined));
    expect(mockCreateCharacter).toHaveBeenCalledTimes(1);
    await act(async () => createResult.resolve());
    expect(activate).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[publish.mock.calls.length - 1]?.[0]).toHaveLength(1);
  });

  it("exposes character deletion as a separate labelled native button", async () => {
    vi.mocked(listCharacters).mockResolvedValueOnce([char1]);
    const activate = vi.fn(async () => undefined);
    await act(async () => root.render(createElement(CharacterManager as any, {
      characters: [char1], activeCharacterId: char1.id, onActivateCharacter: activate,
    })));
    const row = container.querySelector(".group.relative")!;
    const trigger = row.querySelector<HTMLElement>(".cursor-pointer")!;
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger.getAttribute("aria-label")).toBeTruthy();
    expect(trigger.parentElement?.closest("button")).toBeNull();
    trigger.focus();
    await act(async () => trigger.click());
    expect(activate).not.toHaveBeenCalled();
    expect(row.textContent).toContain("settings.persona.list.delete_confirm");
    expect(document.activeElement?.getAttribute("title")).toBe("common.actions.cancel");
  });

  it("editing current character, deleting it, then global save does NOT re-add deleted draft or call updateCharacter", async () => {
    const managerRef = createRef<CharacterManagerRef>();
    const onActivateCharacter = vi.fn(async () => undefined);

    // 1. Render CharacterManager with char1, char2
    await act(async () => {
      root.render(
        createElement(CharacterManager as any, {
          ref: managerRef,
          characters: [char1, char2],
          activeCharacterId: "char-1",
          characterToEditId: "char-1",
          onActivateCharacter,
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // 2. Edit char-1's name (dirty draft for currently edited character)
    const nameInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="settings.persona.edit.name_placeholder"]',
    );
    expect(nameInput).not.toBeNull();
    await act(async () => {
      if (nameInput) {
        const nativeSetter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          "value",
        )?.set;
        nativeSetter?.call(nameInput, "Char 1 Dirty Draft");
        nameInput.dispatchEvent(new Event("input", { bubbles: true }));
        nameInput.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    expect(nameInput?.value).toBe("Char 1 Dirty Draft");

    // 3. Delete currently edited character (char-1)
    const rows = container.querySelectorAll(".group.relative");
    expect(rows.length).toBeGreaterThanOrEqual(2);
    // Find delete icon trigger in char-1's row
    const deleteIcon = rows[0]?.querySelector(".cursor-pointer");
    expect(deleteIcon).not.toBeNull();

    await act(async () => {
      deleteIcon?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    // Find confirm delete button in overlay
    const confirmDeleteBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("settings.persona.list.delete"),
    );
    expect(confirmDeleteBtn).not.toBeNull();

    await act(async () => {
      confirmDeleteBtn?.click();
    });

    // Verify deleteCharacter was called for char-1
    expect(mockDeleteCharacter).toHaveBeenCalledWith("char-1");
    // Verify onActivateCharacter switched to remaining char-2
    expect(onActivateCharacter).toHaveBeenCalledWith("char-2");

    // 4. Perform Global Save (saveDraft)
    mockUpdateCharacter.mockReset();
    let saveResult: any;
    await act(async () => {
      saveResult = await managerRef.current?.saveDraft();
    });

    // CRITICAL: char-1 was deleted, so updateCharacter must NEVER be called for char-1
    expect(mockUpdateCharacter).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: "char-1" }),
    );
    expect(saveResult.characterDirty).toBe(false);
    expect(saveResult.failedDraftIds?.length ?? 0).toBe(0);
    expect(saveResult.errors?.length ?? 0).toBe(0);
  });

  it("shows activation failures in the settings surface instead of only logging them", async () => {
    const onActivateCharacter = vi.fn(async () => {
      throw new Error("activation failed");
    });

    await act(async () => {
      root.render(
        createElement(CharacterManager as any, {
          characters: [char1, char2],
          activeCharacterId: "char-1",
          characterToEditId: "char-1",
          onActivateCharacter,
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    const rows = container.querySelectorAll(".group.relative");
    const secondCharacterButton = rows[1]?.querySelector("button");
    expect(secondCharacterButton).not.toBeNull();

    await act(async () => {
      secondCharacterButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    expect(container.textContent).toContain("settings.errors.character_activate");
  });

  it("editing fields then clicking current character retains draft and allows global save and cancel", async () => {
    const managerRef = createRef<CharacterManagerRef>();
    const onActivateCharacter = vi.fn(async () => undefined);

    await act(async () => {
      root.render(
        createElement(CharacterManager as any, {
          ref: managerRef,
          characters: [char1, char2],
          activeCharacterId: "char-1",
          characterToEditId: "char-1",
          onActivateCharacter,
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
    });

    // 1. Edit char-1's name and persona
    const nameInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="settings.persona.edit.name_placeholder"]',
    );
    expect(nameInput).not.toBeNull();
    await act(async () => {
      if (nameInput) {
        const nativeSetter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          "value",
        )?.set;
        nativeSetter?.call(nameInput, "Char 1 Reclick Draft");
        nameInput.dispatchEvent(new Event("input", { bubbles: true }));
        nameInput.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });

    const personaInput = container.querySelector<HTMLTextAreaElement>(
      'textarea[placeholder="settings.persona.edit.persona_placeholder"]',
    );
    expect(personaInput).not.toBeNull();
    await act(async () => {
      if (personaInput) {
        const nativeSetter = Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype,
          "value",
        )?.set;
        nativeSetter?.call(personaInput, "Char 1 Reclick Persona");
        personaInput.dispatchEvent(new Event("input", { bubbles: true }));
        personaInput.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });

    expect(nameInput?.value).toBe("Char 1 Reclick Draft");
    expect(personaInput?.value).toBe("Char 1 Reclick Persona");

    // 2. Click on the same character (char-1) again in the list
    const rows = container.querySelectorAll(".group.relative");
    const char1Button = rows[0]?.querySelector("button");
    expect(char1Button).not.toBeNull();

    await act(async () => {
      char1Button?.click();
    });

    // Verify onActivateCharacter was invoked for char-1
    expect(onActivateCharacter).toHaveBeenCalledWith("char-1");

    // 3. Verify inputs still retain edited values (NOT discarded or overwritten by baseline)
    const recheckedNameInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="settings.persona.edit.name_placeholder"]',
    );
    const recheckedPersonaInput = container.querySelector<HTMLTextAreaElement>(
      'textarea[placeholder="settings.persona.edit.persona_placeholder"]',
    );
    expect(recheckedNameInput?.value).toBe("Char 1 Reclick Draft");
    expect(recheckedPersonaInput?.value).toBe("Char 1 Reclick Persona");

    // Verify the character list item was updated with the draft name
    expect(rows[0]?.textContent).toContain("Char 1 Reclick Draft");

    // 4. Verify Global Save successfully persists the draft
    mockUpdateCharacter.mockReset();
    mockUpdateCharacter.mockImplementation(async (c: CharacterRecord) => c);

    let saveResult: any;
    await act(async () => {
      saveResult = await managerRef.current?.saveDraft();
    });

    expect(saveResult.hasChanges).toBe(true);
    expect(saveResult.characterDirty).toBe(true);
    expect(mockUpdateCharacter).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "char-1",
        name: "Char 1 Reclick Draft",
        persona: "Char 1 Reclick Persona",
      }),
    );

    // 5. Test Cancel (resetDraft) after another edit on the same character
    await act(async () => {
      if (recheckedNameInput) {
        const nativeSetter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          "value",
        )?.set;
        nativeSetter?.call(recheckedNameInput, "Char 1 Transient Edit");
        recheckedNameInput.dispatchEvent(new Event("input", { bubbles: true }));
        recheckedNameInput.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });

    // Re-click same character again
    await act(async () => {
      char1Button?.click();
    });

    expect(recheckedNameInput?.value).toBe("Char 1 Transient Edit");

    // Cancel / reset draft
    await act(async () => {
      managerRef.current?.resetDraft();
    });

    // Verify it cleanly restores back to the last committed state ("Char 1 Reclick Draft")
    const restoredNameInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="settings.persona.edit.name_placeholder"]',
    );
    expect(restoredNameInput?.value).toBe("Char 1 Reclick Draft");
  });
});
