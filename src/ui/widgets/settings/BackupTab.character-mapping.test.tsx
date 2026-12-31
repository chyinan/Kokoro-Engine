// @vitest-environment jsdom
// pattern: Imperative Shell

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ImportOptions, ImportPreview } from "@/lib/kokoro-bridge";
import { open } from "@tauri-apps/plugin-dialog";
import { exportData, importData, listCharacters, previewImport } from "@/lib/kokoro-bridge";
import { BackupTab } from "./BackupTab";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** `t` keeps interpolation visible so assertions can see which target is selected. */
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number; name?: string; memories?: number; conversations?: number }) => {
      if (options?.name !== undefined) return `${key}:${options.name}`;
      return key;
    },
    i18n: { language: "en", resolvedLanguage: "en", changeLanguage: vi.fn() },
  } as any),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(async () => "/tmp/backup.kokoro"),
  save: vi.fn(async () => "/tmp/out.kokoro"),
}));

vi.mock("@/lib/legacy-character-migration", () => ({
  migrateLegacyCharactersToSqlite: vi.fn(async () => undefined),
}));

const previewWithCharacters: ImportPreview = {
  manifest: { version: "2", created_at: "2026-09-18T00:00:00Z", app_version: "0.4.0", includes_character_resources: false },
  has_database: true,
  has_configs: false,
  config_files: [],
  stats: { memories: 4, conversations: 2, messages: 9, configs: 0 },
  characters: [
    { id: "remote-kokoro", name: "Kokoro", memory_count: 3, conversation_count: 1 },
    { id: "remote-pico", name: "Pico", memory_count: 1, conversation_count: 1 },
  ],
};

vi.mock("@/lib/kokoro-bridge", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    previewImport: vi.fn(async () => previewWithCharacters),
    exportData: vi.fn(async () => ({ size_bytes: 10, stats: { memories: 0, conversations: 0, configs: 0 } })),
    listCharacters: vi.fn(async () => [
      { id: "local-kokoro", name: "Kokoro" },
      { id: "local-alice", name: "Alice" },
    ]),
    importData: vi.fn(async () => ({
      imported_memories: 4,
      imported_conversations: 2,
      imported_configs: 0,
      imported_characters: 1,
      merged_characters: 1,
    })),
    getAutoBackupConfig: vi.fn(async () => ({ enabled: false, backup_dir: "", interval_days: 1, auto_cleanup: false, keep_days: 30 })),
    getKokoroErrorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  };
});

let container: HTMLDivElement;
let root: Root;

function click(element: Element) {
  element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

function byText(selector: string, text: string): Element[] {
  return Array.from(document.querySelectorAll(selector)).filter(element =>
    element.textContent?.includes(text),
  );
}

/** Opens the select whose trigger currently shows `triggerText`. */
async function openSelect(triggerText: string) {
  const trigger = byText("button", triggerText)[0];
  expect(trigger, `no select trigger showing ${triggerText}`).toBeDefined();
  await act(async () => { click(trigger); });
  return trigger;
}

/** Picks an option in the currently open dropdown (it renders through a portal). */
async function chooseOption(optionText: string) {
  const option = byText("#select-portal-root div", optionText)
    .filter(element => element.children.length <= 1)
    .pop();
  expect(option, `no dropdown option ${optionText}`).toBeDefined();
  await act(async () => { click(option!); });
}

async function renderBackupTab() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(BackupTab, {}));
  });
  await act(async () => {
    click(byText("button", "settings.backup.import_button")[0]);
  });
}

beforeEach(() => {
  vi.mocked(previewImport).mockClear();
  vi.mocked(importData).mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.getElementById("select-portal-root")?.remove();
});

