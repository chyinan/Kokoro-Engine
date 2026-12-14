// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { events } from "@/lib/generated/ipc";
import MemoryPanel from "./MemoryPanel";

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
    mockIPC((cmd, payload) => {
        switch (cmd) {
            case "list_characters": return [{ id: "A", name: "Alice" }, { id: "B", name: "Bob" }];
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

it("keeps Load more retryable when the last page request fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    list.mockRejectedValueOnce(new Error("Busy"));
    await act(async () => button()!.click());
    expect(rows()).toHaveLength(50);
    expect(button()?.disabled).toBe(false);
    await act(async () => button()!.click());
    expect(rows()).toEqual(memories.map((m) => m.content + "A"));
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
