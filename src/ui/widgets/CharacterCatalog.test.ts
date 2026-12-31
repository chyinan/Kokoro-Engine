// @vitest-environment jsdom
// pattern: Imperative Shell

import { emptyCharacterDetails } from "@/features/characters/character-record";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  CharacterCatalog,
  executeCharacterCatalogAction,
  type CharacterCatalogActionDependencies,
} from "./CharacterCatalog";
import type { CharacterCapabilityRecommendations } from "./CharacterRecommendationDialog";
import type { CharacterRecord, CharacterTemplateManifest } from "@/lib/kokoro-bridge";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function recommendations(): CharacterCapabilityRecommendations {
  return {
    vision: true,
    memory: true,
    mcpServers: ["calendar"],
    botPlatforms: ["telegram"],
  };
}

function dependencies(
  overrides: Partial<CharacterCatalogActionDependencies> = {},
): CharacterCatalogActionDependencies {
  return {
    activateCharacter: vi.fn(async () => recommendations()),
    importCharacter: vi.fn(async () => undefined),
    editCharacter: vi.fn(async () => undefined),
    duplicateCharacter: vi.fn(async () => undefined),
    restoreCharacterDefaults: vi.fn(async () => undefined),
    resolveTemplateConflict: vi.fn(async () => undefined),
    ...overrides,
  };
}

function template(version: string, description: string): CharacterTemplateManifest {
  return {
    schema_version: 1,
    engine_version: ">=0.3.1, <0.4.0",
    id: "template-character",
    version,
    name: "Template character",
    description,
    author: "Test",
    license: "MIT",
    locale: "en",
    avatar: null,
    persona: "A template persona",
    greeting: "Hello from the template",
    example_dialogue: null,
    assets: null,
    runtime: null,
    recommendations: null,
  };
}

function renderOpenCatalog(
  character: CharacterRecord | null,
  options: {
    readonly templates?: ReadonlyArray<CharacterTemplateManifest>;
    readonly actions?: CharacterCatalogActionDependencies;
    readonly characters?: ReadonlyArray<CharacterRecord>;
    readonly catalogError?: string | null;
    readonly onRetry?: () => void;
    readonly skipOpen?: boolean;
  } = {},
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => {
    root.render(createElement(CharacterCatalog, {
      characters: options.characters ?? (character === null ? [] : [character]),
      templates: options.templates ?? [],
      activeCharacterId: character?.id ?? "",
      actions: options.actions ?? dependencies(),
      resolveAvatarUrl: (path: string) => path,
      catalogError: options.catalogError,
      onRetry: options.onRetry,
      onRecommendations: () => undefined,
    }));
  });

  if (options.catalogError || options.skipOpen) return { container, root };

  const toggle = container.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]');
  if (toggle === null) throw new Error("character catalog toggle was not rendered");
  act(() => {
    toggle.click();
  });

  return { container, root };
}

