// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { events } from "@/lib/generated/ipc";
import MemoryPanel from "./MemoryPanel";
import * as channel from "@/lib/distribution";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const more = "settings.memory.load_more";
function records(length: number) {
    return Array.from({ length }, (_, i) => ({
        id: i + 1, content: "row-" + (i + 1), created_at: 1000 - i,
    }));
}
let memories: ReturnType<typeof records>;

type ListRequest = { character_id: string; limit: number; offset: number };
function page({ limit, offset, character_id }: ListRequest) {
    return {
        total: memories.length,
        memories: memories.slice(offset, offset + limit).map((m) => ({ ...m, content: m.content + character_id })),
    };
}

const list = vi.fn(async (request: ListRequest) => page(request));
const loadCharacters = vi.fn(async () => [{ id: "A", name: "Alice" }, { id: "B", name: "Bob" }]);
const update = vi.fn(async (_: { id: number; content: string; character_id: string }) => {});
const remove = vi.fn(async (_: { id: number; character_id: string }) => {});

function button() {
    return Array.from(host.querySelectorAll("button")).find((b) => b.textContent === more);
}

function rows() {
    return Array.from(host.querySelectorAll("p"), (p) => p.textContent)
        .filter((text) => text?.startsWith("row-"));
}

beforeEach(async () => {
    vi.useFakeTimers();
    memories = records(51);
    list.mockReset();
    loadCharacters.mockReset();
    update.mockReset();
    remove.mockReset();
    mockIPC((cmd, payload) => {
        switch (cmd) {
            case "list_characters": return loadCharacters();
            case "update_memory": return update((payload as { request: Parameters<typeof update>[0] }).request);
            case "delete_memory": return remove((payload as { request: Parameters<typeof remove>[0] }).request);
            case "get_memory_enabled": return true;
            case "get_memory_upgrade_config": return { dream_daily_hour: 3 };
            case "list_dream_jobs":
            case "list_dream_proposals": return [];
            case "get_dreaming_summary": return { latest_job: null, pending_proposal_count: 0, auto_applied_proposal_count: 0 };
            case "list_memories": return list((payload as { request: ListRequest }).request);
        }
    }, { shouldMockEvents: true });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(<MemoryPanel characterId="A" />));
    expect(rows()).toHaveLength(50);
});

afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    clearMocks();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

it("keeps a blocked Steam memory draft editable and shows the safety notice", async () => {
    vi.spyOn(channel, "distribution", "get").mockReturnValue({
        ...channel.distribution, channel: "steam", restrictExplicitContent: true,
    });
    update.mockRejectedValueOnce({ code: "ContentBlocked", message: "content_blocked" });
    await act(async () => host.querySelector<HTMLButtonElement>('[title="common.actions.edit"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[title="common.actions.save"]')!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("chat.errors.content_blocked");
    expect(host.querySelector("textarea")?.value).toBe("row-1A");
});

it("keeps earlier rows searchable after Load more and refresh", async () => {
    await act(async () => button()!.click());
    expect(button()).toBeUndefined();
    expect(rows()).toContain("row-51A");
    memories[1].content = "row-refresh";
    await act(async () => events.memoryUpdated.emit("A"));
    expect(rows()).toContain("row-refreshA");
    const input = host.querySelector("input")!;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "row-1A");
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.textContent).not.toContain("settings.memory.empty.search");
    expect(rows()).toContain("row-1A");
});

it("allows searching older pages even when the first page has no matches", async () => {
    const input = host.querySelector("input")!;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, " ROW-51a ");
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(button()).toBeDefined();
    await act(async () => button()!.click());
    expect(list).toHaveBeenLastCalledWith({ character_id: "A", limit: 100, offset: 0 });
    expect(rows()).toContain("row-51A");
    expect(button()).toBeUndefined();
});

it("ignores an older character lookup after the active character changed twice", async () => {
    let finish!: () => void;
    loadCharacters.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve([{ id: "B", name: "Bob" }]);
    }));
    await act(async () => root.render(<MemoryPanel characterId="B" />));
    await act(async () => root.render(<MemoryPanel characterId="A" />));
    await act(async () => finish());
    expect(rows()).toContain("row-1A");
    expect(rows()).not.toContain("row-1B");
});

