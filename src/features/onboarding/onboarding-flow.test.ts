// pattern: Functional Core

import { describe, expect, test } from "vitest";
import {
  continueOnboarding,
  createOnboardingDraft,
  deserializeOnboardingDraft,
  dismissOnboarding,
  onboardingFlowReducer,
  resumeOnboarding,
  serializeOnboardingDraft,
  shouldOpenOnboarding,
  type OnboardingDraft,
} from "./onboarding-flow";

function configureThroughProvider(): OnboardingDraft {
  let draft = createOnboardingDraft();
  draft = onboardingFlowReducer(draft, { type: "select-language", language: "en" });
  draft = onboardingFlowReducer(draft, { type: "select-character", characterId: "kokoro" });
  return onboardingFlowReducer(draft, {
    type: "configure-provider",
    providerId: "ollama",
  });
}

describe("onboarding flow", () => {
  test("continues from the first incomplete persisted step", () => {
    const draft = configureThroughProvider();

    expect(draft.step).toBe("connection-test");
    expect(continueOnboarding(draft)).toMatchObject({
      step: "connection-test",
      language: "en",
      characterId: "kokoro",
      providerId: "ollama",
    });
  });

  test("retries a failed connection test without losing configured values", () => {
    const configured = configureThroughProvider();
    const failed = onboardingFlowReducer(configured, {
      type: "connection-test-failed",
      error: "provider unavailable",
    });
    const retried = onboardingFlowReducer(failed, { type: "retry" });

    expect(retried).toMatchObject({
      step: "connection-test",
      language: "en",
      characterId: "kokoro",
      providerId: "ollama",
      connectionTest: { status: "idle", error: null },
    });
  });

  test("returns to provider editing after a failed connection test", () => {
    const configured = configureThroughProvider();
    const failed = onboardingFlowReducer(configured, {
      type: "connection-test-failed",
      error: "provider unavailable",
    });
    const editing = onboardingFlowReducer(failed, { type: "edit-provider" });

    expect(editing).toMatchObject({
      step: "provider",
      providerId: "ollama",
      connectionTest: { status: "error", error: "provider unavailable" },
    });
  });

  test.each(["connection-test-failed", "connection-test-succeeded"] as const)(
    "resumes the provider editor after %s, even when a previous provider was saved", event => {
      const configured = configureThroughProvider();
      const checked = onboardingFlowReducer(configured, event === "connection-test-failed"
        ? { type: event, error: "unavailable" } : { type: event });
      const editing = onboardingFlowReducer(checked, { type: "edit-provider" });
      const resumed = resumeOnboarding(dismissOnboarding(editing));
      expect(resumed).toMatchObject({ step: "provider", providerId: "ollama", dismissed: false });
    });

  test("dismissal preserves the draft and resume returns to its step", () => {
    const configured = configureThroughProvider();
    const dismissed = dismissOnboarding(configured);
    const resumed = resumeOnboarding(dismissed);

    expect(dismissed).toMatchObject({
      dismissed: true,
      language: "en",
      characterId: "kokoro",
      providerId: "ollama",
    });
    expect(resumed).toMatchObject({
      dismissed: false,
      step: "connection-test",
      language: "en",
      characterId: "kokoro",
      providerId: "ollama",
    });
  });

  test("does not reopen a dismissed incomplete draft on restart", () => {
    const configured = configureThroughProvider();
    const dismissed = dismissOnboarding(configured);

    expect(shouldOpenOnboarding(null, dismissed)).toBe(false);
    expect(shouldOpenOnboarding("in-progress", dismissed)).toBe(false);
  });

  test("round-trips a draft through its serializable representation", () => {
    const draft = configureThroughProvider();
    const restored = deserializeOnboardingDraft(serializeOnboardingDraft(draft));

    expect(restored).toEqual(draft);
  });

  test("does not complete until the first chat reply succeeds", () => {
    let draft = configureThroughProvider();
    draft = onboardingFlowReducer(draft, { type: "connection-test-succeeded" });
    draft = onboardingFlowReducer(draft, { type: "chat-started" });
    draft = onboardingFlowReducer(draft, { type: "chat-failed", error: "request failed" });

    expect(draft.completed).toBe(false);
    expect(draft.step).toBe("chat");
    expect(draft.chat.error).toBe("request failed");

    const completed = onboardingFlowReducer(draft, {
      type: "first-reply-succeeded",
      reply: "Hello!",
    });

    expect(completed).toMatchObject({
      completed: true,
      dismissed: false,
      step: "chat",
      chat: { status: "success", reply: "Hello!", error: null },
    });
  });

  test("keeps incomplete setup out of chat even when success events arrive early", () => {
    const draft = onboardingFlowReducer(createOnboardingDraft(), {
      type: "connection-test-succeeded",
    });

    expect(draft).toMatchObject({
      completed: false,
      step: "language",
      connectionTest: { status: "idle", error: null },
    });
  });

  test("rejects persisted drafts with empty required selections", () => {
    const draft = serializeOnboardingDraft(configureThroughProvider());
    const parsed = JSON.parse(draft) as Record<string, unknown>;

    for (const field of ["language", "characterId", "providerId"] as const) {
      expect(
        deserializeOnboardingDraft(JSON.stringify({ ...parsed, [field]: "" })),
        `expected empty ${field} to be rejected`,
      ).toBeNull();
    }
  });
});

test("keeps an explicitly skipped walkthrough closed on restart", () => {
  expect(shouldOpenOnboarding("skipped", null)).toBe(false);
});