describe("backup preview ownership", () => {
  const pickAgain = () => act(async () => click(byText("button", "settings.backup.import_button")[0]));
  const confirm = () => byText("button", "settings.backup.confirm_import");

  it("keeps the shared export-only switch off by default and forwards both resource choices", async () => {
    await renderBackupTab();
    const choice = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="settings.backup.include_character_resources"]')!;
    const exportButton = byText("button", "settings.backup.export_button")[0];
    const warning = document.getElementById(exportButton.getAttribute("aria-describedby")!);
    expect(warning?.textContent).toBe("settings.backup.provider_credentials_warning");
    expect(warning?.previousElementSibling).toBe(exportButton.parentElement);
    expect(exportButton.parentElement).toBe(choice.closest(".backup-file-content"));
    expect(choice.getAttribute("aria-checked")).toBe("false");
    await act(async () => click(exportButton));
    expect(exportData).toHaveBeenNthCalledWith(1, "/tmp/out.kokoro", { include_character_resources: false });
    await act(async () => choice.click());
    expect(choice.getAttribute("aria-checked")).toBe("true");
    await act(async () => click(exportButton));
    expect(exportData).toHaveBeenNthCalledWith(2, "/tmp/out.kokoro", { include_character_resources: true });
    expect(container.textContent).toContain("settings.backup.provider_credentials_warning");
  });

  it("shows the scope of database replacement only while overwriting history", async () => {
    await renderBackupTab();
    const warning = "settings.backup.overwrite_history_warning";
    expect(container.textContent).toContain(warning);
    await act(async () => click(byText("button", "settings.backup.conflict_skip")[0]));
    expect(container.textContent).not.toContain(warning);
    await act(async () => click(byText("button", "settings.backup.conflict_overwrite")[0]));
    await act(async () => click(byText("label", "settings.backup.option_database")[0].querySelector("input")!));
    expect(container.textContent).not.toContain(warning);
    expect(importData).not.toHaveBeenCalled();
  });

  it("keeps typed retention days inside the range offered by the settings panel", async () => {
    await renderBackupTab();
    const change = vi.fn();
    await act(async () => root.render(<BackupTab
      autoBackupConfig={{ enabled: true, backup_dir: "backups", auto_cleanup: true, interval_days: 1, keep_days: 30 }}
      onAutoBackupConfigChange={change}
    />));
    const days = container.querySelector<HTMLInputElement>('input[type="number"][max="365"]')!;
    for (const [input, expected] of [["1000000000", 365], ["0", 1], ["45", 45]] as const) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(days, input);
        days.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ keep_days: expected }));
    }
  });

  it("keeps the latest preview and its import options paired with the chosen file", async () => {
    let finish!: (preview: ImportPreview) => void;
    vi.mocked(open).mockResolvedValueOnce("first.kokoro").mockResolvedValueOnce("second.kokoro");
    vi.mocked(previewImport)
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({
        ...previewWithCharacters,
        manifest: { ...previewWithCharacters.manifest, app_version: "0.4.6" },
        has_database: false, has_configs: true, config_files: ["pet_config.json"], characters: [],
        stats: { memories: 0, conversations: 0, messages: 0, configs: 0 },
      });
    await renderBackupTab();
    await pickAgain();
    expect(container.textContent).toContain("v0.4.6");
    await act(async () => finish(previewWithCharacters));
    const shown = container.textContent;
    await act(async () => click(confirm()[0]));
    expect(importData).toHaveBeenCalledExactlyOnceWith("second.kokoro", expect.objectContaining({
      import_database: false, import_configs: true, character_merges: [], ignored_characters: [],
    }));
    expect(shown).toContain("v0.4.6");
  });

  it("does not expose confirmation until the selected backup's character plan is ready", async () => {
    let finish!: () => void;
    vi.mocked(listCharacters).mockReturnValueOnce(new Promise(resolve => { finish = () => resolve([]); }));
    await renderBackupTab();
    expect(confirm()).toHaveLength(0);
    await act(async () => finish());
    expect(confirm()).toHaveLength(1);
    expect(byText("button", "settings.backup.character_target_new")).toHaveLength(2);
  });

  it("does not treat a failed character lookup as an empty local library", async () => {
    vi.mocked(listCharacters).mockRejectedValueOnce(new Error("Local characters unavailable"));
    await renderBackupTab();
    expect(container.textContent).toContain("Local characters unavailable");
    expect(confirm()).toHaveLength(0);
    expect(importData).not.toHaveBeenCalled();

    await pickAgain();
    expect(container.textContent).not.toContain("Local characters unavailable");
    expect(confirm()).toHaveLength(1);
    expect(byText("button", "settings.backup.character_target_merge:Kokoro")).toHaveLength(1);
    await act(async () => click(confirm()[0]));
    expect(importData).toHaveBeenCalledExactlyOnceWith("/tmp/backup.kokoro", expect.objectContaining({
      character_merges: [{ imported_id: "remote-kokoro", target_id: "local-kokoro" }],
    }));
  });

  it("keeps an older mapping error out of a newer backup that needs no mapping", async () => {
    let fail!: (error: Error) => void;
    vi.mocked(listCharacters).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    vi.mocked(open).mockResolvedValueOnce("first.kokoro").mockResolvedValueOnce("settings.kokoro");
    vi.mocked(previewImport).mockResolvedValueOnce(previewWithCharacters).mockResolvedValueOnce({
      ...previewWithCharacters,
      has_database: false,
      has_configs: true,
      config_files: ["pet_config.json"],
      characters: [],
    });

    await renderBackupTab();
    const lookups = vi.mocked(listCharacters).mock.calls.length;
    expect(confirm()).toHaveLength(0);
    await pickAgain();
    await act(async () => fail(new Error("Old local characters unavailable")));
    expect(container.textContent).not.toContain("Old local characters unavailable");
    expect(vi.mocked(listCharacters)).toHaveBeenCalledTimes(lookups);
    expect(confirm()).toHaveLength(1);
    await act(async () => click(confirm()[0]));
    expect(importData).toHaveBeenCalledExactlyOnceWith("settings.kokoro", expect.objectContaining({
      import_database: false, import_configs: true, character_merges: [],
    }));
  });

  it("cannot replace a newer mapping with an earlier character lookup", async () => {
    let finish!: () => void;
    vi.mocked(listCharacters).mockReturnValueOnce(new Promise(resolve => { finish = () => resolve([]); }));
    await renderBackupTab();
    await pickAgain();
    await openSelect("settings.backup.character_target_new");
    await chooseOption("settings.backup.character_target_ignore");
    await act(async () => finish());
    await act(async () => click(confirm()[0]));
    expect(vi.mocked(importData).mock.calls[0][1]).toMatchObject({
      character_merges: [{ imported_id: "remote-kokoro", target_id: "local-kokoro" }],
      ignored_characters: ["remote-pico"],
    });
  });

  it("does not revive a pending preview after cancelling the next picker", async () => {
    let finish!: (preview: ImportPreview) => void;
    vi.mocked(open).mockResolvedValueOnce("first.kokoro").mockResolvedValueOnce(null);
    vi.mocked(previewImport).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await renderBackupTab();
    await pickAgain();
    await act(async () => finish(previewWithCharacters));
    expect(confirm()).toHaveLength(0);
    await pickAgain();
    expect(confirm()).toHaveLength(1);
  });

  it("does not report an older preview error on a new selection", async () => {
    let fail!: (error: Error) => void;
    vi.mocked(previewImport).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    await renderBackupTab();
    await pickAgain();
    await act(async () => fail(new Error("Old preview error")));
    expect(container.textContent).not.toContain("Old preview error");
    expect(confirm()).toHaveLength(1);
  });

  it("clears the old confirmation on a new preview error and permits another choice", async () => {
    await renderBackupTab();
    expect(confirm()).toHaveLength(1);
    vi.mocked(previewImport).mockRejectedValueOnce(new Error("Preview unavailable"));
    await pickAgain();
    expect(confirm()).toHaveLength(0);
    expect(container.textContent).toContain("Preview unavailable");
    await pickAgain();
    expect(container.textContent).not.toContain("Preview unavailable");
    expect(confirm()).toHaveLength(1);
  });

  it("blocks reselection during an import and permits retry after failure", async () => {
    let fail!: (error: Error) => void;
    vi.mocked(importData).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    await renderBackupTab();
    await act(async () => click(confirm()[0]));
    const picker = byText("button", "settings.backup.import_button")[0] as HTMLButtonElement;
    expect(picker.disabled).toBe(true);
    await act(async () => fail(new Error("Import failed")));
    expect(picker.disabled).toBe(false);
    expect(container.textContent).toContain("Import failed");
    await act(async () => click(confirm()[0]));
    expect(importData).toHaveBeenCalledTimes(2);
    expect(vi.mocked(importData).mock.calls[1]).toEqual(vi.mocked(importData).mock.calls[0]);
  });
});