it("refreshes a completed edit without closing a newer draft or losing a legacy prefix", async () => {
    memories[0].content = "[type:preference|key:fruit] row-1";
    await act(async () => events.memoryUpdated.emit("A"));
    let finish!: () => void;
    update.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const editButton = () => host.querySelector<HTMLButtonElement>('[title="common.actions.edit"]')!;
    await act(async () => editButton().click());
    const editor = host.querySelector("textarea")!;
    expect(editor.value).toBe("row-1A");
    const save = editor.parentElement!.querySelectorAll("button")[1];
    await act(async () => save.click());
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ id: 1, character_id: "A", content: "[type:preference|key:fruit] row-1A" }));
    await act(async () => editButton().click());
    expect(host.querySelector("textarea")!.value).toBe("row-2A");
    await act(async () => finish());
    expect(host.querySelector("textarea")?.value).toBe("row-2A");
    expect(list).toHaveBeenCalledTimes(3);
});

it("keeps a newer delete confirmation after a pending delete completes", async () => {
    let finish!: () => void;
    remove.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const prompt = () => host.querySelector<HTMLButtonElement>('[title="common.actions.delete"]')!;
    const confirm = () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === "common.actions.delete");
    await act(async () => prompt().click());
    await act(async () => confirm()!.click());
    expect(remove).toHaveBeenCalledExactlyOnceWith({ id: 1, character_id: "A" });
    await act(async () => prompt().click());
    await act(async () => finish());
    expect(confirm()).toBeDefined();
});

it("keeps Load more retryable when the last page request fails", async () => {
    list.mockRejectedValueOnce(new Error("Busy"));
    await act(async () => button()!.click());
    expect(rows()).toHaveLength(50);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Busy");
    expect(button()?.disabled).toBe(false);
    await act(async () => button()!.click());
    expect(rows()).toEqual(memories.map((m) => m.content + "A"));
    expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("keeps edits typed during a save and blocks duplicate submissions", async () => {
    let finish!: () => void;
    update.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await act(async () => host.querySelector<HTMLButtonElement>('[title="common.actions.edit"]')!.click());
    const save = host.querySelector<HTMLButtonElement>('[title="common.actions.save"]')!;
    await act(async () => save.click());
    const editor = host.querySelector("textarea")!;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "newer text");
        editor.dispatchEvent(new Event("input", { bubbles: true }));
        save.click();
    });
    expect(update).toHaveBeenCalledOnce();
    await act(async () => finish());
    expect(host.querySelector("textarea")?.value).toBe("newer text");
    expect(save.disabled).toBe(false);
    await act(async () => save.click());
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ content: "newer text" }));
    expect(host.querySelector("textarea")).toBeNull();
});

it("does not skip a page on repeated clicks and resets when switching characters", async () => {
    memories = records(101);
    await act(async () => events.memoryUpdated.emit("A"));
    let finish!: () => void;
    list.mockImplementationOnce((query: ListRequest) => new Promise((resolve) => {
        finish = () => resolve(page(query));
    }));
    await act(async () => button()!.click());
    expect(button()?.disabled).toBe(true);
    await act(async () => button()!.click());
    expect(list).toHaveBeenCalledTimes(3);
    await act(async () => finish());
    expect(rows()).toEqual(memories.slice(0, 100).map((m) => m.content + "A"));
    await act(async () => button()!.click());
    expect(rows()).toEqual(memories.map((m) => m.content + "A"));
    expect(button()).toBeUndefined();
    await act(async () => root.render(<MemoryPanel characterId="B" />));
    expect(rows()).toEqual(memories.slice(0, 50).map((m) => m.content + "B"));
    expect(button()?.disabled).toBe(false);
});

it("ignores a late expansion after switching characters", async () => {
    let finish!: () => void;
    list.mockImplementationOnce((query) => new Promise((resolve) => {
        finish = () => resolve(page(query));
    }));
    await act(async () => button()!.click());
    await act(async () => root.render(<MemoryPanel characterId="B" />));
    await act(async () => finish());
    expect(rows()).toEqual(memories.slice(0, 50).map((m) => m.content + "B"));
});

it("uses the latest refresh when data changes during Load more", async () => {
    let finish!: () => void;
    list.mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve({ total: 0, memories: [] });
    }));
    await act(async () => button()!.click());
    await act(async () => events.memoryUpdated.emit("A"));
    await act(async () => finish());
    expect(rows()).toEqual(memories.map((m) => m.content + "A"));
});
