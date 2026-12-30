// @vitest-environment node
// History ownership moved from Panel closures to captured application commands.
import { chatReply } from "../../../lib/chat/__tests__/wire-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as bridge from "../../../lib/kokoro-bridge";
import { harness, deferred, turn } from "../../../lib/chat/__tests__/harness";
import { projectMessages } from "../../../lib/chat/projection";
import type { ChatViewSnapshot } from "../../../lib/kokoro-bridge";
const messages = [
  { metadata: null, id: 101, role: "user", content: "original A", created_at: "now" },
  { metadata: null, id: 102, role: "assistant", content: "answer A", created_at: "now" },
  { metadata: null, id: 103, role: "user", content: "later A", created_at: "now" },
];
const editTarget = { conversationId: "conversation-a", generation: 3, messageId: 101 };
const answerTarget = { ...editTarget, messageId: 102 };
const persistedTurnMessages = [
  ...messages.slice(0, 2),
  { ...messages[2], metadata: '{"client_request_id":"new"}' },
  { id: 104, role: "assistant", content: "new answer", created_at: "now", metadata: '{"turn_id":"turn_new"}' },
];
afterEach(() => vi.restoreAllMocks());

describe("application history command session ownership", () => {
  it("keeps admitted work alive across character selection and runtime updates", async () => {
    const h = harness();
    h.set({ revision: 2, busy: true, turns: [turn("active", 2)] });
    await h.app.prepareCharacterSwitch("character-a"); expect(h.io.cancel).not.toHaveBeenCalled();
    await h.app.prepareCharacterSwitch("character-b"); expect(h.io.cancel).not.toHaveBeenCalled();
  });
  it("a delayed delete response cannot clear a newly selected conversation", async () => {
    const h = harness(); h.set({ messages }); await h.app.refresh();
    const deletion = deferred<void>(); const remove = vi.spyOn(bridge, "deleteConversation").mockReturnValue(deletion.promise);
    const clear = vi.spyOn(bridge, "clearHistory").mockResolvedValue(undefined);
    const running = h.app.deleteConversation("conversation-a");
    h.set({ conversation_id: "conversation-b", generation: 4, messages: [{ metadata: null, id: 201, role: "user", content: "B", created_at: "now" }] });
    deletion.resolve(); await running;
    expect(remove).toHaveBeenCalledWith("conversation-a"); expect(clear).not.toHaveBeenCalled();
    expect(h.app.getSnapshot().conversation_id).toBe("conversation-b");
    expect(projectMessages(h.app.getSnapshot())).toMatchObject([{ text: "B" }]);
  });
  it("a delayed edit remains scoped to its original message and never overwrites another selection", async () => {
    const h = harness(); h.set({ messages }); await h.app.refresh();
    const edit = deferred<bridge.EditConversationMessageResponse>();
    const invoke = vi.spyOn(bridge, "editConversationMessage").mockReturnValue(edit.promise);
    const running = h.app.edit(editTarget, "edited A");
    expect(invoke).toHaveBeenCalledWith({ conversation_id: "conversation-a", conversation_generation: 3, message_id: 101, new_content: "edited A" });
    h.set({ conversation_id: "conversation-b", generation: 4, messages: [{ metadata: null, id: 201, role: "user", content: "original B", created_at: "now" }] });
    await h.app.refresh(); edit.resolve({ message_id: 101, updated_content: "edited A" }); await running;
    expect(projectMessages(h.app.getSnapshot())).toMatchObject([{ id: 201, text: "original B" }]);
  });
  it("drops a stale save after switching away and after returning to the same conversation", async () => {
    const h = harness(); h.set({ messages }); await h.app.refresh();
    const invoke = vi.spyOn(bridge, "editConversationMessage").mockResolvedValue({ message_id: 101, updated_content: "edited A" });
    h.set({ conversation_id: "conversation-b", generation: 4, messages: [{ ...messages[0], id: 201, content: "original B" }] });
    await h.app.refresh();
    await h.app.edit(editTarget, "edited A");
    h.set({ conversation_id: "conversation-a", generation: 5, messages });
    await h.app.refresh();
    await h.app.edit(editTarget, "edited A");
    expect(invoke).not.toHaveBeenCalled();
  });
  it.each([false, true])("ignores actions from another character with matching history IDs (regenerate: %s)", async regenerate => {
    const h = harness();
    h.set({ messages });
    await h.app.refresh();
    const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
    await h.app.continueFrom({ ...answerTarget, characterId: "character-b" }, regenerate);
    expect(remove).not.toHaveBeenCalled();
    expect(h.io.send).not.toHaveBeenCalled();
  });
  it("reads edited history even while a pre-edit poll is still in flight", async () => {
    const h = harness(); h.set({ messages });
    const before = await h.app.refresh();
    const stale = deferred<ChatViewSnapshot>();
    vi.mocked(h.io.read).mockReturnValueOnce(stale.promise);
    const poll = h.app.refresh();
    vi.spyOn(bridge, "editConversationMessage").mockImplementation(async () => {
      h.set({ messages: [{ ...messages[0], content: "edited A" }, ...messages.slice(1)] });
      return { message_id: 101, updated_content: "edited A" };
    });
    const editing = h.app.edit(editTarget, "edited A");
    await vi.waitFor(() => expect(h.io.read).toHaveBeenCalledTimes(3));
    await editing;
    stale.resolve(before); await poll;
    expect(projectMessages(h.app.getSnapshot())[0]?.text).toBe("edited A");
  });
  it.each([false, true])("applies a confirmed edit only to an unchanged row while history is pending (target changed: %s)", async targetChanged => {
    const h = harness();
    h.set({ messages });
    await h.app.refresh();
    const write = deferred<bridge.EditConversationMessageResponse>();
    vi.spyOn(bridge, "editConversationMessage").mockReturnValue(write.promise);
    const editing = h.app.edit(editTarget, "edited A");

    const firstRow = targetChanged ? { ...messages[0], content: "A from newer history" } : messages[0];
    const secondRow = { ...messages[1], content: "B from newer history" };
    h.set({ history_revision: 2, conversation_history_revision: 2, messages: [firstRow, secondRow, messages[2]] });
    const latest = await h.app.refresh();
    const read = deferred<ChatViewSnapshot>();
    vi.mocked(h.io.read).mockReturnValueOnce(read.promise);
    try {
      write.resolve({ message_id: 101, updated_content: "edited A" });
      await expect(editing).resolves.toMatchObject({ status: "saved" });
      expect(h.app.getSnapshot()).toMatchObject({
        busy: false, conversation_history_revision: 2,
        messages: [{ ...firstRow, content: targetChanged ? firstRow.content : "edited A" }, secondRow, messages[2]],
      });
      expect(h.io.read).toHaveBeenCalledTimes(3);
    } finally {
      read.resolve(latest);
      await h.app.refresh();
    }
  });
  it("restores the new selection before returning when a pre-switch poll is still in flight", async () => {
    const h = harness(); h.set({ messages });
    const before = await h.app.refresh();
    const loadStarted = deferred<void>();
    const load = deferred<bridge.LoadedConversation>();
    vi.spyOn(bridge, "loadConversation").mockImplementation(() => { loadStarted.resolve(); return load.promise; });
    const switching = h.app.selectConversation("conversation-b");
    await loadStarted.promise;
    const stale = deferred<ChatViewSnapshot>();
    vi.mocked(h.io.read).mockReturnValueOnce(stale.promise);
    const poll = h.app.refresh();
    h.set({ conversation_id: "conversation-b", generation: 4, messages: [] });
    load.resolve({ topic: "", pinned_state: "", messages: [] });
    await vi.waitFor(() => expect(h.io.read).toHaveBeenCalledTimes(3));
    await switching;
    stale.resolve(before); await poll;
    expect(h.app.getSnapshot()).toMatchObject({ conversation_id: "conversation-b", generation: 4, messages: [], busy: false });
  });
  it("keeps a switch pending when a late command triggers a newer read", async () => {
    const h = harness();
    h.set({ messages });
    const before = await h.app.refresh();
    const completion = h.pending();
    const sending = h.app.send({ message: "question", client_request_id: "a" });
    vi.spyOn(bridge, "loadConversation").mockResolvedValue({ topic: "", pinned_state: "", messages: [] });
    const switchRead = deferred<ChatViewSnapshot>();
    const commandRead = deferred<ChatViewSnapshot>();
    vi.mocked(h.io.read).mockReturnValueOnce(switchRead.promise).mockReturnValueOnce(commandRead.promise);
    const finished = vi.fn();
    const switching = h.app.selectConversation("conversation-b").then(finished);
    await vi.waitFor(() => expect(h.io.read).toHaveBeenCalledTimes(2));
    completion.resolve(chatReply({ conversation_id: "conversation-a" }));
    await sending;
    const after = { ...before, conversation_id: "conversation-b", generation: 4, messages: [] };
    switchRead.resolve(after);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(finished).not.toHaveBeenCalled();
    expect(h.app.getSnapshot().busy).toBe(true);
    commandRead.resolve(after);
    await switching;
    expect(h.app.getSnapshot()).toMatchObject({ conversation_id: "conversation-b", busy: false });
  });
  it("clearing restores the authoritative empty selection before a new send", async () => {
    const h = harness(); h.set({ messages }); await h.app.refresh();
    vi.spyOn(bridge, "clearHistory").mockImplementation(async () => { h.set({ conversation_id: null, generation: 4, messages: [] }); });
    await h.app.clear(); expect(projectMessages(h.app.getSnapshot())).toEqual([]);
    await h.app.send({ message: "new", conversation_id: h.app.getSnapshot().conversation_id ?? undefined });
    expect(h.io.send).toHaveBeenCalledWith(expect.objectContaining({ conversation_id: undefined }));
  });
  it("a failed clear preserves visible history and releases mutation busy state", async () => {
    const h = harness(); h.set({ messages }); await h.app.refresh();
    vi.spyOn(bridge, "clearHistory").mockRejectedValue(new Error("database locked"));
    await expect(h.app.clear()).rejects.toThrow("database locked");
    expect(projectMessages(h.app.getSnapshot())).toHaveLength(3); expect(h.app.getSnapshot().busy).toBe(false);
  });
  it("blocks send and a second history mutation while continuation deletion is pending", async () => {
    const h = harness(); h.set({ messages }); await h.app.refresh();
    const deletion = deferred<void>(); vi.spyOn(bridge, "deleteLastMessages").mockReturnValue(deletion.promise);
    const running = h.app.continueFrom(answerTarget);
    expect(h.app.getSnapshot().busy).toBe(true);
    await expect(h.app.send({ message: "overlap" })).rejects.toThrow("history_mutation_busy");
    await expect(h.app.continueFrom(answerTarget, true)).rejects.toThrow("history_mutation_busy");
    expect(h.io.send).not.toHaveBeenCalled();
    deletion.resolve(); await running; expect(h.app.getSnapshot().busy).toBe(false);
  });
  it.each([false, true])("waits for full history before truncating (selection changes: %s)", async selectionChanges => {
    const h = harness();
    const earlier = messages.slice(0, 2);
    const completed = { ...turn("new", 2, "completed"), user_message_id: 103, assistant_message_id: 104 };
    h.set({ revision: 1, messages: earlier });
    const stop = h.app.subscribe(() => {});
    try {
      const cached = await h.app.refresh();
      const stale = deferred<ChatViewSnapshot>();
      const read = deferred<ChatViewSnapshot>();
      vi.mocked(h.io.read).mockReturnValueOnce(stale.promise).mockReturnValueOnce(read.promise);
      h.emit(completed);
      expect(projectMessages(h.app.getSnapshot()).map(message => message.id)).toEqual([101, 102, 104]);
      const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
      const continuing = h.app.continueFrom(answerTarget);

      expect(remove).not.toHaveBeenCalled();
      const saved = {
        ...cached,
        revision: 2,
        generation: selectionChanges ? 5 : cached.generation,
        turns: [completed],
        conversation_history_revision: 3,
        messages: persistedTurnMessages,
      };
      h.set(saved);
      read.resolve(saved);
      stale.resolve(cached);
      await continuing;
      if (selectionChanges) expect(remove).not.toHaveBeenCalled();
      else expect(remove).toHaveBeenCalledExactlyOnceWith(2, "conversation-a", 104, { generation: 3, historyRevision: 3, keepThroughId: 102 });
    } finally {
      stop();
    }
  });
  it.each([["cancelled", 1, 103], ["error", 2, 104]] as const)("waits for persisted history when %s arrives before the refresh", async (status, count, tail) => {
    const h = harness();
    const earlier = messages.slice(0, 2);
    const streaming = { ...turn("new", 2), user_message_id: 103 };
    h.set({ revision: 2, messages: earlier, busy: true, turns: [streaming] });
    const stop = h.app.subscribe(() => {});
    try {
      const cached = await h.app.refresh();
      const stale = deferred<ChatViewSnapshot>();
      const read = deferred<ChatViewSnapshot>();
      vi.mocked(h.io.read).mockReturnValueOnce(stale.promise).mockReturnValueOnce(read.promise);
      const refreshing = h.app.refresh();
      const terminal = { ...streaming, revision: 3, status };
      h.emit(terminal);
      expect(h.app.getSnapshot().busy).toBe(false);

      const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
      const continuing = h.app.continueFrom(answerTarget);
      const savedMessages = status === "error"
        ? [...persistedTurnMessages.slice(0, 3), { ...persistedTurnMessages[3], content: "partial answer" }]
        : persistedTurnMessages.slice(0, 3);
      const saved = { ...cached, revision: 3, conversation_history_revision: 4, busy: false, messages: savedMessages, turns: [terminal] };
      h.set(saved);
      stale.resolve(cached);
      await refreshing;
      expect(remove).not.toHaveBeenCalled();
      read.resolve(saved);
      await continuing;
      expect(remove).toHaveBeenCalledExactlyOnceWith(count, "conversation-a", tail, { generation: 3, historyRevision: 4, keepThroughId: 102 });
    } finally {
      stop();
    }
  });
  it.each([false, true])("preserves a later pet turn completed during the click's history read (hidden: %s)", async hidden => {
    const h = harness();
    const earlier = messages.slice(0, 2);
    h.set({ messages: earlier, revision: 1 });
    const stop = h.app.subscribe(() => {});
    try {
      const cached = await h.app.refresh();
      const terminal = { ...turn("new", 2, "completed"), completion_revision: 2, user_message_id: 103, assistant_message_id: 104 };
      const pet = { ...turn("pet", 4, "completed"), completion_revision: 4, hidden, user_message_id: hidden ? null : 105, assistant_message_id: 106 };
      const stale = deferred<ChatViewSnapshot>();
      const read = deferred<ChatViewSnapshot>();
      vi.mocked(h.io.read).mockReturnValueOnce(stale.promise).mockReturnValueOnce(read.promise);
      h.emit(terminal);
      const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
      const continuing = h.app.continueFrom(answerTarget);
      const rejected = expect(continuing).rejects.toThrow("Conversation history changed before deletion");
      const saved = {
        ...cached, revision: 4, conversation_history_revision: 5, turns: [terminal, pet],
        messages: [
          ...persistedTurnMessages,
          ...(hidden ? [] : [{ id: 105, role: "user", content: "pet prompt", created_at: "now", metadata: '{"client_request_id":"pet"}' }]),
          { id: 106, role: "assistant", content: "pet reply", created_at: "now", metadata: '{"turn_id":"turn_pet"}' },
        ],
      };
      h.set(saved);
      h.emit(pet);
      read.resolve(saved);
      stale.resolve(cached);
      await rejected;
      expect(remove).not.toHaveBeenCalled();
      expect(h.app.getSnapshot().messages).toEqual(saved.messages);
    } finally {
      stop();
    }
  });
  it("does not truncate a pet reply already in SQLite when its terminal event arrives after the click", async () => {
    const h = harness();
    const pet = { ...turn("pet", 3, "completed"), completion_revision: 3, hidden: true, user_message_id: null, assistant_message_id: 103 };
    h.set({
      revision: 1,
      messages: [...messages.slice(0, 2), { ...messages[2], role: "assistant", metadata: '{"turn_id":"turn_pet"}' }],
    });
    await h.app.refresh();
    const read = deferred<ChatViewSnapshot>();
    vi.mocked(h.io.read).mockReturnValueOnce(read.promise);
    const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
    const continuing = h.app.continueFrom(answerTarget);
    const saved = { ...h.app.getSnapshot(), busy: false, revision: 3, turns: [pet] };
    h.set(saved);
    read.resolve(saved);
    await expect(continuing).rejects.toThrow("Conversation history changed before deletion");
    expect(remove).not.toHaveBeenCalled();
  });
  it.each([editTarget, answerTarget])("keeps trailing legacy tool results for the retained reply (selected $messageId)", async target => {
    const h = harness();
    const tool = { id: 103, role: "tool", content: "kept result", metadata: '{"turn_id":"kept"}', created_at: "now" };
    h.set({ messages: [
      messages[0], { ...messages[1], metadata: '{"turn_id":"kept"}' }, tool,
      { ...tool, id: 104, content: "later result", metadata: '{"turn_id":"later"}' },
    ] });
    await h.app.refresh();
    const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
    await h.app.continueFrom(target);
    expect(remove).toHaveBeenCalledExactlyOnceWith(0, "conversation-a", 102, { generation: 3, historyRevision: 1, keepThroughId: 103 });
  });
  it.each(["persisted owner", "journal owner", "legacy rows"])(
    "continues from a prompt with only native tool results (%s)", async ownership => {
      const h = harness();
      const owner = ownership === "persisted owner" ? { user_message_id: 101 } : {};
      const toolOnly = { ...turn("tool_only", 2, "completed"), text: "", user_message_id: 101 };
      const ownedRows = [
        { ...messages[1], content: "", metadata: JSON.stringify({ type: "assistant_tool_calls", turn_id: toolOnly.turn_id, ...owner }) },
        { ...messages[2], role: "tool", content: "kept result", metadata: JSON.stringify({ type: "tool_result", turn_id: toolOnly.turn_id, ...owner }) },
      ];
      h.set({
        revision: 2,
        messages: [messages[0], ...ownedRows, { ...messages[1], id: 104, content: "later hidden reply", metadata: '{"turn_id":"turn_hidden"}' }],
        turns: ownership === "journal owner" ? [toolOnly] : [],
      });
      await h.app.refresh();
      const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
      await h.app.continueFrom(editTarget);
      expect(remove).toHaveBeenCalledExactlyOnceWith(1, "conversation-a", 104, { generation: 3, historyRevision: 1, keepThroughId: 103 });
    },
  );
  it.each([true, false])("does not retain a hidden tool-only turn after an unanswered prompt (saved owner: %s)", async savedOwner => {
    const h = harness();
    const hidden = { ...turn("hidden", 2, "completed"), text: "", hidden: true, user_message_id: null };
    h.set({
      revision: 2,
      messages: [messages[0],
        { ...messages[1], content: "", metadata: JSON.stringify({ type: "assistant_tool_calls", turn_id: hidden.turn_id, ...(savedOwner ? { user_message_id: null } : {}) }) },
        { ...messages[2], role: "tool", content: "later result", metadata: JSON.stringify({ turn_id: hidden.turn_id }) },
      ],
      turns: savedOwner ? [] : [hidden],
    });
    await h.app.refresh();
    const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
    await h.app.continueFrom(editTarget);
    expect(remove).toHaveBeenCalledExactlyOnceWith(0, "conversation-a", 101, { generation: 3, historyRevision: 1, keepThroughId: 101 });
  });
  it.each([
    { selected: "desktop prompt", selectedId: 101, telegramId: 102, callId: 103 },
    { selected: "desktop prompt with a saved draft", selectedId: 101, telegramId: 103, callId: 104, replyId: 102 },
    { selected: "desktop reply", selectedId: 102, telegramId: 103, callId: 104, replyId: 102 },
    { selected: "interleaved Telegram prompt", selectedId: 103, telegramId: 103, callId: 102, telegramAnswerId: 104 },
    { selected: "interleaved Telegram reply", selectedId: 104, telegramId: 103, callId: 102, telegramAnswerId: 104 },
  ])("refuses to split a desktop tool exchange when continuing from the $selected", async ({
    selectedId, telegramId, callId, replyId, telegramAnswerId = 106,
  }) => {
    const h = harness();
    // Telegram writes a plain user row into the same history while the desktop
    // turn is generating. Only the native tool rows record their prompt ID.
    const rows = [
      messages[0],
      { metadata: null, id: telegramId, role: "user", content: "Telegram question", created_at: "now" },
      { id: callId, role: "assistant", content: "", created_at: "now",
        metadata: '{"type":"assistant_tool_calls","turn_id":"desktop","user_message_id":101}' },
      { id: 105, role: "tool", content: "desktop tool result", created_at: "now",
        metadata: '{"type":"tool_result","turn_id":"desktop","user_message_id":101}' },
      { metadata: null, id: telegramAnswerId, role: "assistant", content: "Telegram answer", created_at: "now" },
    ];
    if (replyId !== undefined) {
      rows.push({ id: replyId, role: "assistant", content: "desktop answer", created_at: "now",
        metadata: '{"turn_id":"desktop"}' });
    }
    rows.sort((left, right) => left.id - right.id);
    h.set({ messages: rows });
    await h.app.refresh();
    const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
    await expect(h.app.continueFrom({ ...editTarget, messageId: selectedId })).rejects.toThrow("history_turns_interleaved");
    expect(remove).not.toHaveBeenCalled();
    expect(h.app.getSnapshot()).toMatchObject({ busy: false, messages: rows });
  });
  it.each([
    { ordering: "desktop reply before its tools", replyId: 103, callId: 104, resultId: 105 },
    { ordering: "desktop reply after its tools", replyId: 105, callId: 103, resultId: 104 },
    { ordering: "desktop reply with only journal ownership", replyId: 103 },
    { ordering: "desktop reply linked by journal message ID", replyId: 103, omitTurnId: true },
  ])("preserves the Telegram reply when the candidate is a $ordering", async ({
    replyId, callId, resultId, omitTurnId,
  }) => {
    const h = harness();
    const desktop = { ...turn("desktop", 2, "completed"), user_message_id: 101, assistant_message_id: replyId };
    const telegramAnswer = { metadata: null, id: 106, role: "assistant", content: "Telegram answer", created_at: "now" };
    const rows = [
      messages[0],
      { metadata: null, id: 102, role: "user", content: "Telegram question", created_at: "now" },
      { id: replyId, role: "assistant", content: "desktop answer", created_at: "now",
        metadata: omitTurnId ? null : JSON.stringify({ turn_id: desktop.turn_id }) },
      telegramAnswer,
    ];
    if (callId !== undefined && resultId !== undefined) {
      rows.push(
        { id: callId, role: "assistant", content: "", created_at: "now",
          metadata: JSON.stringify({ type: "assistant_tool_calls", turn_id: desktop.turn_id, user_message_id: 101 }) },
        { id: resultId, role: "tool", content: "desktop tool result", created_at: "now",
          metadata: JSON.stringify({ type: "tool_result", turn_id: desktop.turn_id, user_message_id: 101 }) },
      );
    }
    rows.sort((left, right) => left.id - right.id);
    h.set({ messages: rows, revision: 2, turns: callId === undefined ? [desktop] : [] });
    await h.app.refresh();
    const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
    await expect(h.app.continueFrom({ ...editTarget, messageId: 102 })).rejects.toThrow("history_turns_interleaved");
    expect(remove).not.toHaveBeenCalled();
    expect(h.app.getSnapshot()).toMatchObject({ busy: false, messages: rows });
  });
  it.each([
    { messageId: 101, count: 3, keepThroughId: 104 },
    { messageId: 105, count: 1, keepThroughId: 106 },
  ])("continues from $messageId when Telegram writes after the desktop tool exchange", async ({
    messageId, count, keepThroughId,
  }) => {
    const h = harness();
    h.set({ messages: [
      messages[0],
      { ...messages[1], metadata: '{"turn_id":"desktop"}' },
      { id: 103, role: "assistant", content: "", created_at: "now",
        metadata: '{"type":"assistant_tool_calls","turn_id":"desktop","user_message_id":101}' },
      { id: 104, role: "tool", content: "desktop tool result", created_at: "now",
        metadata: '{"type":"tool_result","turn_id":"desktop","user_message_id":101}' },
      { metadata: null, id: 105, role: "user", content: "Telegram question", created_at: "now" },
      { metadata: null, id: 106, role: "assistant", content: "Telegram answer", created_at: "now" },
      { metadata: null, id: 107, role: "user", content: "later question", created_at: "now" },
    ] });
    await h.app.refresh();
    const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
    await h.app.continueFrom({ ...editTarget, messageId });
    expect(remove).toHaveBeenCalledExactlyOnceWith(count, "conversation-a", 107, {
      generation: 3, historyRevision: 1, keepThroughId,
    });
  });
  it("can continue from a vision context row before its own tool turn", async () => {
    const h = harness();
    h.set({ messages: [
      { id: 100, role: "context", content: "camera context", created_at: "now", metadata: '{"turn_id":"desktop"}' },
      messages[0],
      { id: 102, role: "assistant", content: "", created_at: "now",
        metadata: '{"type":"assistant_tool_calls","turn_id":"desktop","user_message_id":101}' },
      { id: 103, role: "tool", content: "desktop tool result", created_at: "now",
        metadata: '{"type":"tool_result","turn_id":"desktop","user_message_id":101}' },
    ] });
    await h.app.refresh();
    const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
    await h.app.continueFrom({ ...editTarget, messageId: 100 });
    expect(remove).toHaveBeenCalledExactlyOnceWith(1, "conversation-a", 101, {
      generation: 3, historyRevision: 1, keepThroughId: 100,
    });
  });
  it("regenerates from a restored turn with the selected image and without the original camera frame", async () => {
    const h = harness();
    const images = ["http://127.0.0.1:1234/vision/test.png"];
    const cameraFrame = "data:image/jpeg;base64,Y2FtZXJh";
    await h.app.refresh();
    const completion = h.pending();
    const sending = h.app.send({ message: "original A", images, camera_frame: cameraFrame, client_request_id: "image-turn" });
    expect(projectMessages(h.app.getSnapshot())).toEqual(import.meta.env.MODE === "steam" ? [] : [
      { role: "user", text: "original A", images, clientRequestId: "image-turn" },
    ]);
    h.set({ revision: 2, messages: [{ ...messages[0], metadata: JSON.stringify({ client_request_id: "image-turn" }) }, messages[1]], turns: [{ ...turn("image-turn", 2, "completed"), user_message_id: 101, images }] });
    completion.resolve(chatReply({ status: "completed", conversation_id: "conversation-a", text: "answer A" }));
    await sending;
    const reopened = h.newWindow(); await reopened.refresh();
    const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
    const replacement = h.pending();
    const running = reopened.continueFrom(answerTarget, true, { allow_image_gen: true });
    await vi.waitFor(() => expect(h.io.send).toHaveBeenCalledTimes(2));
    expect(remove).not.toHaveBeenCalled();
    expect(h.io.send).toHaveBeenNthCalledWith(2, expect.objectContaining({
      message: "original A", images, regenerate: true, conversation_id: "conversation-a",
      character_id: "character-a", conversation_generation: 3, allow_image_gen: true,
      regenerate_reply: { assistant_message_id: 102, expected_tail_message_id: 102, expected_history_revision: 1 },
    }));
    expect(vi.mocked(h.io.send).mock.lastCall?.[0]).not.toHaveProperty("camera_frame");
    expect(projectMessages(reopened.getSnapshot()).map(message => message.id)).toEqual([101, 102]);
    replacement.resolve(chatReply({ status: "completed", conversation_id: "conversation-a", text: "answer B" }));
    await running;
  });
  it.each([{ conversation_id: "conversation-b" }, { character_id: "character-b" }, { generation: 5 }])("does not regenerate if the selection changes during the history read to %o", async selection => {
    const h = harness(); h.set({ messages }); await h.app.refresh();
    const read = deferred<ChatViewSnapshot>();
    vi.mocked(h.io.read).mockReturnValueOnce(read.promise);
    const running = h.app.continueFrom(answerTarget, true);
    h.set(selection);
    read.resolve({ ...h.app.getSnapshot(), ...selection });
    await running;
    expect(h.io.send).not.toHaveBeenCalled();
  });
  it.each([true, false])("only submits the latest overlapping regeneration (older read finishes first: %s)", async olderFirst => {
    const h = harness();
    h.set({ messages });
    const before = await h.app.refresh();
    const older = deferred<ChatViewSnapshot>();
    const newer = deferred<ChatViewSnapshot>();
    vi.mocked(h.io.read).mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const first = h.app.continueFrom(answerTarget, true, { client_request_id: "first" });
    const second = h.app.continueFrom(answerTarget, true, { client_request_id: "second" });
    if (olderFirst) {
      older.resolve(before);
      await first;
      expect(h.io.send).not.toHaveBeenCalled();
    }
    newer.resolve(before);
    await second;
    older.resolve(before);
    await first;
    expect(h.io.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ client_request_id: "second" }));
  });
  it("rejects regeneration when a pet turn finishes after the click and before the history read", async () => {
    const h = harness();
    h.set({ messages: messages.slice(0, 2) });
    const before = await h.app.refresh();
    const read = deferred<ChatViewSnapshot>();
    vi.mocked(h.io.read).mockReturnValueOnce(read.promise);
    const running = h.app.continueFrom(answerTarget, true);
    const after = {
      ...before, busy: false, revision: 2, conversation_history_revision: 3,
      messages: [...messages, { metadata: null, id: 104, role: "assistant", content: "pet reply", created_at: "now" }],
    };
    h.set(after);
    read.resolve(after);

    await expect(running).rejects.toThrow("Conversation history changed before retry");
    expect(h.io.send).not.toHaveBeenCalled();
    expect(projectMessages(h.app.getSnapshot()).map(message => message.id)).toEqual([101, 102, 103, 104]);
  });
  it("rejects a regeneration click on a rendered history older than the application snapshot", async () => {
    const h = harness();
    h.set({ messages, conversation_history_revision: 2 });
    await h.app.refresh();

    await expect(h.app.continueFrom({ ...answerTarget, historyRevision: 1 }, true)).rejects.toThrow("Conversation history changed before retry");
    expect(h.io.send).not.toHaveBeenCalled();
  });
  it.each(["chat_turn_busy", "Conversation history changed before retry"])("leaves the saved reply visible when regeneration is rejected with %s", async error => {
    const h = harness(); h.set({ messages }); await h.app.refresh();
    const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
    vi.mocked(h.io.send).mockRejectedValueOnce(new Error(error));
    await expect(h.app.continueFrom(answerTarget, true)).rejects.toThrow(error);
    expect(remove).not.toHaveBeenCalled();
    expect(h.io.send).toHaveBeenCalledOnce();
    expect(projectMessages(h.app.getSnapshot()).map(message => message.id)).toEqual([101, 102, 103]);
  });

  it("retries a saved failure from its exact prompt after the journal is gone", async () => {
    const h = harness();
    const diagnostic = {
      id: 104, role: "system", content: "second model round failed", created_at: "now",
      metadata: JSON.stringify({ type: "failure_event", user_message_id: 101,
        event: { character_id: "character-a", conversation_id: "conversation-a", turn_id: "failed" } }),
    };
    // Includes both a partial reply and a nearer but unrelated user row.
    h.set({ messages: [...messages, diagnostic] });
    await h.app.refresh();
    expect(projectMessages(h.app.getSnapshot()).find(message => message.id === diagnostic.id)).toMatchObject({ canRetryFailure: true });
    const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
    await h.app.continueFrom({ ...answerTarget, messageId: diagnostic.id }, true);
    expect(remove).not.toHaveBeenCalled();
    expect(h.io.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      message: "original A", regenerate: true, conversation_id: "conversation-a", conversation_generation: 3,
      retry_failure: { diagnostic_message_id: diagnostic.id, expected_tail_message_id: diagnostic.id, expected_history_revision: 1 },
    }));
  });

  it.each([null, undefined, 999])("cannot retry a failure with no matching prompt (%s)", async userMessageId => {
    const h = harness();
    const diagnostic = {
      id: 104, role: "system", content: "model failed", created_at: "now",
      metadata: JSON.stringify({ type: "failure_event", user_message_id: userMessageId,
        event: { character_id: "character-a", conversation_id: "conversation-a", turn_id: "turn_failed" } }),
    };
    h.set({ messages: [...messages, diagnostic], turns: userMessageId === null
      ? [{ ...turn("failed", 2, "error"), hidden: true, user_message_id: null }] : [] });
    await h.app.refresh();
    expect(projectMessages(h.app.getSnapshot()).find(message => message.id === diagnostic.id)).toMatchObject({ canRetryFailure: false });
    const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
    await h.app.continueFrom({ ...answerTarget, messageId: diagnostic.id }, true);
    expect(remove).not.toHaveBeenCalled();
    expect(h.io.send).not.toHaveBeenCalled();
  });
});

