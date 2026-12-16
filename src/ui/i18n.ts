import i18n, { type BackendModule } from 'i18next';
import { initReactI18next } from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import en from './locales/en.json';

const languages = {
    zh: () => import('./locales/zh.json'),
    'zh-TW': () => import('./locales/zh-TW.json'),
    ja: () => import('./locales/ja.json'),
    ko: () => import('./locales/ko.json'),
    ru: () => import('./locales/ru.json'),
};

// English stays available during startup and if an optional locale fails to load.
const bundledLocales: BackendModule = {
    type: 'backend',
    init() {},
    read(language, _namespace, done) {
        const load = languages[language as keyof typeof languages];
        if (!load) return done(null, {});
        void load().then(messages => done(null, messages.default), error => done(error, false));
    },
};

export const translationsReady = i18n
    .use(LanguageDetector)
    .use(bundledLocales)
    .use(initReactI18next)
    .init({
        resources: { en: { translation: en } },
        supportedLngs: ['en', ...Object.keys(languages)],
        partialBundledLanguages: true,
        fallbackLng: 'en',
        debug: import.meta.env.DEV,

        interpolation: {
            escapeValue: false, // not needed for react as it escapes by default
        },

        detection: {
            order: ['localStorage', 'navigator'],
            lookupLocalStorage: 'kokoro_app_language',
            caches: ['localStorage'],
            convertDetectedLanguage: (lng: string) => {
                const normalized = lng.toLowerCase();
                if (
                    normalized.startsWith('zh-tw') ||
                    normalized.startsWith('zh-hant') ||
                    normalized.startsWith('zh-hk') ||
                    normalized.startsWith('zh-mo')
                ) {
                    return 'zh-TW';
                }
                if (normalized === 'zh-cn' || normalized === 'zh-sg') {
                    return 'zh';
                }
                return lng;
            },
        }
    });

export default i18n;
