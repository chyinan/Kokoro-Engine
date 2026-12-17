// @vitest-environment jsdom
import { chatReply } from "../../lib/chat/__tests__/wire-fixtures";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { usePetChat, type PetChatState } from "./usePetChat";
import * as channel from "@/lib/distribution";
import { chatViewFixture as chat } from "../../lib/chat/view-test-fixture";
import type { ChatTurnSnapshot } from "../../lib/kokoro-bridge";
import { deferred } from "../../lib/chat/__tests__/harness";
import type { StreamChatResponse } from "../../lib/kokoro-bridge";
vi.mock("../../lib/chat/application", async () => ({ chatApplication: (await import("../../lib/chat/view-test-fixture")).chatViewFixture }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => {}) }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const snapshot = (status: ChatTurnSnapshot["status"] = "streaming", revision = 2): ChatTurnSnapshot => ({
 revision, client_request_id: "pet_a", turn_id: "a", character_id: "char-1", conversation_id: "conv-1", user_message_id: 1, assistant_message_id: 2,
 message: "hello", images: [], hidden: false, status, text: "complete recovered text", translation: null, tools: [], error: null,
});
describe("pet chat display adapter", () => {
 let root: Root, container: HTMLDivElement, state: PetChatState;
 function Harness() { state = usePetChat(); return null; }
 beforeEach(async () => {
  vi.clearAllMocks(); chat.reset(); chat.send.mockResolvedValue(chatReply({ status: "completed", conversation_id: "conv-1", text: "reply" }));
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  await act(async () => root.render(createElement(Harness)));
 });
 afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers(); });
 it("submits directly without ChatPanel or an acceptance handshake", async () => {
  await act(async () => state.sendMessage("  hello  "));
  expect(chat.send).toHaveBeenCalledWith({ message: "  hello  ", client_request_id: expect.stringMatching(/^pet_/), character_id: "char-1", conversation_id: "conv-1", conversation_generation: 1 });
  expect(invoke).not.toHaveBeenCalledWith("stream_chat", expect.anything(), undefined);
 });
 it("replaces rejected Steam responses with local notices, including a direct command rejection", async () => {
  const policy = vi.spyOn(channel, "distribution", "get").mockReturnValue({
    ...channel.distribution, channel: "steam", restrictExplicitContent: true,
  });
  try {
    await act(async () => chat.set({ turns: [snapshot()], busy: true }));
    vi.mocked(invoke).mockClear();
    await act(async () => chat.set({
      turns: [{ ...snapshot("error", 3), text: "private answer", error: "content_blocked" }], busy: false,
    }));
    expect(invoke).toHaveBeenCalledWith("show_bubble_window", { text: "chat.errors.content_blocked" }, undefined);
    expect(JSON.stringify(vi.mocked(invoke).mock.calls)).not.toContain("private answer");
    chat.send.mockRejectedValueOnce({ code: "ContentBlocked", message: "image_moderation_unavailable" });
    await act(async () => state.sendMessage("hello"));
    expect(invoke).toHaveBeenLastCalledWith("show_bubble_window", { text: "chat.errors.image_moderation_unavailable" }, undefined);
  } finally { policy.mockRestore(); }
 });
 it("coalesces duplicate clicks while the same user intent is in flight", async () => {
  let done!: (value: any) => void; chat.send.mockImplementationOnce(() => new Promise(resolve => { done = resolve; }));
  let first!: Promise<void>; await act(async () => { first = state.sendMessage("one"); void state.sendMessage("one"); });
  expect(chat.send).toHaveBeenCalledOnce(); done({ status: "completed" }); await first;
 });
 it("paints one bubble per frame and refreshes without resending on reconnect", async () => {
  const refresh = vi.spyOn(chat, "refresh");
  const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(21);
  try {
   await act(async () => chat.set({ turns: [snapshot()], busy: true }));
   vi.mocked(invoke).mockClear();
   await act(async () => chat.set({ turns: [{ ...snapshot("streaming", 3), text: snapshot().text + "3" }] }));
   await act(async () => chat.set({ turns: [{ ...snapshot("streaming", 4), text: snapshot().text + "34" }] }));
   expect(frame).toHaveBeenCalledOnce();
   expect(invoke).not.toHaveBeenCalled();
   await act(async () => frame.mock.calls[0][0](16));
   expect(invoke).toHaveBeenCalledExactlyOnceWith("update_bubble_text", { text: snapshot().text + "34" }, undefined);
   window.dispatchEvent(new Event("online"));
   expect(refresh).toHaveBeenCalledOnce();
   expect(chat.send).not.toHaveBeenCalled();
  } finally {
   refresh.mockRestore();
   frame.mockRestore();
  }
 });
 it("shows the recovered reply on remount and updates the same bubble on later snapshots", async () => {
  await act(async () => chat.set({ turns: [snapshot()], busy: true }));
  act(() => root.unmount());
  vi.mocked(invoke).mockClear();
  root = createRoot(container);
  await act(async () => root.render(createElement(Harness)));
  expect(invoke).toHaveBeenCalledExactlyOnceWith("show_bubble_window", { text: "complete recovered text" }, undefined);
  expect(state.isStreaming).toBe(true);
  await act(async () => chat.set({ turns: [{ ...snapshot("streaming", 3), text: "intermediate recovered text" }] }));
  expect(invoke).toHaveBeenLastCalledWith("update_bubble_text", { text: "intermediate recovered text" }, undefined);
  expect(state.isStreaming).toBe(true);
  await act(async () => chat.set({ turns: [{ ...snapshot("completed", 4), text: "final recovered text" }], busy: false }));
  expect(vi.mocked(invoke).mock.calls).toEqual([
   ["show_bubble_window", { text: "complete recovered text" }, undefined],
   ["update_bubble_text", { text: "intermediate recovered text" }, undefined],
   ["update_bubble_text", { text: "final recovered text" }, undefined],
  ]);
 });
 it("keeps the submitted reply selected when the first history read appends older pet turns", async () => {
  const response = deferred<StreamChatResponse>();
  chat.send.mockReturnValueOnce(response.promise);
  let sending!: Promise<void>;
  await act(async () => { sending = state.sendMessage("new prompt"); });
  const id = chat.send.mock.calls[0][0].client_request_id!;
  const pending = { ...snapshot("pending", 0), client_request_id: id, text: "" };
  const old = { ...snapshot("completed", 5), text: "old reply" };
  await act(async () => chat.set({ turns: [pending, old], busy: true }));
  expect(invoke).not.toHaveBeenCalledWith("update_bubble_text", expect.anything(), undefined);
  await act(async () => chat.set({ turns: [{ ...pending, status: "streaming", revision: 6, text: "new" }, old] }));
  await act(async () => {
   chat.set({ turns: [{ ...pending, status: "completed", revision: 7, text: "new reply" }, old], busy: false });
   response.resolve(chatReply({ conversation_id: "conv-1", status: "completed" }));
   await sending;
  });
  expect(vi.mocked(invoke).mock.calls.filter(([name]) => name === "update_bubble_text")).toEqual([
   ["update_bubble_text", { text: "new" }, undefined], ["update_bubble_text", { text: "new reply" }, undefined],
  ]);
 });
 it("does not concatenate replayed full snapshots", async () => {
  await act(async () => chat.set({ turns: [snapshot()] }));
  await act(async () => chat.set({ turns: [snapshot()] }));
  expect(invoke).toHaveBeenCalledExactlyOnceWith("show_bubble_window", { text: "complete recovered text" }, undefined);
 });
 it("a late speech failure does not replay the reply or restart its hide timer", async () => {
  vi.useFakeTimers();
  await act(async () => chat.set({ turns: [snapshot()] }));
  const completed = { ...snapshot("completed", 3), completion_revision: 3 };
  await act(async () => chat.set({ turns: [completed] }));
  await act(async () => vi.advanceTimersByTimeAsync(4000));
  await act(async () => chat.set({ turns: [{ ...completed, revision: 4, speech_error: "Speech failed" }] }));
  expect(vi.mocked(invoke).mock.calls).toHaveLength(2);
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(invoke).toHaveBeenCalledWith("hide_bubble_window", undefined, undefined);
 });
 it("does not present another entry's reply as a pet request", async () => {
  await act(async () => chat.set({ turns: [{ ...snapshot(), client_request_id: "interaction_a" }] }));
  expect(invoke).not.toHaveBeenCalled();
 });
 it.each(["completed", "cancelled", "error"] as const)("settles %s from recovered state without waiting for finish", async status => {
  vi.useFakeTimers(); await act(async () => chat.set({ turns: [snapshot(status)], busy: false }));
  expect(state.isStreaming).toBe(false); await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(invoke).not.toHaveBeenCalled();
 });
 it("keeps an expired reply hidden after unmount and reopen", async () => {
  vi.useFakeTimers();
  await act(async () => chat.set({ turns: [snapshot()], busy: true }));
  await act(async () => chat.set({ turns: [snapshot("completed", 3)], busy: false }));
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(invoke).toHaveBeenLastCalledWith("hide_bubble_window", undefined, undefined);
  act(() => root.unmount());
  vi.mocked(invoke).mockClear();
  root = createRoot(container);
  await act(async () => root.render(createElement(Harness)));
  await act(async () => chat.set({ turns: [{ ...snapshot("completed", 4), completion_revision: 3, speech_error: "late failure" }] }));
  await act(async () => vi.advanceTimersByTimeAsync(6000));
  expect(invoke).not.toHaveBeenCalled();
  expect(chat.send).not.toHaveBeenCalled();
 });
 it("hides the former character's reply and follows the new character", async () => {
  const old = snapshot();
  await act(async () => chat.set({ turns: [old], busy: true }));
  vi.mocked(invoke).mockClear();
  await act(async () => chat.set({ character_id: "char-2" }));
  expect(invoke).toHaveBeenCalledExactlyOnceWith("hide_bubble_window", undefined, undefined);
  const current = { ...snapshot("streaming", 3), character_id: "char-2", client_request_id: "pet_b", text: "new character reply" };
  await act(async () => chat.set({ turns: [old, current] }));
  expect(invoke).toHaveBeenLastCalledWith("show_bubble_window", { text: "new character reply" }, undefined);
  await act(async () => chat.set({ turns: [{ ...old, revision: 5, text: "late foreign text" }, current] }));
  expect(vi.mocked(invoke).mock.calls).toHaveLength(2);
 });
 it("ignores a foreign active reply on reopen even when it is newer", async () => {
  await act(async () => chat.set({ character_id: "char-2", turns: [snapshot()] }));
  act(() => root.unmount());
  vi.mocked(invoke).mockClear();
  root = createRoot(container);
  await act(async () => root.render(createElement(Harness)));
  expect(invoke).not.toHaveBeenCalled();
 });
 it("does not reopen a foreign bubble when its delayed update fails after switching away and back", async () => {
  await act(async () => chat.set({ turns: [snapshot()], busy: true }));
  const update = deferred<void>();
  vi.mocked(invoke).mockImplementationOnce(() => update.promise);
  await act(async () => chat.set({ turns: [snapshot("streaming", 3)] }));
  await act(async () => chat.set({ character_id: "char-2", turns: [snapshot("completed", 4)] }));
  await act(async () => chat.set({ character_id: "char-1" }));
  vi.mocked(invoke).mockClear();
  await act(async () => update.reject(new Error("bubble was destroyed")));
  expect(invoke).not.toHaveBeenCalled();
 });
 it("suppresses a rejected send after switching character and releases the old request selection", async () => {
  const response = deferred<StreamChatResponse>();
  chat.send.mockReturnValueOnce(response.promise);
  let sending!: Promise<void>;
  await act(async () => { sending = state.sendMessage("old character question"); });
  await act(async () => chat.set({ character_id: "char-2" }));
  vi.mocked(invoke).mockClear();
  await act(async () => { response.reject(new Error("old character failure")); await sending; });
  expect(invoke).not.toHaveBeenCalled();
  await act(async () => chat.set({ turns: [{ ...snapshot(), character_id: "char-2" }] }));
  expect(invoke).toHaveBeenCalledExactlyOnceWith("show_bubble_window", { text: "complete recovered text" }, undefined);
 });
 it("unmount does not cancel an in-flight business request", async () => {
  await act(async () => chat.set({ turns: [snapshot()], busy: true }));
  act(() => root.unmount()); expect(chat.cancel).not.toHaveBeenCalled();
  root = createRoot(container); await act(async () => root.render(createElement(Harness)));
  expect(state.isStreaming).toBe(true); expect(chat.send).not.toHaveBeenCalled();
 });
 it("displays authoritative busy rejection and permits a subsequent send", async () => {
  chat.send.mockRejectedValueOnce(new Error("chat_turn_busy"));
  await act(async () => state.sendMessage("one"));
  expect(invoke).toHaveBeenCalledWith("show_bubble_window", { text: "chat_turn_busy" }, undefined);
  await act(async () => state.sendMessage("two")); expect(chat.send).toHaveBeenCalledTimes(2);
 });
 it("ignores empty input", async () => { await state.sendMessage("  "); expect(chat.send).not.toHaveBeenCalled(); });
 it.each([
  { character_id: "char-2", conversation_id: "conv-2", generation: 2 },
  { character_id: "char-1", conversation_id: "conv-2", generation: 2 },
  { character_id: "char-1", conversation_id: "conv-1", generation: 3 },
 ])("binds a click to its rendered scope when selection changes before React renders: %j", async next => {
  const send = state.sendMessage;
  await act(async () => { chat.set(next); await send("for the visible character"); });
  expect(chat.send).toHaveBeenCalledWith(expect.objectContaining({
   character_id: "char-1", conversation_id: "conv-1", conversation_generation: 1,
  }));
 });
 it("binds an empty conversation to its selection generation", async () => {
  await act(async () => chat.set({ conversation_id: null, generation: 4 }));
  await act(async () => state.sendMessage("new conversation"));
  expect(chat.send).toHaveBeenCalledWith(expect.objectContaining({
   character_id: "char-1", conversation_id: undefined, conversation_generation: 4,
  }));
 });
 it("expires a pre-admission error after five seconds", async () => {
  vi.useFakeTimers(); chat.send.mockRejectedValueOnce(new Error("chat_turn_busy"));
  await act(async () => state.sendMessage("one"));
  await act(async () => vi.advanceTimersByTimeAsync(4999));
  expect(invoke).not.toHaveBeenCalledWith("hide_bubble_window", undefined, undefined);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(invoke).toHaveBeenLastCalledWith("hide_bubble_window", undefined, undefined);
 });
 it("an old error timer cannot hide a subsequent pending request", async () => {
  vi.useFakeTimers(); chat.send.mockRejectedValueOnce(new Error("chat_turn_busy"));
  await act(async () => state.sendMessage("one"));
  await act(async () => vi.advanceTimersByTimeAsync(4000));
  const response = deferred<StreamChatResponse>(); chat.send.mockReturnValueOnce(response.promise);
  let sending!: Promise<void>;
  await act(async () => { sending = state.sendMessage("two"); });
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(invoke).not.toHaveBeenCalledWith("hide_bubble_window", undefined, undefined);
  await act(async () => { response.reject(new Error("second failure")); await sending; });
  await act(async () => vi.advanceTimersByTimeAsync(4999));
  expect(invoke).not.toHaveBeenCalledWith("hide_bubble_window", undefined, undefined);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(invoke).toHaveBeenLastCalledWith("hide_bubble_window", undefined, undefined);
 });
 it("preserves structured backend rejection text in the bubble", async () => {
  chat.send.mockRejectedValueOnce({ code: "Chat", message: "chat_turn_busy: active request" });
  await act(async () => state.sendMessage("one"));
  expect(invoke).toHaveBeenCalledWith("show_bubble_window", { text: "chat_turn_busy: active request" }, undefined);
 });
});
