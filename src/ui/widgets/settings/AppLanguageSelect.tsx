import { useTranslation } from "react-i18next";
import { Select } from "@/components/ui/select";
import { APP_SETTING_KEYS, writeStringSetting } from "@/lib/app-settings";

const APP_LANGUAGE_OPTIONS = [
    { value: "en", label: "English" },
    { value: "zh", label: "简体中文" },
    { value: "zh-TW", label: "繁體中文" },
    { value: "ja", label: "日本語" },
    { value: "ko", label: "한국어" },
    { value: "ru", label: "Русский" },
];

function getAppLanguageSelectValue(language: string | undefined) {
    const normalized = language?.trim().toLowerCase() ?? "";
    if (
        normalized.startsWith("zh-tw") ||
        normalized.startsWith("zh-hant") ||
        normalized.startsWith("zh-hk") ||
        normalized.startsWith("zh-mo")
    ) {
        return "zh-TW";
    }

    const base = normalized.split("-")[0];
    return APP_LANGUAGE_OPTIONS.some(option => option.value === base) ? base : "en";
}

export function AppLanguageSelect() {
    const { t, i18n } = useTranslation();
    return (
        <div className="settings-section settings-line mb-5 flex-wrap">
            <div>
                <span className="settings-heading">{t("settings.app_language.label")}</span>
                <p className="settings-description">{t("settings.workflow.instant")}</p>
            </div>
            <Select
                value={getAppLanguageSelectValue(i18n.resolvedLanguage || i18n.language)}
                onChange={value => {
                    void i18n.changeLanguage(value);
                    writeStringSetting(APP_SETTING_KEYS.appLanguage, value);
                }}
                options={APP_LANGUAGE_OPTIONS}
                className="min-w-0 sm:max-w-[220px]"
            />
        </div>
    );
}
