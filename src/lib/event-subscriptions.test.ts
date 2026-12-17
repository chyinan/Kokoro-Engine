import { expect, it, vi } from "vitest";
import { createEventSubscriptions } from "./event-subscriptions";

it("ignores queued callbacks immediately and releases each registered listener once", async () => {
  const subscriptions = createEventSubscriptions();
  const receive = vi.fn();
  const stop = vi.fn();
  let deliver!: (value: string) => void;
  await subscriptions.listen(async (handler: (value: string) => void) => {
    deliver = handler;
    return stop;
  }, receive);

  deliver("current");
  subscriptions.dispose();
  deliver("stale");
  subscriptions.dispose();

  expect(receive.mock.calls).toEqual([["current"]]);
  expect(stop).toHaveBeenCalledOnce();
});

it("isolates failed registrations and asynchronous cleanup errors from sibling listeners", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const subscriptions = createEventSubscriptions();
    const missing = new Error("registration rejected");
    const closed = new Error("window closed");
    const stop = vi.fn();
    await subscriptions.listen(async () => { throw missing; }, vi.fn());
    await subscriptions.listen(async () => async () => { throw closed; }, vi.fn());
    await subscriptions.listen(async () => stop, vi.fn());
    subscriptions.dispose();

    expect(stop).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(warn).toHaveBeenCalledWith(expect.any(String), missing);
    expect(warn).toHaveBeenCalledWith(expect.any(String), closed);
  } finally {
    warn.mockRestore();
  }
});