describe("regeneration prompt provenance", () => {
  const images = ["http://127.0.0.1:1234/vision/test.png"];
  const user = { ...messages[0], metadata: JSON.stringify({ client_request_id: "original", attachment_count: 1 }) };
  const assistant = { ...messages[1], metadata: JSON.stringify({ type: "assistant_reply", user_message_id: 101, turn_id: "turn_original" }) };
  const original = { ...turn("original", 2, "completed"), user_message_id: 101, assistant_message_id: 102, images };
  const diagnostic = { id: 104, role: "system", content: "model failed", created_at: "now", metadata: JSON.stringify({
    type: "failure_event", user_message_id: 101, event: { character_id: "character-a", conversation_id: "conversation-a", turn_id: "failed" },
  }) };
  it.each(["regenerate", "retry"])("rejects %s when the saved images cannot be recovered", async mode => {
    const h = harness();
    h.set({ messages: [user, mode === "regenerate" ? assistant : diagnostic], turns: [] });
    await h.app.refresh();
    const remove = vi.spyOn(bridge, "deleteLastMessages").mockResolvedValue(undefined);
    await expect(h.app.continueFrom({ ...answerTarget, messageId: mode === "regenerate" ? 102 : 104 }, true)).rejects.toThrow("regeneration_attachments_unavailable");
    expect(h.io.send).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(h.app.getSnapshot().messages).toHaveLength(2);
  });
  it("cannot replay the ambiguous legacy image-only placeholder without a surviving image", async () => {
    const h = harness(); h.set({ messages: [{ ...messages[0], content: "(image attached)" }, assistant] }); await h.app.refresh();
    await expect(h.app.continueFrom(answerTarget, true)).rejects.toThrow("regeneration_attachments_unavailable");
    expect(h.io.send).not.toHaveBeenCalled();
  });
  it("keeps a known text-only literal editable and regeneratable", async () => {
    const h = harness(); h.set({ messages: [{ ...user, content: "(image attached)", metadata: JSON.stringify({ attachment_count: 0 }) }, assistant] }); await h.app.refresh();
    await h.app.continueFrom(answerTarget, true);
    expect(h.io.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "(image attached)" }));
  });
  it("still regenerates with the same retained images", async () => {
    const h = harness(); h.set({ messages: [user, assistant], turns: [original], revision: 2 }); await h.app.refresh();
    await h.app.continueFrom(answerTarget, true);
    expect(h.io.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: user.content, images }));
  });
  it.each([true, false])("does not submit an earlier question for a proactive reply (legacy = %s)", async legacy => {
    const h = harness();
    const metadata = legacy ? { turn_id: "turn_hidden" } : { type: "assistant_reply", user_message_id: null, turn_id: "turn_hidden" };
    const proactive = { ...assistant, content: "Good morning!", id: 104, metadata: JSON.stringify(metadata) };
    h.set({ messages: [user, assistant, proactive], turns: legacy
      ? [{ ...turn("hidden", 2, "completed"), assistant_message_id: 104, user_message_id: null, hidden: true }] : [], revision: 2 });
    await h.app.refresh();
    await expect(h.app.continueFrom({ ...answerTarget, messageId: 104 }, true)).rejects.toThrow("regeneration_prompt_unavailable");
    expect(h.io.send).not.toHaveBeenCalled();
  });
  it("does not silently pick a different user row when a saved reply names its actual prompt", async () => {
    const h = harness(); h.set({ messages: [messages[0], { ...messages[2], id: 102 }, { ...assistant, id: 104 }] }); await h.app.refresh();
    await expect(h.app.continueFrom({ ...answerTarget, messageId: 104 }, true)).rejects.toThrow("regeneration_prompt_unavailable");
    expect(h.io.send).not.toHaveBeenCalled();
  });
});