describe("main character catalog actions", () => {
  it("shows a catalog load error with a retry action", async () => {
    const retry = vi.fn();
    const { container, root } = renderOpenCatalog(null, {
      catalogError: "catalog unavailable",
      onRetry: retry,
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("catalog unavailable");
    const retryButton = container.querySelector<HTMLButtonElement>('button[type="button"]');
    await act(async () => {
      retryButton?.click();
    });
    expect(retry).toHaveBeenCalledTimes(1);
    root.unmount();
  });

  it("renders structured action failures as readable messages", async () => {
    const { container, root } = renderOpenCatalog({
      ...emptyCharacterDetails,
      id: "broken",
      name: "Broken character",
      persona: "A companion",
      description: "A companion",
      user_nickname: "User",
      source_format: "manual",
      created_at: 1,
      updated_at: 1,
      avatar_path: null,
    }, {
      actions: dependencies({
        activateCharacter: vi.fn(async () => {
          throw { code: "ACTIVATION_FAILED", message: "activation failed" };
        }),
      }),
    });

    const option = container.querySelector<HTMLButtonElement>('[role="option"]');
    await act(async () => {
      option?.click();
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("activation failed");
    root.unmount();
  });

  function switchFixture() {
    let resolve!: (outcome: null) => void;
    let reject!: (error: Error) => void;
    const activation = new Promise<null>((ok, fail) => { resolve = ok; reject = fail; });
    const activateCharacter = vi.fn(async (_id: string) => null).mockReturnValueOnce(activation);
    const alice: CharacterRecord = {
      ...emptyCharacterDetails,
      id: "alice", name: "Alice", persona: "A companion", user_nickname: "User",
      source_format: "manual", created_at: 1, updated_at: 1, avatar_path: null,
    };
    const { container, root } = renderOpenCatalog(alice, {
      characters: [alice, { ...alice, id: "bob", name: "Bob" }],
      actions: dependencies({ activateCharacter }),
    });
    const toggle = container.querySelector<HTMLButtonElement>('[aria-haspopup="listbox"]')!;
    const bob = () => container.querySelectorAll<HTMLButtonElement>('[role="option"]')[1]!;
    act(() => bob().click());
    expect(activateCharacter).toHaveBeenCalledWith("bob");
    expect(bob().disabled).toBe(true);
    return { container, root, toggle, bob, resolve, reject, activateCharacter };
  }

  it("shows a delayed switch failure outside the closed picker and clears it on retry", async () => {
    const { container, root, toggle, bob, reject, activateCharacter } = switchFixture();
    try {
      act(() => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      await act(async () => reject(new Error("Switch failed")));
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(toggle.textContent).toContain("Alice");
      expect(toggle.parentElement?.querySelector(':scope > [role="alert"]')?.textContent ?? "").toContain("Switch failed");
      act(() => toggle.click());
      expect(bob().disabled).toBe(false);
      await act(async () => bob().click());
      expect(activateCharacter).toHaveBeenCalledTimes(2);
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it("does not let a pending selection close a reopened picker", async () => {
    const { container, root, toggle, bob, resolve, activateCharacter } = switchFixture();
    try {
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="characterCatalog.close"]')!.click());
      act(() => toggle.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(bob().disabled).toBe(true);
      await act(async () => resolve(null));
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(bob().disabled).toBe(false);
      expect(activateCharacter).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it("respects a deliberate dismissal after a switch error was already shown", async () => {
    const { container, root, toggle, reject } = switchFixture();
    try {
      await act(async () => reject(new Error("Switch failed")));
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("Switch failed");
      act(() => toggle.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      // The outgoing animated section can remain mounted during its exit.
      expect(toggle.parentElement?.querySelector(':scope > [role="alert"]')).toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it("shows import failures even when the catalog starts empty", async () => {
    const { container, root } = renderOpenCatalog(null, {
      skipOpen: true,
      actions: dependencies({
        importCharacter: vi.fn(async () => {
          throw { code: "IMPORT_FAILED", message: "import failed" };
        }),
      }),
    });

    const importButton = container.querySelector<HTMLButtonElement>("button");
    await act(async () => {
      importButton?.click();
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent ?? "").toContain("import failed");
    root.unmount();
  });

  it("shows only the newest version of a template", () => {
    const { container, root } = renderOpenCatalog({
      ...emptyCharacterDetails,
      id: "template-instance",
      name: "Template character",
      persona: "A companion",
      user_nickname: "User",
      source_format: "template",
      created_at: 1,
      updated_at: 1,
      template_id: "template-character",
      template_version: "1.2.0",
      avatar_path: null,
    }, {
      templates: [
        template("1.2.0", "Old template version"),
        template("1.10.0", "Newest template version"),
      ],
    });

    expect(container.querySelectorAll("article")).toHaveLength(1);
    expect(container.textContent).toContain("Newest template version");
    expect(container.textContent).not.toContain("Old template version");
    root.unmount();
  });

  it("does not render template-only entries before they are provisioned as characters", () => {
    const { container, root } = renderOpenCatalog(null, {
      templates: [template("1.0.0", "Template-only character")],
      skipOpen: true,
    });

    expect(container.querySelectorAll("article")).toHaveLength(0);
    root.unmount();
  });

  it("keeps template actions for every instance of the same template", () => {
    const instance = (id: string): CharacterRecord => ({
      ...emptyCharacterDetails,
      id,
      name: id,
      persona: "A companion",
      description: "A companion",
      user_nickname: "User",
      source_format: "template",
      created_at: 1,
      updated_at: 1,
      template_id: "template-character",
      template_version: "1.0.0",
      avatar_path: null,
    });
    const rendered = renderOpenCatalog(null, {
      characters: [instance("one"), instance("two")],
      templates: [template("1.0.0", "Current template")],
    });
    expect(rendered.container.querySelectorAll('button[aria-label="characterCatalog.restoreDefault"]')).toHaveLength(2);
    rendered.root.unmount();
  });

  it.each([
    ["1.2.0-rc.1", "1.2.0-RC.2", false],
    ["1.2.0-RC.2", "1.2.0-rc.1", true],
  ] as const)("offers an update from %s to %s only when its precedence is higher", (current, installed, hasUpdate) => {
    const { container, root } = renderOpenCatalog({
      ...emptyCharacterDetails,
      id: "template-instance",
      name: "Template instance",
      persona: "A companion",
      user_nickname: "User",
      source_format: "template",
      created_at: 1,
      updated_at: 1,
      template_id: "template-character",
      template_version: current,
      avatar_path: null,
    }, {
      templates: [template(current, "Current template"), template(installed, "Other template")],
    });
    try {
      expect(Boolean(container.querySelector('button[aria-label="characterCatalog.resolveConflict"]'))).toBe(hasUpdate);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it("does not offer conflict resolution when the instance is already current", () => {
    const { container, root } = renderOpenCatalog({
      ...emptyCharacterDetails,
      id: "template-instance",
      name: "Template instance",
      persona: "A companion",
      description: "A companion",
      user_nickname: "User",
      source_format: "template",
      created_at: 1,
      updated_at: 1,
      template_id: "template-character",
      template_version: "1.0.0",
      avatar_path: null,
    }, {
      templates: [template("1.0.0", "Current template")],
    });

    expect(container.querySelector('button[aria-label="characterCatalog.resolveConflict"]')).toBeNull();
    root.unmount();
  });

  it("opens a full character preview without activating it", async () => {
    const character: CharacterRecord = {
      ...emptyCharacterDetails,
      id: "preview-character",
      name: "Preview character",
      persona: "A detailed persona for preview",
      description: "A detailed description for preview",
      greeting: "A preview greeting",
      example_dialogue: "A preview example",
      user_nickname: "User",
      source_format: "manual",
      created_at: 1,
      updated_at: 1,
      avatar_path: null,
    };
    const actions = dependencies();
    const { container, root } = renderOpenCatalog(character, { actions });

    const preview = container.querySelector<HTMLButtonElement>('button[aria-label="characterCatalog.preview"]');
    expect(preview).not.toBeNull();
    await act(async () => {
      preview?.click();
    });

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain(character.description);
    expect(dialog?.textContent).toContain(character.greeting);
    expect(document.activeElement).toBe(dialog?.querySelector("button"));
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(preview);
    expect(actions.activateCharacter).not.toHaveBeenCalled();
    root.unmount();
  });

  it("clamps long descriptions and uses the themed scrollbar", () => {
    const { container, root } = renderOpenCatalog({
      ...emptyCharacterDetails,
      id: "long-description",
      name: "Long description",
      persona: "A companion with a long description",
      description: "Line one. Line two. Line three should not be visible in the card.",
      user_nickname: "User",
      source_format: "manual",
      created_at: 1,
      updated_at: 1,
      avatar_path: null,
    });

    const listbox = container.querySelector('[role="listbox"]');
    expect(listbox?.className).toContain("scrollable");

    const description = listbox?.querySelector("span.line-clamp-2");
    expect(description).not.toBeNull();
    expect(description?.className).not.toContain(" block");
    expect(description?.className).toContain("text-[var(--color-text-primary)]");
    expect(description?.className).not.toContain("text-[var(--color-text-muted)]");

    root.unmount();
  });

  it("closes the catalog dropdown when clicking outside", async () => {
    const { container, root } = renderOpenCatalog({
      ...emptyCharacterDetails,
      id: "char-outside",
      name: "Outside Test Character",
      persona: "A companion",
      description: "A companion",
      user_nickname: "User",
      source_format: "manual",
      created_at: 1,
      updated_at: 1,
      avatar_path: null,
    });

    expect(container.querySelector('[role="listbox"]')).not.toBeNull();
    const section = container.querySelector<HTMLElement>('section')!;
    try {
      // Exercise an established (not merely mounted) opening state.
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(section.style.opacity).toBe("1");
      }, { timeout: 1500 });

      await act(async () => {
        document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      });

      const toggle = container.querySelector('[aria-haspopup="listbox"]')!;
      expect(toggle.getAttribute("aria-expanded")).toBe("false");

      // AnimatePresence deliberately keeps the exiting DOM until its exit animation finishes.
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(container.querySelector('[role="listbox"]')).toBeNull();
      }, { timeout: 1500 });
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it("does not close the catalog dropdown when clicking inside the dropdown container", async () => {
    const { container, root } = renderOpenCatalog({
      ...emptyCharacterDetails,
      id: "char-inside",
      name: "Inside Test Character",
      persona: "A companion",
      description: "A companion",
      user_nickname: "User",
      source_format: "manual",
      created_at: 1,
      updated_at: 1,
      avatar_path: null,
    });

    const listbox = container.querySelector('[role="listbox"]');
    expect(listbox).not.toBeNull();

    await act(async () => {
      listbox?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });

    expect(container.querySelector('[role="listbox"]')).not.toBeNull();
    root.unmount();
  });

  it("does not close the catalog dropdown on Escape key", async () => {
    const { container, root } = renderOpenCatalog({
      ...emptyCharacterDetails,
      id: "char-esc",
      name: "Escape Test Character",
      persona: "A companion",
      description: "A companion",
      user_nickname: "User",
      source_format: "manual",
      created_at: 1,
      updated_at: 1,
      avatar_path: null,
    });

    expect(container.querySelector('[role="listbox"]')).not.toBeNull();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(container.querySelector('[role="listbox"]')).not.toBeNull();
    root.unmount();
  });

  it("renders a non-null avatar through the supplied resolver", () => {
    const character: CharacterRecord = {
      ...emptyCharacterDetails,
      id: "custom",
      name: "Custom",
      persona: "A custom companion",
      user_nickname: "User",
      source_format: "manual",
      created_at: 1,
      updated_at: 1,
      avatar_path: "character-instance-resource://custom/avatar.png",
    };
    const html = renderToStaticMarkup(createElement(CharacterCatalog, {
      characters: [character],
      templates: [],
      activeCharacterId: "custom",
      actions: dependencies(),
      resolveAvatarUrl: (path: string) => `asset://localhost/${encodeURIComponent(path)}`,
      onRecommendations: () => undefined,
    }));

    expect(html).toContain("asset://localhost/character-instance-resource%3A%2F%2Fcustom%2Favatar.png");
    expect(html).toContain("<img");
  });

  it("returns recommendations only after character activation succeeds", async () => {
    const deps = dependencies();

    const result = await executeCharacterCatalogAction(
      { type: "select", characterId: "pico" },
      deps,
    );

    expect(deps.activateCharacter).toHaveBeenCalledWith("pico");
    expect(result).toEqual(recommendations());
  });

  it("does not expose recommendations when character activation fails", async () => {
    const deps = dependencies({
      activateCharacter: vi.fn(async () => {
        throw new Error("activation failed");
      }),
    });

    await expect(
      executeCharacterCatalogAction({ type: "select", characterId: "seren" }, deps),
    ).rejects.toThrow("activation failed");
  });

  it.each([
    ["import", "importCharacter"],
    ["edit", "editCharacter"],
    ["duplicate", "duplicateCharacter"],
    ["restore-default", "restoreCharacterDefaults"],
    ["resolve-conflict", "resolveTemplateConflict"],
  ] as const)("routes the %s action through its catalog dependency", async (type, dependency) => {
    const deps = dependencies();
    const action = type === "import"
      ? { type } as const
      : { type, characterId: "kokoro" } as const;

    const result = await executeCharacterCatalogAction(action, deps);

    if (type === "import") {
      expect(deps[dependency]).toHaveBeenCalledWith();
    } else {
      expect(deps[dependency]).toHaveBeenCalledWith("kokoro");
    }
    expect(result).toBeNull();
  });
});

it("confirms a customized character reset before applying it", async () => {
  const actions=dependencies();
  const character: CharacterRecord = {
    ...emptyCharacterDetails, id:"mine",name:"Mine",persona:"My own long-form persona",
    description:"My own text",user_nickname:"User",source_format:"template",
    created_at:1,updated_at:2,user_modified_at:2,
    template_id:"template-character",template_version:"1.0.0",avatar_path:"character-instance-resource://mine/avatar.png"
  };
  const {root,container}=renderOpenCatalog(character,{templates:[template("1.0.0","Original")],actions});
  expect(actions.restoreCharacterDefaults).not.toHaveBeenCalled();
  const reset=container.querySelector<HTMLButtonElement>('button[aria-label="characterCatalog.restoreDefault"]')!;
  await act(async()=>reset.click());
  expect(document.querySelector("dialog[open]")).not.toBeNull();
  expect(actions.restoreCharacterDefaults).not.toHaveBeenCalled();
  const dialog = document.querySelector<HTMLDialogElement>("dialog[open]")!;
  expect(document.activeElement).toBe(dialog.querySelector('button[type="button"]'));
  await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="button"]')!.click());
  expect(actions.restoreCharacterDefaults).not.toHaveBeenCalled();
  await act(async()=>reset.click());
  const next = document.querySelector<HTMLDialogElement>("dialog[open]")!;
  await act(async () => next.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true})));
  expect(actions.restoreCharacterDefaults).toHaveBeenCalledExactlyOnceWith("mine");
  act(()=>root.unmount());container.remove();
});

it("keeps the exact package identity in avatars with identical relative filenames", async () => {
  const {mapCharacterAvatarUrl}=await import("./character-avatar-url");
  const id1="spring", id2="winter";
  const {root,container}=renderOpenCatalog(null, {
    characters:[id1,id2].map(id=>({...emptyCharacterDetails,id,name:id,persona:"test",description:"test",user_nickname:"User",source_format:"template",created_at:1,updated_at:1,template_id:id,template_version:"1.0.0",avatar_path:"avatar.png"})),
    templates:[id1,id2].map(id=>({...template("1.0.0","Test"),id,avatar:"avatar.png"})),
  });
  const paths=[...container.querySelectorAll<HTMLImageElement>('[role="option"] img')].map(img=>img.getAttribute("src"));
  expect(paths).toEqual(["character-instance-resource://template-avatar/spring/1.0.0","character-instance-resource://template-avatar/winter/1.0.0"]);
  const converter=vi.fn((path:string)=>'http://asset.localhost/'+encodeURIComponent(path));
  const urls=paths.map(path=>mapCharacterAvatarUrl(path!,converter,"windows"));
  expect(urls).toEqual(["http://character-instance-resource.localhost/template-avatar/spring/1.0.0","http://character-instance-resource.localhost/template-avatar/winter/1.0.0"]);
  expect(converter).not.toHaveBeenCalled();
  act(()=>root.unmount());container.remove();
});
