// @vitest-environment jsdom
import { chatReply } from "../../lib/chat/__tests__/wire-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatViewFixture as chat } from "../../lib/chat/view-test-fixture";
import { InteractionService } from "./interaction-service";
vi.mock("../../lib/chat/application", async () => {
 const { chatViewFixture } = await import("../../lib/chat/view-test-fixture");
 return { chatApplication: chatViewFixture, submitChat: (...args: unknown[]) => (chatViewFixture.send as Function)(...args) };
});
describe("InteractionService application input adapter", () => {
 let service: InteractionService;
 const controller = { playCue: vi.fn(), resolveInteractionSemanticCue: vi.fn((_gesture: string, _area: string) => null) };
 beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(10000); chat.reset(); localStorage.clear(); service = new InteractionService(); chat.send.mockResolvedValue(chatReply({ status: "completed", conversation_id: "conv-1", text: "reply" })); });
 afterEach(() => { service.destroy(); vi.useRealTimers(); });
 it("submits hidden gestures without a panel acceptance event", async () => {
  await service.handleGesture({ gesture: "tap", hitArea: "Head", consecutiveTaps: 1 }, controller);
  expect(chat.send).toHaveBeenCalledWith(expect.objectContaining({ message: "(User gently poked your head)", hidden: true, client_request_id: expect.stringMatching(/^interaction_/) }));
 });
 it("preserves gesture cooldown without creating model work", async () => {
  const gesture = { gesture: "tap" as const, hitArea: "Head", consecutiveTaps: 1 };
  await service.handleGesture(gesture, controller); await service.handleGesture(gesture, controller);
  expect(chat.send).toHaveBeenCalledOnce();
 });
 it("retains the existing single coalesced retry only after backend busy rejection", async () => {
  chat.send.mockRejectedValueOnce(new Error("chat_turn_busy"));
  await service.handleGesture({ gesture: "tap", hitArea: "Head", consecutiveTaps: 1 }, controller);
  expect(chat.send).toHaveBeenCalledOnce(); chat.set({ busy: false }); await Promise.resolve();
  expect(chat.send).toHaveBeenCalledTimes(2);
 });
 it("does not retry provider failure and permits a later gesture", async () => {
  chat.send.mockRejectedValueOnce(new Error("provider unavailable"));
  await service.handleGesture({ gesture: "tap", hitArea: "Head", consecutiveTaps: 1 }, controller);
  chat.set({ busy: false }); expect(chat.send).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(501); await service.handleGesture({ gesture: "long_press", hitArea: "Body", consecutiveTaps: 1 }, controller);
  expect(chat.send).toHaveBeenCalledTimes(2);
 });
 it("formats rapid tapping and response-language hints", async () => {
  localStorage.setItem("kokoro_response_language", "Chinese");
  for (let n = 0; n < 3; n++) { await service.handleGesture({ gesture: "tap", hitArea: "Head", consecutiveTaps: 1 }, controller); vi.advanceTimersByTime(501); }
  expect(chat.send).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringContaining("rapidly pokes") }));
  expect(chat.send).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringContaining("Respond in Chinese") }));
 });
 it("destroy drops a pending gesture without cancelling unrelated work", async () => {
  chat.send.mockRejectedValueOnce(new Error("chat_turn_busy"));
  await service.handleGesture({ gesture: "tap", hitArea: "Head", consecutiveTaps: 1 }, controller);
  service.destroy(); chat.set({ busy: false }); expect(chat.send).toHaveBeenCalledOnce(); expect(chat.cancel).not.toHaveBeenCalled();
 });
 it("binds the initial request to the view and retains that scope on busy retry", async () => {
  chat.send.mockRejectedValueOnce(new Error("chat_turn_busy"));
  await service.handleGesture({ gesture: "tap", hitArea: "Head", consecutiveTaps: 1 }, controller);
  chat.set({ busy: false });
  await Promise.resolve();
  expect(chat.send).toHaveBeenCalledTimes(2);
  for (const [request] of chat.send.mock.calls) {
   expect(request).toEqual(expect.objectContaining({ character_id: "char-1", conversation_id: "conv-1", conversation_generation: 1 }));
  }
 });
 it("drops a busy gesture on character switch instead of sending it to the new character", async () => {
  chat.send.mockRejectedValueOnce(new Error("chat_turn_busy"));
  await service.handleGesture({ gesture: "tap", hitArea: "Head", consecutiveTaps: 1 }, controller);
  chat.set({ character_id: "char-2", conversation_id: "conv-2", generation: 2, busy: false });
  await vi.advanceTimersByTimeAsync(1000);
  expect(chat.send).toHaveBeenCalledOnce();
 });
 it("drops a delayed busy rejection after selection changes, including an empty conversation becoming selected", async () => {
  chat.set({ conversation_id: null });
  let reject!: (error: Error) => void;
  chat.send.mockImplementationOnce(() => new Promise((_, no) => { reject = no; }));
  const sending = service.handleGesture({ gesture: "tap", hitArea: "Head", consecutiveTaps: 1 }, controller);
  chat.set({ conversation_id: "new-conv", generation: 2, busy: false });
  reject(new Error("chat_turn_busy"));
  await sending;
  await vi.advanceTimersByTimeAsync(1000);
  expect(chat.send).toHaveBeenCalledOnce();
  expect(chat.send).toHaveBeenCalledWith(expect.objectContaining({ character_id: "char-1", conversation_id: null, conversation_generation: 1 }));
 });
 it("recognizes ordinary rapid taps immediately but sends at most one combo after the cooldown", async () => {
  const gesture = { gesture: "tap" as const, hitArea: "Head", consecutiveTaps: 1 };
  controller.resolveInteractionSemanticCue.mockClear();
  await service.handleGesture(gesture, controller);
  await vi.advanceTimersByTimeAsync(120);
  await service.handleGesture(gesture, controller);
  await vi.advanceTimersByTimeAsync(120);
  await service.handleGesture(gesture, controller);
  expect(controller.resolveInteractionSemanticCue).toHaveBeenLastCalledWith("rapid_tap", "Head");
  expect(chat.send).toHaveBeenCalledOnce();
  // An idle notification during the cooldown may not bypass it.
  chat.set({ busy: false });
  expect(chat.send).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(259);
  expect(chat.send).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(chat.send).toHaveBeenCalledTimes(2);
  expect(chat.send).toHaveBeenLastCalledWith(expect.objectContaining({ message: "(User rapidly pokes your head 3 times)", character_id: "char-1", conversation_id: "conv-1", conversation_generation: 1 }));
 });
 it("does not accumulate tap counts across selection changes", async () => {
  const gesture = { gesture: "tap" as const, hitArea: "Head", consecutiveTaps: 1 };
  controller.resolveInteractionSemanticCue.mockClear();
  await service.handleGesture(gesture, controller);
  await vi.advanceTimersByTimeAsync(501);
  await service.handleGesture(gesture, controller);
  chat.set({ conversation_id: "conv-2", generation: 2 });
  await vi.advanceTimersByTimeAsync(501);
  await service.handleGesture(gesture, controller);
  expect(chat.send).toHaveBeenLastCalledWith(expect.objectContaining({ message: "(User gently poked your head)" }));
 });
 it("does not let a deferred rapid combo leak into another view", async () => {
  const gesture = { gesture: "tap" as const, hitArea: "Head", consecutiveTaps: 1 };
  await service.handleGesture(gesture, controller);
  await vi.advanceTimersByTimeAsync(120); await service.handleGesture(gesture, controller);
  await vi.advanceTimersByTimeAsync(120); await service.handleGesture(gesture, controller);
  expect(controller.resolveInteractionSemanticCue).toHaveBeenLastCalledWith("rapid_tap", "Head");
  chat.set({ conversation_id: "conv-2", generation: 2 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(chat.send).toHaveBeenCalledOnce();
 });
 it("resets a raw burst on a different region or a long press", async () => {
  const head = { gesture: "tap" as const, hitArea: "Head", consecutiveTaps: 1 };
  const body = { ...head, hitArea: "Body" };
  controller.resolveInteractionSemanticCue.mockClear();
  await service.handleGesture(head, controller);
  await vi.advanceTimersByTimeAsync(100); await service.handleGesture(body, controller);
  await vi.advanceTimersByTimeAsync(100); await service.handleGesture(head, controller);
  await vi.advanceTimersByTimeAsync(100); await service.handleGesture({ ...head, gesture: "long_press" }, controller);
  await vi.advanceTimersByTimeAsync(100); await service.handleGesture(head, controller);
  await vi.advanceTimersByTimeAsync(100); await service.handleGesture(head, controller);
  expect(controller.resolveInteractionSemanticCue.mock.calls.some(([gesture]) => gesture === "rapid_tap")).toBe(false);
 });

 it("coalesces multiple bursts while a request is in flight and keeps the newest combo after a busy rejection", async () => {
  let reject!: (error: Error) => void;
  chat.send.mockImplementationOnce(() => new Promise((_, no) => { reject = no; }));
  const head = { gesture: "tap" as const, hitArea: "Head", consecutiveTaps: 1 };
  const body = { ...head, hitArea: "Body" };
  const sending = service.handleGesture(head, controller);
  for (let n = 0; n < 3; n++) { await vi.advanceTimersByTimeAsync(120); await service.handleGesture(head, controller); }
  for (let n = 0; n < 3; n++) { await vi.advanceTimersByTimeAsync(120); await service.handleGesture(body, controller); }
  expect(chat.send).toHaveBeenCalledOnce();
  reject(new Error("chat_turn_busy"));
  await sending;
  await vi.advanceTimersByTimeAsync(500);
  expect(chat.send).toHaveBeenCalledTimes(2);
  expect(chat.send).toHaveBeenLastCalledWith(expect.objectContaining({ message: "(User rapidly pokes your body 3 times)" }));
 });

});
