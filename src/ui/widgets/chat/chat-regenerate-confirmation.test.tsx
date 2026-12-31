// @vitest-environment jsdom
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { chatApplication, emptyChatView } from "@/lib/chat/application";
import { deferred } from "@/lib/chat/__tests__/harness";
import type { ChatRequest } from "@/lib/kokoro-bridge";
import ChatPanel from "../ChatPanel";
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<typeof import("@tauri-apps/api/core")>(), invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it("confirms a non-tail replacement, and never submits if cancelled", async () => {
  const view = { ...emptyChatView, revision: 1, history_revision: 4, generation: 1, character_id: "char", conversation_id: "conv", conversation_history_revision: 4,
    messages: [
      {id:1,role:"user",content:"first question",created_at:"now",metadata:null},
      {id:2,role:"assistant",content:"valuable first answer",created_at:"now",metadata:null},
      {id:3,role:"user",content:"valuable followup",created_at:"now",metadata:null},
      {id:4,role:"assistant",content:"valuable second answer",created_at:"now",metadata:null},
    ]
  };
  const pending = deferred<never>();
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === "get_chat_view") return view;
    if (command === "stream_chat") return pending.promise;
    if (command === "recover_chat_draft_submission") return "unsent";
  });
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  const sent = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "stream_chat");
  const regenerate = () => container.querySelector<HTMLButtonElement>('[title="chat.actions.regenerate"]')!;
  const dialog = () => document.body.querySelector("dialog[open]")!;
  try {
    await act(async () => root.render(<ChatPanel />));
    expect(container.textContent).toContain("valuable second answer");
    await act(async () => regenerate().click());
    expect(dialog()).toBeTruthy();
    expect(dialog().textContent).toContain("chat.actions.regenerate_confirm_description");
    expect(sent()).toHaveLength(0);
    await act(async () => dialog().querySelector<HTMLButtonElement>('button[type="button"]')!.click());
    expect(sent()).toHaveLength(0);
    expect(dialog()).toBeNull();

    await act(async () => regenerate().click());
    await act(async () => dialog().querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(sent()).toHaveLength(1);
    const request = (sent()[0][1] as { request: ChatRequest }).request;
    expect(request.regenerate_reply).toEqual({ assistant_message_id:2,expected_tail_message_id:4,expected_history_revision:4 });
  } finally {
    if (sent().length) await act(async () => pending.reject(new Error("provider connection refused")));
    await act(async () => root.unmount()); container.remove();
    chatApplication.disconnect();
  }
});
