// @vitest-environment jsdom
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { chatApplication, emptyChatView } from "@/lib/chat/application";
import type { ChatViewSnapshot, Conversation } from "@/lib/kokoro-bridge";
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

const A = "conv-current";
const B = "conv-alternate";
const conversation = (id: string): Conversation => ({
  id, title: id, character_id: "player", topic: "", pinned_state: "{}", created_at: "now", updated_at: "now",
});
let revision = 5;

it.each(["load_conversation", "clear_history", "delete_conversation"])("keeps a usable retry after %s fails and closes on success", async op => {
  let view: ChatViewSnapshot = {
    ...emptyChatView, character_id: "player", conversation_id: A, generation: 2, revision: ++revision,
    conversation_history_revision: 2, messages: [{ metadata: null, id: 1, role: "user", content: "From current", created_at: "now" }],
  };
  let rows = [conversation(A), conversation(B)];
  let attempts = 0;
  const host = vi.mocked(invoke).mockImplementation(async command => {
    if (command === "get_chat_view") return view;
    if (command === "list_conversations") return rows;
    if (command === op) {
      if (++attempts === 1) throw new Error("local storage unavailable");
      if (op === "delete_conversation") rows = [conversation(A)];
      else view = {
        ...view, conversation_id: op === "load_conversation" ? B : null,
        generation: view.generation + 1, revision: ++revision, messages: [],
      };
    }
  });
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const modal = () => el.querySelector('[data-testid="conversation-delete-confirm-modal"]');
  const button = (title: string) => [...el.querySelectorAll("button")].find(e => e.textContent === title);
  const alternate = () => [...el.querySelectorAll<HTMLButtonElement>("button")].find(e => e.textContent?.includes(B));
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 650)); });
  const click = async (node: Element | undefined | null) => {
    expect(node).toBeTruthy();
    await act(async () => (node as HTMLElement).click());
  };
  try {
    await act(async () => root.render(<ChatPanel />));
    await click(el.querySelector('[data-chat-history-toggle]'));
    const attempt = async () => {
      if (op === "load_conversation") await click(alternate());
      if (op === "clear_history") await click(button("chat.history.newChat"));
      if (op === "delete_conversation") await click([...modal()!.querySelectorAll("button")].find(e => e.textContent === "chat.history.delete"));
    };
    if (op === "delete_conversation") {
      await click(alternate()!.closest(".group")!.querySelector('[title="chat.history.delete"]'));
    }
    await attempt();
    await settle();
    expect(button("chat.history.newChat")).toBeDefined();
    const error = ({
      clear_history: "chat.history.create_failed", load_conversation: "chat.history.select_failed",
      delete_conversation: "chat.history.delete_failed",
    })[op];
    expect([...el.querySelectorAll('[role="alert"]')].map(e => e.textContent)).toContain(error);
    expect(chatApplication.getSnapshot().conversation_id).toBe(A);
    if (op === "delete_conversation") expect(modal()).not.toBeNull();
    await attempt();
    await settle();
    expect(host.mock.calls.filter(([command]) => command === op)).toHaveLength(2);
    expect([...el.querySelectorAll('[role="alert"]')].map(e => e.textContent)).not.toContain(error);
    if (op === "delete_conversation") {
      expect(button("chat.history.newChat")).toBeDefined();
      expect(alternate()).toBeUndefined();
      expect(modal()).toBeNull();
    } else {
      expect(button("chat.history.newChat")).toBeUndefined();
      expect(chatApplication.getSnapshot().conversation_id).toBe(op === "load_conversation" ? B : null);
    }
  } finally {
    await act(async () => root.unmount());
    el.remove();
  }
});
