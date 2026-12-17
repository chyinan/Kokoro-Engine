import { afterEach, expect, it, vi } from "vitest";
import * as channel from "./distribution";
import { moderationCode, moderationMessage } from "./moderation";

function setSteam(enabled: boolean) {
  vi.spyOn(channel, "distribution", "get").mockReturnValue({
    ...channel.distribution, channel: enabled ? "steam" : "community", restrictExplicitContent: enabled,
  });
}

afterEach(() => { vi.restoreAllMocks(); });

it("recognizes typed and wrapped Steam failures without returning private text", () => {
  setSteam(true);
  expect(moderationCode({ code: "ContentBlocked", message: "private text" })).toBe("content_blocked");
  expect(moderationCode({ error_code: "CONTENT_BLOCKED", error: "image_moderation_unavailable" }))
    .toBe("image_moderation_unavailable");
  expect(moderationCode(new Error("Speech error: content_blocked"))).toBe("content_blocked");
  expect(moderationMessage("image_moderation_unavailable", key => key)).toBe("chat.errors.image_moderation_unavailable");
});

it("does not inspect the user message in a journal snapshot or reclassify connection failures", () => {
  setSteam(true);
  expect(moderationCode({ message: "content_blocked", error: "provider timeout" })).toBeUndefined();
  expect(moderationCode("cannot send content_blocked diagnostic")).toBeUndefined();
});

it("keeps a Steam text checker startup failure distinct from a content rejection", () => {
  setSteam(true);
  const unavailable = "text_moderation_unavailable";
  expect(moderationCode({ code: "ContentBlocked", message: unavailable })).toBe(unavailable);
  expect(moderationCode({ error_code: "CONTENT_BLOCKED", error: unavailable, message: "private" })).toBe(unavailable);
  expect(moderationMessage(new Error(`Safety check: ${unavailable}`), key => key))
    .toBe("chat.errors.text_moderation_unavailable");
});

it("leaves community error presentation unchanged", () => {
  setSteam(false);
  expect(moderationMessage("content_blocked", key => key)).toBeUndefined();
  expect(moderationMessage({ code: "ContentBlocked", message: "text_moderation_unavailable" }, key => key)).toBeUndefined();
});
