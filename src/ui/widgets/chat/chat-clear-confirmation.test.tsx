// @vitest-environment jsdom
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { chatApplication, emptyChatView } from "@/lib/chat/application";
import { turn } from "@/lib/chat/__tests__/harness";
import type { ChatViewSnapshot } from "@/lib/kokoro-bridge";
import ChatPanel from "../ChatPanel";

vi.mock("@tauri-apps/api/core", async original => ({ ...await original<typeof import("@tauri-apps/api/core")>(), invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  vi.mocked(invoke).mockReset();
  localStorage.clear();
  sessionStorage.clear();
});

let revision = 0;
const saved = { metadata: null, id: 1, role: "user", content: "Original question", created_at: "now" };

async function openPrompt() {
  let view: ChatViewSnapshot = {
    ...emptyChatView, character_id: "character-a", conversation_id: "conversation-a",
    generation: 1, revision: ++revision, conversation_history_revision: 1, messages: [saved],
  };
  const host = vi.mocked(invoke).mockImplementation(async command => {
    if (command === "get_chat_view") return view;
    if (command === "clear_history") view = { ...view, conversation_id: null, generation: view.generation + 1, messages: [] };
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<ChatPanel />));
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="chat.actions.clear"]')!.click());
  const confirm = [...container.querySelectorAll("button")].find(button => button.textContent === "chat.actions.confirm_clear_button")!;
  expect(confirm).toBeDefined();
  return {
    confirm: () => act(async () => confirm.click()),
    cancel: () => act(async () => [...container.querySelectorAll("button")]
      .find(button => button.textContent === "chat.actions.cancel")!.click()),
    change: (next: Partial<ChatViewSnapshot>) => { view = { ...view, revision: ++revision, ...next }; },
    commands: () => host.mock.calls.map(([command]) => command),
    close: async () => { await act(async () => root.unmount()); container.remove(); },
  };
}

it("clears an unchanged, idle conversation when confirmed", async () => {
  const h = await openPrompt();
  try {
    await h.confirm();
    expect(h.commands().filter(command => command === "clear_history")).toHaveLength(1);
    expect(chatApplication.getSnapshot().conversation_id).toBeNull();
  } finally { await h.close(); }
});

it.each(["before click", "during the confirmation read"])("does not clear a newly selected conversation %s", async when => {
  const h = await openPrompt();
  try {
    h.change({ character_id: "character-b", conversation_id: "conversation-b", generation: 2,
      messages: [{ ...saved, id: 2, content: "Another question" }] });
    if (when === "before click") await act(async () => { await chatApplication.refresh(); });
    // The old button can still receive a click during the exit animation.
    await h.confirm();
    expect(h.commands()).not.toContain("clear_history");
    expect(chatApplication.getSnapshot().conversation_id).toBe("conversation-b");
  } finally { await h.close(); }
});

it.each(["before click", "during the confirmation read"])("does not interrupt a reply that started %s", async when => {
  const h = await openPrompt();
  try {
    h.change({ busy: true, turns: [turn("pet_1", revision + 1)] });
    if (when === "before click") await act(async () => { await chatApplication.refresh(); });
    await h.confirm();
    expect(h.commands()).not.toContain("cancel_chat_turn");
    expect(h.commands()).not.toContain("clear_history");
  } finally { await h.close(); }
});

it.each([{ generation: 3 }, { conversation_history_revision: 2 }])("rejects a stale confirmation for the same ID with %o", async change => {
  const h = await openPrompt();
  try {
    h.change(change);
    await h.confirm();
    expect(h.commands()).not.toContain("clear_history");
  } finally { await h.close(); }
});

it("ignores the exiting confirmation button after Cancel", async () => {
  const h = await openPrompt();
  try {
    await h.cancel();
    await h.confirm();
    expect(h.commands()).not.toContain("clear_history");
  } finally { await h.close(); }
});
