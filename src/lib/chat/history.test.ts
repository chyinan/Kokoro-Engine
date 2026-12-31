// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildChatMessagesFromConversation } from "./history";

function row(id: number, role: string, content: string, metadata: Record<string, unknown> | null = null) {
  return { id, role, content, created_at: "now", metadata: metadata && JSON.stringify(metadata) };
}

describe("saved tool-only history order", () => {
  it("keeps each tool group with its original conversation, including later replies and multiple results", () => {
    const saved = [
      row(1, "user", "What time is it?"),
      row(2, "assistant", "", { type: "assistant_tool_calls", turn_id: "first" }),
      row(3, "tool", "12:00", { turn_id: "first", tool_name: "get_time" }),
      row(4, "tool", "Wednesday", { turn_id: "first", tool_name: "get_day" }),
      row(5, "user", "Tell me a joke"),
      row(6, "assistant", "A clever joke", { turn_id: "second" }),
      row(7, "tool", "first result", { turn_id: "third", tool_name: "get_time" }),
      row(8, "tool", "next result", { turn_id: "fourth", tool_name: "get_day" }),
    ];
    const history = buildChatMessagesFromConversation(saved);
    expect(history.map(message => [message.text, message.tools?.map(tool => tool.text)])).toEqual([
      ["What time is it?", undefined], ["", ["12:00", "Wednesday"]],
      ["Tell me a joke", undefined], ["A clever joke", undefined],
      ["", ["first result"]], ["", ["next result"]],
    ]);
  });

  it("still associates earlier and later tool rows with a real assistant reply", () => {
    const history = buildChatMessagesFromConversation([
      row(1, "user", "question"),
      row(2, "tool", "before", { turn_id: "answer", tool_name: "get_time" }),
      row(3, "assistant", "reply", { turn_id: "answer" }),
      row(4, "tool", "after", { turn_id: "answer", tool_name: "get_day" }),
    ]);
    expect(history).toHaveLength(2);
    expect(history[1]).toMatchObject({ id: 3, text: "reply", tools: [{ text: "before" }, { text: "after" }] });
  });
});
