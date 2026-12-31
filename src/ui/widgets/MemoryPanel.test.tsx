// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import MemoryPanel from "./MemoryPanel";

const { updateMemory } = vi.hoisted(() => ({ updateMemory: vi.fn() }));
vi.mock("@/lib/kokoro-bridge", () => ({
    deleteMemory: vi.fn(),
    getKokoroErrorMessage: String,
    getMemoryEnabled: async () => true,
    listCharacters: async () => [{ id: "demo", name: "Demo" }],
    listMemories: async () => ({
        memories: [{
            id: 1, content: "a memory", created_at: 0,
            importance: 0.3, base_importance: 0.6, tier: "ephemeral",
            memory_type: "fact", entity_key: null, status: "active",
            confidence: 1, first_seen_at: 0, last_seen_at: 0, evidence_count: 1,
        }],
        total: 1,
    }),
    setMemoryEnabled: vi.fn(),
    updateMemory,
}));
vi.mock("@/lib/generated/ipc", () => ({ events: { memoryUpdated: { listen: vi.fn() } } }));
vi.mock("@/lib/event-subscriptions", () => ({
    createEventSubscriptions: () => ({ listen: vi.fn(), dispose: vi.fn() }),
}));
vi.mock("@/lib/moderation", () => ({ moderationMessage: vi.fn() }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("./settings/SettingsSwitch", () => ({ SettingsSwitch: () => null }));
vi.mock("@/components/ui/select", () => ({ Select: () => null }));
vi.mock("./memory/AnniversaryList", () => ({ AnniversaryList: () => null }));
vi.mock("./memory/MemoryDreamView", () => ({ MemoryDreamView: () => null }));
vi.mock("./memory/MemoryTimeline", () => ({ MemoryTimeline: () => null }));
vi.mock("./memory/MemoryGraph", () => ({ MemoryGraph: () => null }));

let root: Root;
let container: HTMLDivElement;
beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    updateMemory.mockReset().mockResolvedValue(undefined);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(createElement(MemoryPanel, { characterId: "demo" })));
});
afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
});

function click(title: string) {
    const button = container.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!;
    return act(async () => button.click());
}

function change(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
    // Invoke the native setter so React observes the user input event.
    const prototype = input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
}

it("displays stored weight in the editor and preserves it on text-only edits", async () => {
    await click("common.actions.edit");
    expect(container.querySelector<HTMLInputElement>('input[type="range"]')!.valueAsNumber).toBe(0.6);
    act(() => change(container.querySelector("textarea")!, "corrected text"));
    await click("common.actions.save");
    expect(updateMemory).toHaveBeenCalledWith("demo", 1, "corrected text", null);
});

it("sends an explicitly changed stored weight", async () => {
    await click("common.actions.edit");
    act(() => change(container.querySelector<HTMLInputElement>('input[type="range"]')!, "0.8"));
    await click("common.actions.save");
    expect(updateMemory).toHaveBeenCalledWith("demo", 1, "a memory", 0.8);
});