describe("backup character mapping UI", () => {
  it.each(["skip", "overwrite"])("restores the original instance on reimport with %s", async strategy => {
    vi.mocked(previewImport).mockResolvedValueOnce({
      ...previewWithCharacters,
      characters: [{ id: "local-kokoro", name: "Kokoro", memory_count: 3, conversation_count: 1 }],
    });
    await renderBackupTab();
    expect(byText("button", "Kokoro")[0]?.textContent).toBe("settings.backup.character_target_existing_id:Kokoro");
    expect(importData).not.toHaveBeenCalled();
    await act(async () => click(byText("button", "settings.backup.conflict_" + strategy)[0]));
    await act(async () => click(byText("button", "settings.backup.confirm_import")[0]));
    expect(importData).toHaveBeenCalledExactlyOnceWith("/tmp/backup.kokoro", expect.objectContaining({
      conflict_strategy: strategy, character_merges: [], ignored_characters: [],
    }));
  });

  it("lets the user override same-ID matches before confirming", async () => {
    vi.mocked(previewImport).mockResolvedValueOnce({
      ...previewWithCharacters,
      characters: [
        { id: "local-kokoro", name: "Former name", memory_count: 3, conversation_count: 1 },
        { id: "local-alice", name: "Alice", memory_count: 1, conversation_count: 1 },
      ],
    });
    await renderBackupTab();
    await openSelect("Alice");
    await chooseOption("settings.backup.character_target_ignore");
    await openSelect("Kokoro");
    await chooseOption("settings.backup.character_target_merge:Alice");
    await act(async () => click(byText("button", "settings.backup.confirm_import")[0]));
    expect(vi.mocked(importData).mock.calls[0][1]).toMatchObject({
      character_merges: [{ imported_id: "local-kokoro", target_id: "local-alice" }],
      ignored_characters: ["local-alice"],
    });
  });

  it("renders the shared dropdown instead of a native select", async () => {
    await renderBackupTab();

    expect(document.querySelectorAll("select")).toHaveLength(0);
    expect(byText("button", "settings.backup.character_target_new")).toHaveLength(1);
    expect(byText("button", "settings.backup.character_target_merge:Kokoro")).toHaveLength(1);
  });

  it("preselects a merge only for the unambiguous same-name match", async () => {
    await renderBackupTab();

    const triggers = byText("button", "settings.backup.character_target");
    expect(triggers.map(trigger => trigger.textContent)).toEqual([
      "settings.backup.character_target_merge:Kokoro",
      "settings.backup.character_target_new",
    ]);
  });

  it.each(["Kokoro", "Renamed Kokoro"])("keeps the original id when the local role is %s", async localName => {
    type LocalCharacter = Awaited<ReturnType<typeof listCharacters>>[number];
    const locals = [
      { id: "remote-kokoro", name: localName },
      { id: "different-kokoro", name: "Kokoro" },
    ] as LocalCharacter[];
    // Check both an unchanged local role and a renamed role whose old name
    // now belongs to another local. Neither should create an implicit merge.
    vi.mocked(listCharacters).mockResolvedValueOnce(localName === "Kokoro" ? locals.slice(0, 1) : locals);
    await renderBackupTab();

    expect(byText("button", "settings.backup.character_target_existing_id")).toHaveLength(1);
    await openSelect("settings.backup.character_target_existing_id");
    expect(byText("#select-portal-root div", "settings.backup.character_target_merge:" + localName)).toHaveLength(0);
    await chooseOption("settings.backup.character_target_existing_id");
    await act(async () => click(byText("button", "settings.backup.conflict_skip")[0]));
    await act(async () => click(byText("button", "settings.backup.confirm_import")[0]));
    expect(importData).toHaveBeenCalledExactlyOnceWith("/tmp/backup.kokoro", expect.objectContaining({
      conflict_strategy: "skip", character_merges: [], ignored_characters: [],
    }));
  });

  it("keeps an explicit merge to a different role available for an existing id", async () => {
    type LocalCharacter = Awaited<ReturnType<typeof listCharacters>>[number];
    vi.mocked(listCharacters).mockResolvedValueOnce([
      { id: "remote-kokoro", name: "Renamed Kokoro" },
      { id: "different-kokoro", name: "Kokoro" },
    ] as LocalCharacter[]);
    await renderBackupTab();
    await openSelect("settings.backup.character_target_existing_id");
    await chooseOption("settings.backup.character_target_merge:Kokoro");
    await act(async () => click(byText("button", "settings.backup.confirm_import")[0]));
    expect(importData).toHaveBeenCalledExactlyOnceWith("/tmp/backup.kokoro", expect.objectContaining({
      character_merges: [{ imported_id: "remote-kokoro", target_id: "different-kokoro" }],
    }));
  });

  it("sends a character_merges payload for the entries the user changed", async () => {
    await renderBackupTab();

    // Route the second backup character into a local character as well.
    await openSelect("settings.backup.character_target_new");
    await chooseOption("settings.backup.character_target_merge:Alice");

    const confirm = byText("button", "settings.backup.confirm_import")[0];
    await act(async () => { click(confirm); });

    expect(importData).toHaveBeenCalledTimes(1);
    const options = vi.mocked(importData).mock.calls[0][1] as ImportOptions;
    expect(options.character_merges).toEqual([
      { imported_id: "remote-kokoro", target_id: "local-kokoro" },
      { imported_id: "remote-pico", target_id: "local-alice" },
    ]);
    expect(options.ignored_characters).toEqual([]);
  });

  it("sends an ignored_characters payload for entries set to ignore", async () => {
    await renderBackupTab();

    expect(byText(".backup-feedback--warning", "settings.backup.character_ignore_warning")).toHaveLength(0);

    await openSelect("settings.backup.character_target_new");
    await chooseOption("settings.backup.character_target_ignore");

    expect(byText(".backup-feedback--warning", "settings.backup.character_ignore_warning")).toHaveLength(1);

    await act(async () => {
      click(byText("button", "settings.backup.confirm_import")[0]);
    });

    const options = vi.mocked(importData).mock.calls[0][1] as ImportOptions;
    expect(options.ignored_characters).toEqual(["remote-pico"]);
    expect(options.character_merges).toEqual([
      { imported_id: "remote-kokoro", target_id: "local-kokoro" },
    ]);
  });

  it("sends no merge when every character stays a new import", async () => {
    await renderBackupTab();

    await openSelect("settings.backup.character_target_merge:Kokoro");
    await chooseOption("settings.backup.character_target_new");

    await act(async () => {
      click(byText("button", "settings.backup.confirm_import")[0]);
    });

    const options = vi.mocked(importData).mock.calls[0][1] as ImportOptions;
    expect(options.character_merges).toEqual([]);
    expect(options.ignored_characters).toEqual([]);
  });
});


