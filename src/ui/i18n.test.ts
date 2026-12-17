// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
    localStorage.clear();
    vi.resetModules();
});

it("loads the selected locale and English fallback before rendering, then supports switching offline", async () => {
    localStorage.setItem("kokoro_app_language", "zh-HK");
    const { default: i18n, translationsReady } = await import("./i18n");
    await translationsReady;
    expect(i18n.resolvedLanguage).toBe("zh-TW");
    expect(i18n.hasResourceBundle("en", "translation")).toBe(true);
    expect(i18n.hasResourceBundle("ja", "translation")).toBe(false);
    for (const language of ["ja", "ko", "ru", "zh", "en", "zh-TW"]) {
        await i18n.changeLanguage(language);
        expect(i18n.resolvedLanguage).toBe(language);
        expect(i18n.t("settings.about.logo_alt")).toEqual(i18n.getResource(language, "translation", "settings.about.logo_alt"));
        expect(localStorage.getItem("kokoro_app_language")).toBe(language);
    }
});
