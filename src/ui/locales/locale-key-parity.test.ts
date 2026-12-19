// pattern: Functional Core

import { describe, expect, it } from "vitest";
import { createInstance } from "i18next";

import en from "./en.json";
import ja from "./ja.json";
import ko from "./ko.json";
import ru from "./ru.json";
import zh from "./zh.json";
import zhTw from "./zh-TW.json";

type Locale = Readonly<{
  onboarding: Readonly<{
    workflow: Readonly<{
      errors: Readonly<Record<string, string>>;
    }>;
  }>;
  chat: Readonly<{
    tool_only_completion: string;
    history: Readonly<{
      pinned: string;
      pin: string;
      unpin: string;
      [key: string]: string;
    }>;
    image: Readonly<{
      zoom_in: string;
      zoom_out: string;
      rotate: string;
      reset: string;
      [key: string]: string;
    }>;
    input: Readonly<{
      drop_image_title: string;
      drop_image_hint: string;
      [key: string]: unknown;
    }>;
  }>;
}>;

const locales: Readonly<Record<string, Locale>> = { en, zh, zhTw, ja, ko, ru };

describe("locale keys parity", () => {
  it("shows the same long-form Live2D application credit in every language", async () => {
    // Keep the publisher's prescribed text in the English fallback catalog.
    const instance = createInstance();
    const resources = Object.fromEntries(
      Object.entries({ en, zh, "zh-TW": zhTw, ja, ko, ru })
        .map(([code, translation]) => [code, { translation }]),
    );
    await instance.init({ resources, fallbackLng: "en" });
    const notice = en.settings.about.sample_notice;
    expect(notice).toContain("Live2D Inc.");
    expect(notice.split(". ").length).toBeGreaterThanOrEqual(3);
    for (const lng of Object.keys(resources)) {
      expect(instance.t("settings.about.sample_notice", { lng })).toBe(notice);
    }
  });

  it("translates the Steam safety notice and local check failures", () => {
    for (const { settings, chat } of [en, zh, zhTw, ja, ko, ru]) {
      expect(settings.about.steam_moderation.trim()).toBeTruthy();
      expect(chat.errors.content_blocked.trim()).toBeTruthy();
      expect(chat.errors.image_moderation_unavailable.trim()).toBeTruthy();
      expect(chat.errors.text_moderation_unavailable.trim()).toBeTruthy();
      expect(chat.errors.text_moderation_unavailable).not.toBe(chat.errors.content_blocked);
    }
  });

  it("credits the original VRM and its adaptation in every locale", () => {
    for (const { settings: { about, model } } of [en, zh, zhTw, ja, ko, ru]) {
      expect(about.vrm_credits).toContain("VRoid Project");
      expect(about.vrm_credits).toContain("AvatarSample_A");
      expect(about.vrm_credits).toContain("pixiv Inc.");
      expect(about.vrm_credits).toContain("Kokoro");
      expect(about.vrm_terms).toContain("VRoid");
      expect(model.vrm.loadFailed).not.toContain("Live2D");
    }
  });

  it("labels all VRM quality levels and explains the power-saving cap", () => {
    for (const { settings: { model: { vrm_quality: quality } } } of [en, zh, zhTw, ja, ko, ru]) {
      expect(quality.label.trim()).toBeTruthy();
      for (const level of ["eco", "standard", "high"] as const) {
        expect(quality[level].trim()).toBeTruthy();
        expect(quality[`${level}_desc`].trim()).toBeTruthy();
      }
      expect(quality.eco_desc).toContain("24 FPS");
    }
  });

  it("translates VRM selection, fallback and deletion in every locale", () => {
    for (const { settings: { model } } of [en, zh, zhTw, ja, ko, ru]) {
      expect(model.type.trim()).toBeTruthy();
      expect(Object.keys(model.vrm).sort()).toEqual(Object.keys(en.settings.model.vrm).sort());
      expect(Object.values(model.vrm).every(value => value.trim())).toBe(true);
      expect(model.vrm.confirmDelete).toContain("{{name}}");
      expect(model.vrm.delete).toContain("{{name}}");
    }
  });

  it("keeps the tool-only completion notice at the root chat path in every locale", () => {
    for (const [locale, messages] of Object.entries(locales)) {
      expect(messages.chat.tool_only_completion?.trim(), `${locale} missing chat.tool_only_completion`).toBeTruthy();
    }
  });

  it("keeps provider discovery errors translated in every supported locale", () => {
    const expected = Object.keys(en.onboarding.workflow.errors).sort();

    expect(expected).toContain("model_discovery");
    for (const [locale, messages] of Object.entries(locales)) {
      expect(Object.keys(messages.onboarding.workflow.errors).sort(), locale).toEqual(expected);
    }
  });

  it("keeps conversation pin keys translated in every supported locale", () => {
    const expectedKeys = ["pinned", "pin", "unpin"];
    for (const [locale, messages] of Object.entries(locales)) {
      for (const key of expectedKeys) {
        expect(messages.chat.history[key], `${locale} missing chat.history.${key}`).toBeTruthy();
      }
    }
  });

  it("keeps chat image and dropzone keys translated in every supported locale", () => {
    const expectedImageKeys = ["zoom_in", "zoom_out", "rotate", "reset"];
    for (const [locale, messages] of Object.entries(locales)) {
      for (const key of expectedImageKeys) {
        expect(messages.chat.image[key], `${locale} missing chat.image.${key}`).toBeTruthy();
      }
      expect(messages.chat.input.drop_image_title, `${locale} missing chat.input.drop_image_title`).toBeTruthy();
      expect(messages.chat.input.drop_image_hint, `${locale} missing chat.input.drop_image_hint`).toBeTruthy();
    }
  });
});