describe("legacy Telegram settings result", () => {
  it.each([
    { reason: "existing_bot_config", importDatabase: false },
    { reason: "existing_telegram_config", importDatabase: true },
  ] as const)("explains $reason in the import outcome", async ({ reason, importDatabase }) => {
    vi.mocked(previewImport).mockResolvedValueOnce({
      ...previewWithCharacters,
      has_database: importDatabase,
      has_configs: true,
      config_files: ["telegram_config.json"],
      characters: [],
    });
    vi.mocked(importData).mockResolvedValueOnce({
      imported_memories: 0,
      imported_conversations: 0,
      imported_configs: 0,
      imported_characters: 0,
      merged_characters: 0,
      ignored_characters: 0,
      skipped_memories: 0,
      characters_json: null,
      legacy_telegram_config_skip_reason: reason,
      debug_log: [],
    });

    await renderBackupTab();
    await act(async () => click(byText("button", "settings.backup.conflict_skip")[0]));
    await act(async () => click(byText("button", "settings.backup.confirm_import")[0]));

    expect(importData).toHaveBeenCalledExactlyOnceWith("/tmp/backup.kokoro", expect.objectContaining({
      import_database: importDatabase,
      import_configs: true,
      conflict_strategy: "skip",
    }));
    expect(container.querySelector('[role="status"]')?.textContent)
      .toContain("settings.backup.legacy_telegram_skipped." + reason);
    expect(byText("button", "settings.backup.reload_now")).toHaveLength(importDatabase ? 1 : 0);
  });
});

describe("settings restore native exit", () => {
  it("warns before confirmation and does not schedule a WebView reload after settings install", async () => {
    vi.mocked(previewImport).mockResolvedValueOnce({
      ...previewWithCharacters,
      has_database: false,
      has_configs: true,
      config_files: ["llm_config.json"],
      characters: [],
    });
    vi.mocked(importData).mockResolvedValueOnce({
      imported_memories: 0,
      imported_conversations: 0,
      imported_configs: 1,
      imported_characters: 0,
      merged_characters: 0,
      ignored_characters: 0,
      skipped_memories: 0,
      characters_json: null,
      debug_log: [],
    });
    await renderBackupTab();
    expect(container.textContent).toContain("settings.backup.restore_exit_hint");
    expect(importData).not.toHaveBeenCalled();
    const timer = vi.spyOn(globalThis, "setTimeout");
    try {
      await act(async () => click(byText("button", "settings.backup.confirm_import")[0]));
      expect(importData).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[role="status"]')?.textContent).toContain("settings.backup.restore_exit_completed");
      expect(timer.mock.calls.some(args => args[1] === 1500)).toBe(false);
    } finally {
      timer.mockRestore();
    }
  });
});
