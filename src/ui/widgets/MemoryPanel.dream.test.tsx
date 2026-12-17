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
let complete: () => void;
let fail: (error: Error) => void;
let actions: string[];
let refreshed: boolean;
const pendingProposals = vi.fn((id: string | undefined) => Promise.resolve([{
    id: id === "A" ? 1 : 2, character_id: id, source_memory_ids: id === "A" ? "[11]" : "[22]", source_memories: [],
    proposal_type: "conflict_review", proposed_content: "proposal-" + id, status: "pending",
}]));
const saveConfig = vi.fn(async () => {});

function button(label: string) {
    return Array.from(host.querySelectorAll("button")).find(
        (b) => b.textContent === label || b.title === label,
    )!;
}

async function click(label: string) {
    await act(async () => button(label).click());
}

async function switchTo(id: "A" | "B") {
    const alice = "Alice settings.memory.active_char";
    const label = id === "B" ? "Bob" : alice;
    await click(id === "B" ? alice : "Bob");
    const option = Array.from(document.querySelectorAll("span")).find((s) => s.textContent === label)!;
    await act(async () => option.click());
    expect(button(label)).toBeDefined();
    expect(host.textContent).toContain("proposal-" + id);
}

beforeEach(async () => {
    vi.useFakeTimers();
    actions = [];
    refreshed = false;
    pendingProposals.mockReset();
    saveConfig.mockReset();
    mockIPC((cmd, payload) => {
        const request = (payload as { request?: { character_id?: string; id?: number } })?.request;
        const id = request?.character_id;
        switch (cmd) {
            case "list_characters": return [{ id: "A", name: "Alice" }, { id: "B", name: "Bob" }];
            case "get_memory_enabled": return true;
            case "get_memory_upgrade_config": return { dream_daily_hour: 3 };
            case "list_dream_jobs": return [];
            case "get_dreaming_summary": return { latest_job: null, pending_proposal_count: 1, auto_applied_proposal_count: 0 };
            case "list_dream_proposals": return pendingProposals(id);
            case "set_memory_upgrade_config": return saveConfig();
            case "list_memories": return { total: 1, memories: [{
                id: id === "A" ? 11 : 22, content: "memory-" + id + (refreshed ? "-new" : ""), created_at: 1,
            }] };
            case "run_dream_now":
            case "approve_dream_proposal":
            case "reject_dream_proposal":
                actions.push(cmd + ":" + (id ?? request?.id));
                return new Promise<void>((resolve, reject) => {
                    complete = resolve;
                    fail = reject;
                });
        }
    }, { shouldMockEvents: true });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(<MemoryPanel characterId="A" />));
    await click("settings.memory.tabs.dream");
});

afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    clearMocks();
    vi.useRealTimers();
});

it.each([
    ["run_now", "run_dream_now:A"],
    ["actions.approve", "approve_dream_proposal:1"],
    ["actions.reject", "reject_dream_proposal:1"],
])("keeps Bob's proposals and memories when Alice's %s completes", async (action, expected) => {
    await click("settings.memory.dream." + action);
    expect(actions).toEqual([expected]);
    await switchTo("B");
    await act(async () => complete());
    expect.soft(host.textContent).toContain("proposal-B");
    expect.soft(host.textContent).not.toContain("proposal-A");
    await click("settings.memory.tabs.list");
    expect(host.textContent).toContain("memory-B");
    expect(host.textContent).not.toContain("memory-A");
});

it("does not show Alice's failed run on Bob", async () => {
    await click("settings.memory.dream.run_now");
    await switchTo("B");
    await act(async () => fail(new Error("Alice failed")));
    expect(host.textContent).not.toContain("Alice failed");
    expect(button("settings.memory.dream.run_now").disabled).toBe(false);
});

it("keeps Bob's pending decision disabled when Alice's previous decision fails", async () => {
    const approve = "settings.memory.dream.actions.approve";
    await click(approve);
    const failAlice = fail;
    await switchTo("B");
    await click(approve);
    expect(actions).toEqual(["approve_dream_proposal:1", "approve_dream_proposal:2"]);
    await act(async () => failAlice(new Error("Alice failed")));
    expect.soft(button(approve).disabled).toBe(true);
    expect.soft(host.textContent).not.toContain("Alice failed");
    pendingProposals.mockResolvedValueOnce([]);
    await act(async () => complete());
    expect(button(approve)).toBeUndefined();
    expect(host.textContent).not.toContain("proposal-B");
});

it("refreshes the current list if the user returns to Alice before her run completes", async () => {
    await click("settings.memory.dream.run_now");
    await switchTo("B");
    await switchTo("A");
    expect(button("settings.memory.dream.running").disabled).toBe(true);
    refreshed = true;
    await act(async () => complete());
    await click("settings.memory.tabs.list");
    expect(host.textContent).toContain("memory-A-new");
});

it("does not let a delayed poll restore a proposal rejected in the meantime", async () => {
    let finish!: () => void;
    const stale = await pendingProposals("A");
    pendingProposals.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(stale); }));
    await act(async () => vi.advanceTimersByTime(10000));
    await click("settings.memory.dream.actions.reject");
    pendingProposals.mockResolvedValueOnce([]);
    await act(async () => complete());
    expect(host.textContent).not.toContain("proposal-A");
    await act(async () => finish());
    expect(host.textContent).not.toContain("proposal-A");
});


