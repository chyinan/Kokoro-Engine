// @vitest-environment jsdom
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatApplication, emptyChatView } from "@/lib/chat/application";
import { projectMessages } from "@/lib/chat/projection";
import * as channel from "@/lib/distribution";
import { deferred, turn } from "@/lib/chat/__tests__/harness";
import type { ChatRequest, ChatTurnSnapshot, ChatViewSnapshot } from "@/lib/kokoro-bridge";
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

const commandFailure = { code: "Chat", message: "Model request failed" };
const savedFailure = "Saved model error details";
let revision = 0;

function setup(send: (request: ChatRequest) => Promise<unknown>, conversationId: string | null = "conversation-a") {
  const initial = {
    ...emptyChatView, revision: ++revision, character_id: "character-a", conversation_id: conversationId,
    generation: revision, conversation_history_revision: conversationId === null ? null : 0,
  };
  let view: ChatViewSnapshot = initial;
  let read = () => Promise.resolve(view);
  const uploadImage = vi.fn<() => Promise<string>>();
  const host = vi.mocked(invoke).mockImplementation(async (command, args) => {
    switch (command) {
      case "upload_vision_image": return uploadImage();
      case "get_chat_view": return read();
      case "stream_chat": return send((args as { request: ChatRequest }).request);
      case "recover_chat_draft_submission": return "unsent";
    }
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  return {
    mount: () => act(async () => root.render(<ChatPanel />)),
    async close() {
      await act(async () => root.unmount());
      container.remove();
    },
    submit: async () => {
      const input = container.querySelector("textarea")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Question");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
      const call = host.mock.calls.find(([command]) => command === "stream_chat");
      const request = (call?.[1] as { request: ChatRequest }).request;
      expect(request.client_request_id).toBeDefined();
      return request.client_request_id!;
    },
    holdRead: (pending: Promise<ChatViewSnapshot>) => { read = () => pending; },
    show: (next: ChatViewSnapshot) => {
      view = next;
      read = () => Promise.resolve(view);
    },
    initial,
    uploadImage,
    container,
    historyReads: () => host.mock.calls.filter(([command]) => command === "get_chat_view").length,
    sendButton: () => container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!,
    alertNodes: () => [...container.querySelectorAll('[role="alert"]')],
    alerts: () => [...container.querySelectorAll('[role="alert"]')].map(node => node.textContent),
  };
}

function failure(requestId: string, id: number, status: ChatTurnSnapshot["status"] = "error") {
  const failed = { ...turn(requestId, ++revision, status), user_message_id: id - 1, error: savedFailure };
  return {
    failed,
    row: {
      id, role: "system", content: savedFailure, created_at: "now",
      metadata: JSON.stringify({ type: "failure_event", user_message_id: id - 1,
        event: { character_id: failed.character_id, conversation_id: failed.conversation_id, turn_id: failed.turn_id } }),
    },
  };
}

it("keeps an unreviewed Steam draft editable without echoing it or a rejected payload in chat", async () => {
  const policy = vi.spyOn(channel, "distribution", "get").mockReturnValue({
    ...channel.distribution, channel: "steam", restrictExplicitContent: true,
  });
  const pending = deferred<never>();
  const h = setup(() => pending.promise);
  try {
    await h.mount();
    await h.submit();
    expect(projectMessages(chatApplication.getSnapshot())).toEqual([]);
    await act(async () => pending.reject({ code: "ContentBlocked", message: "private draft" }));
    expect(h.alerts()).toEqual(["chat.errors.content_blocked"]);
    expect(h.container.querySelector("textarea")!.value).toBe("Question");
    expect(h.container.textContent).not.toContain("private draft");
    expect(h.sendButton().disabled).toBe(false);
    expect(h.container.querySelector('[title="chat.actions.retry"]')).toBeNull();
  } finally {
    pending.reject(new Error("test cleanup"));
    await h.close();
    policy.mockRestore();
  }
});

it.each(["image_moderation_unavailable", "text_moderation_unavailable"])("shows Steam %s on a recovered turn without replay, save retry or partial output", async code => {
  const policy = vi.spyOn(channel, "distribution", "get").mockReturnValue({
    ...channel.distribution, channel: "steam", restrictExplicitContent: true,
  });
  const h = setup(async () => {});
  const failed = {
    ...turn(`blocked-reply-${code}`, ++revision, "error"), user_message_id: 1, persistence_retryable: true,
    error_code: "CONTENT_BLOCKED", error: code, text: "private answer",
  };
  h.show({ ...h.initial, revision, history_revision: revision, turns: [failed],
    messages: [{ id: 1, role: "user", content: "Saved question", created_at: "now", metadata: null }],
  });
  try {
    await h.mount();
    expect(h.container.textContent).toContain("Saved question");
    expect(h.alerts()).toEqual([`chat.errors.${code}`]);
    expect(h.container.textContent).not.toContain("private answer");
    expect(h.container.textContent).not.toContain("chat.retry_save");
    expect(h.container.querySelector('[title="chat.actions.retry"]')).toBeNull();
  } finally {
    await h.close();
    policy.mockRestore();
  }
});

it.each([false, true])("shows a direct send failure during a pending history read (intervening stale view: %s)", async staleFirst => {
  const pending = deferred<ChatViewSnapshot>();
  const h = setup(async () => {
    h.holdRead(pending.promise);
    throw commandFailure;
  });
  try {
    await h.mount();
    const readsBeforeSend = h.historyReads();
    const requestId = await h.submit();
    expect(h.historyReads()).toBeGreaterThan(readsBeforeSend);
    expect(h.sendButton().disabled).toBe(false);
    expect(h.alerts()).toEqual([commandFailure.message]);

    const matching = failure(requestId, 2);
    if (staleFirst) {
      await act(async () => { pending.resolve(h.initial); });
      expect(h.alerts()).toEqual([commandFailure.message]);
    }
    const latest = {
      ...h.initial, revision, history_revision: 2, messages: [matching.row], turns: [matching.failed],
    };
    await act(async () => {
      h.show(latest);
      if (staleFirst) await chatApplication.refresh();
      else pending.resolve(latest);
    });
    expect(h.alerts()).toEqual([]);
    expect(h.container.textContent).not.toContain(commandFailure.message);
    expect(h.container.textContent?.split(savedFailure)).toHaveLength(2);
  } finally {
    pending.resolve(h.initial);
    await h.close();
  }
});

it("announces an unrelated turn independently and keeps the current request's toast visible", async () => {
  const h = setup(async () => { throw commandFailure; });
  try {
    await h.mount();
    await h.submit();
    const separate = failure("separate-request", 4);
    const inOtherConversation = failure("wrong-conversation", 6);
    const elsewhere = JSON.parse(inOtherConversation.row.metadata);
    elsewhere.event.conversation_id = "conversation-b";
    await act(async () => {
      h.show({ ...h.initial, revision, history_revision: 2,
        messages: [
          { ...separate.row, content: commandFailure.message },
          { ...inOtherConversation.row, content: "Other conversation error", metadata: JSON.stringify(elsewhere) },
        ],
        turns: [separate.failed, { ...inOtherConversation.failed, conversation_id: "conversation-b" }],
      });
      await chatApplication.refresh();
    });
    expect(h.alerts()).toEqual([commandFailure.message, commandFailure.message]);
    expect(h.container.textContent).not.toContain("Other conversation error");
  } finally {
    await h.close();
  }
});

it.each([true, false])("scopes the first send error when an empty selection opens a conversation (owns new conversation: %s)", async ownsConversation => {
  const pending = deferred<ChatViewSnapshot>();
  const h = setup(async () => {
    h.holdRead(pending.promise);
    throw commandFailure;
  }, null);
  try {
    await h.mount();
    const requestId = await h.submit();
    const [alert] = h.alertNodes();
    expect(alert?.textContent).toBe(commandFailure.message);

    const generation = h.initial.generation + 1;
    const failed = {
      ...turn(ownsConversation ? requestId : "another-request", ++revision, "error"),
      conversation_generation: generation, error: commandFailure.message,
    };
    const next = {
      ...h.initial, revision, generation, conversation_id: failed.conversation_id,
      history_revision: 2, conversation_history_revision: 1, turns: [failed],
      messages: [{ id: 1, role: "user", content: "Question", created_at: "now", metadata: null }],
    };
    await act(async () => {
      h.show(next);
      pending.resolve(next);
    });
    const alerts = h.alertNodes();
    expect(alerts).toHaveLength(ownsConversation ? 1 : 0);
    if (ownsConversation) expect(alerts[0]).toBe(alert);
  } finally {
    pending.resolve(h.initial);
    await h.close();
  }
});

it("keeps an already visible failure as the only error when its command rejects", async () => {
  const sending = deferred<unknown>();
  const h = setup(() => sending.promise);
  try {
    await h.mount();
    const requestId = await h.submit();
    // The diagnostic write can appear in history before the journal observes the command error.
    const matching = failure(requestId, 2, "streaming");
    await act(async () => {
      h.show({ ...h.initial, revision, history_revision: 2, messages: [matching.row], turns: [matching.failed] });
      await chatApplication.refresh();
    });
    expect(h.alerts()).toEqual([savedFailure]);
    await act(async () => { sending.reject(commandFailure); });
    expect(h.alerts()).toEqual([savedFailure]);
    expect(h.container.textContent).not.toContain(commandFailure.message);
  } finally {
    sending.resolve(undefined);
    await h.close();
  }
});

describe("attachment upload feedback", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMIqFgAAAKEAWkyLad+AAAAAElFTkSuQmCC";
  const image = "data:image/png;base64," + png;
  const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
  const file = new File([bytes], "photo.png", { type: "image/png" });
  // jsdom's File does not yet implement arrayBuffer.
  Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.buffer });
  const fixture = async () => {
    localStorage.setItem("kokoro_vision_enabled", "true");
    const h = setup(async () => { throw commandFailure; });
    await h.mount();
    const change = (character: string) => act(async () => {
      h.show({ ...h.initial, revision: ++revision, generation: revision, character_id: character, conversation_id: character + "-chat" });
      await chatApplication.refresh();
    });
    const upload = (source: "picker" | "paste" | "drop") => act(async () => {
      if (source === "picker") {
        const input = h.container.querySelector<HTMLInputElement>('input[type="file"]')!;
        Object.defineProperty(input, "files", { configurable: true, value: [file] });
        input.dispatchEvent(new Event("change", { bubbles: true }));
      } else {
        const event = new Event(source, { bubbles: true, cancelable: true });
        Object.assign(event, source === "drop" ? { dataTransfer: { files: [file] } }
          : { clipboardData: { items: [{ type: file.type, getAsFile: () => file }] } });
        h.container.querySelector("textarea")!.dispatchEvent(event);
      }
    });
    const busy = () => h.container.querySelector<HTMLButtonElement>('button[aria-label="chat.input.attach_image"]')!.disabled;
    const pending = () => Array.from(h.container.querySelectorAll('img[alt="pending"]'), el => el.getAttribute("src"));
    return { ...h, change, upload, busy, pending };
  };

  it("keeps a pending upload with its character when switching away and back", async () => {
    const h = await fixture();
    const a = deferred<string>();
    h.uploadImage.mockReturnValueOnce(a.promise);
    try {
      await h.upload("picker");
      expect(h.busy()).toBe(true);
      await h.change("character-b");
      expect(h.busy()).toBe(false);
      await h.change("character-a");
      expect(h.busy()).toBe(true);
      await act(async () => a.resolve(image));
      expect(h.busy()).toBe(false);
      expect(h.pending()).toEqual([image]);
    } finally { await h.close(); }
  });

  it.each(["picker", "paste", "drop"] as const)("does not show a late %s failure on a different character", async source => {
    const h = await fixture();
    const a = deferred<string>();
    h.uploadImage.mockReturnValueOnce(a.promise);
    try {
      await h.upload(source);
      expect(h.uploadImage).toHaveBeenCalledOnce();
      await h.change("character-b");
      await act(async () => a.reject(new Error("Upload failed for A")));
      expect(h.alerts()).toEqual([]);
      expect(h.pending()).toEqual([]);
    } finally { await h.close(); }
  });

  it("keeps the picker busy until the last overlapping upload settles", async () => {
    const h = await fixture();
    const first = deferred<string>();
    const second = deferred<string>();
    h.uploadImage.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    try {
      await h.upload("picker");
      await h.upload("paste");
      expect(h.uploadImage).toHaveBeenCalledTimes(2);
      await act(async () => first.resolve(image));
      expect(h.busy()).toBe(true);
      await act(async () => second.reject(new Error("Paste failed")));
      expect(h.busy()).toBe(false);
      expect(h.alerts()).toHaveLength(1);
      expect(h.pending()).toEqual([image]);
    } finally { await h.close(); }
  });

  it.each(["button", "enter"] as const)("waits for an attachment before sending via %s", async route => {
    const h = await fixture();
    const upload = deferred<string>();
    h.uploadImage.mockReturnValueOnce(upload.promise);
    const input = h.container.querySelector("textarea")!;
    const writeDraft = (text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const send = () => act(async () => {
      if (route === "button") h.sendButton().click();
      else input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    const sends = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "stream_chat");
    try {
      await h.upload("picker");
      await writeDraft("Describe this");
      await send();
      expect(sends()).toHaveLength(0);
      expect(h.sendButton().disabled).toBe(true);

      await writeDraft("Describe this image");
      await act(async () => upload.resolve(image));
      expect(h.sendButton().disabled).toBe(false);
      await send();
      expect(sends()).toHaveLength(1);
      expect(sends()[0][1]).toMatchObject({ request: { message: "Describe this image", images: [image] } });
    } finally { await h.close(); }
  });

  it("does not block another character's send while an attachment is pending", async () => {
    const h = await fixture();
    const upload = deferred<string>();
    h.uploadImage.mockReturnValueOnce(upload.promise);
    try {
      await h.upload("paste");
      await h.change("character-b");
      await h.submit();
      const sent = vi.mocked(invoke).mock.calls.filter(([command]) => command === "stream_chat");
      expect(sent).toHaveLength(1);
      expect(sent[0][1]).toMatchObject({ request: { character_id: "character-b", images: undefined } });
      await act(async () => upload.resolve(image));
    } finally { await h.close(); }
  });

  it("allows text send if the pending attachment fails", async () => {
    const h = await fixture();
    const upload = deferred<string>();
    h.uploadImage.mockReturnValueOnce(upload.promise);
    try {
      await h.upload("drop");
      await act(async () => upload.reject(new Error("Attachment unavailable")));
      expect(h.alerts()).toEqual(["Attachment unavailable"]);
      await h.submit();
      const sent = vi.mocked(invoke).mock.calls.filter(([command]) => command === "stream_chat");
      expect(sent).toHaveLength(1);
      expect(sent[0][1]).toMatchObject({ request: { message: "Question", images: undefined } });
    } finally { await h.close(); }
  });

  it("routes a late success back to A without sending it with B's draft", async () => {
    const h = await fixture();
    const a = deferred<string>();
    h.uploadImage.mockReturnValueOnce(a.promise);
    try {
      await h.upload("paste");
      await h.change("character-b");
      await act(async () => a.resolve(image));
      expect(h.pending()).toEqual([]);
      await h.submit();
      const sent = vi.mocked(invoke).mock.calls.filter(([command]) => command === "stream_chat");
      expect(sent).toHaveLength(1);
      expect(sent[0][1]).toMatchObject({ request: { character_id: "character-b", images: undefined } });
      await h.change("character-a");
      expect(h.pending()).toEqual([image]);
    } finally { await h.close(); }
  });

  it("clears a visible upload error on switch and allows retry on return", async () => {
    const h = await fixture();
    h.uploadImage.mockRejectedValueOnce(new Error("Upload failed")).mockResolvedValueOnce(image);
    try {
      await h.upload("picker");
      expect(h.alerts()).toEqual(["Upload failed"]);
      expect(h.busy()).toBe(false);
      await h.change("character-b");
      expect(h.alerts()).toEqual([]);
      await h.change("character-a");
      await h.upload("picker");
      expect(h.alerts()).toEqual([]);
      expect(h.pending()).toEqual([image]);
    } finally { await h.close(); }
  });
});