it.each(["approve", "reject"])("removes a committed %s decision while the new proposal read is pending", async action => {
    const choice = "settings.memory.dream.actions." + action;
    await click(choice);
    expect(button(choice).disabled).toBe(true);
    let finish!: () => void;
    pendingProposals.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve([]);
    }));
    await act(async () => complete());
    expect.soft(host.textContent).not.toContain("proposal-A");
    expect.soft(button(choice)).toBeUndefined();
    await act(async () => finish());
    expect(actions).toHaveLength(1);
    expect(host.textContent).not.toContain("proposal-A");
});

it("keeps a committed decision removed when refreshing fails, then recovers by polling", async () => {
    await click("settings.memory.dream.actions.reject");
    pendingProposals.mockRejectedValueOnce(new Error("Refresh unavailable"));
    await act(async () => complete());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Refresh unavailable");
    expect.soft(host.textContent).not.toContain("proposal-A");
    expect.soft(button("settings.memory.dream.actions.approve")).toBeUndefined();
    pendingProposals.mockResolvedValueOnce([]);
    await act(async () => vi.advanceTimersByTime(10000));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).not.toContain("proposal-A");
    expect(actions).toEqual(["reject_dream_proposal:1"]);
});

it("ignores a stale poll that settles in the same turn as a committed decision", async () => {
    let finish!: () => void;
    const stale = await pendingProposals("A");
    pendingProposals.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve(stale);
    }));
    await act(async () => vi.advanceTimersByTime(10000));
    await click("settings.memory.dream.actions.reject");
    let finishCurrent!: () => void;
    pendingProposals.mockImplementationOnce(() => new Promise(resolve => {
        finishCurrent = () => resolve([]);
    }));
    await act(async () => {
        complete();
        finish();
    });
    expect.soft(host.textContent).not.toContain("proposal-A");
    await act(async () => finishCurrent());
    expect(host.textContent).not.toContain("proposal-A");
});

it.each(["approve", "reject"])("refreshes an expired proposal on %s without a raw error", async action => {
    await click("settings.memory.dream.actions." + action);
    pendingProposals.mockResolvedValueOnce([]);
    await act(async () => fail(Object.assign(new Error("obsolete"), { code: "DreamProposalStale" })));
    expect(host.textContent).toContain("settings.memory.dream.stale");
    expect(host.textContent).not.toContain("proposal-A");
    expect(host.textContent).not.toContain("obsolete");
    expect(pendingProposals).toHaveBeenCalledTimes(2);
});

it("keeps a failed proposal decision visible and retryable", async () => {
    const approve = "settings.memory.dream.actions.approve";
    await click(approve);
    await act(async () => fail(new Error("Decision unavailable")));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Decision unavailable");
    expect(host.textContent).toContain("proposal-A");
    expect(button(approve).disabled).toBe(false);
    await click(approve);
    pendingProposals.mockResolvedValueOnce([]);
    await act(async () => complete());
    expect(host.textContent).not.toContain("proposal-A");
    expect(actions).toEqual(["approve_dream_proposal:1", "approve_dream_proposal:1"]);
});

it("suspends polling while hidden and never overlaps slow polls", async () => {
    expect(pendingProposals).toHaveBeenCalledOnce();
    let finish!: () => void;
    pendingProposals.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve([]); }));
    await act(async () => vi.advanceTimersByTime(30000));
    expect(pendingProposals).toHaveBeenCalledTimes(2);
    await click("settings.memory.tabs.list");
    await act(async () => finish());
    await act(async () => vi.advanceTimersByTime(30000));
    expect(pendingProposals).toHaveBeenCalledTimes(2);
    await click("settings.memory.tabs.dream");
    expect(pendingProposals).toHaveBeenCalledTimes(3);
    expect(host.textContent).toContain("proposal-A");
});

it("scopes a running dream to its character and keeps it busy on return", async () => {
    await click("settings.memory.dream.run_now");
    await switchTo("B");
    expect(button("settings.memory.dream.run_now")?.disabled).toBe(false);
    await switchTo("A");
    expect(button("settings.memory.dream.running").disabled).toBe(true);
    await act(async () => complete());
    expect(button("settings.memory.dream.run_now").disabled).toBe(false);
});

it("keeps the saved dream hour and failure visible when a schedule write fails", async () => {
    saveConfig.mockRejectedValueOnce(new Error("Disk unavailable"));
    await click("03:00");
    const option = Array.from(document.querySelectorAll("span")).find(s => s.textContent === "05:00")!;
    await act(async () => option.click());
    expect(saveConfig).toHaveBeenCalledOnce();
    expect(button("03:00")).toBeDefined();
    await act(async () => vi.advanceTimersByTime(10000));
    expect(host.textContent).toContain("Disk unavailable");
});

it("reports errors and refreshes memories on a successful retry for the current character", async () => {
    await click("settings.memory.dream.run_now");
    await act(async () => fail(new Error("Try again")));
    expect(host.textContent).toContain("Try again");
    await click("settings.memory.dream.run_now");
    refreshed = true;
    await act(async () => complete());
    expect(host.textContent).not.toContain("Try again");
    await click("settings.memory.tabs.list");
    expect(host.textContent).toContain("memory-A-new");
});

it("still refreshes only the selected character on memory update events", async () => {
    await switchTo("B");
    refreshed = true;
    await act(async () => events.memoryUpdated.emit("A"));
    await click("settings.memory.tabs.list");
    expect(host.textContent).toContain("memory-B");
    expect(host.textContent).not.toContain("memory-B-new");
    await act(async () => events.memoryUpdated.emit("B"));
    expect(host.textContent).toContain("memory-B-new");
});
