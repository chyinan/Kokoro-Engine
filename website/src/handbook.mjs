export const locales = {
  root: { lang: 'zh-CN', label: '简体中文' },
  'zh-tw': { lang: 'zh-TW', label: '繁體中文' },
  en: { lang: 'en', label: 'English' },
  ja: { lang: 'ja', label: '日本語' },
  ko: { lang: 'ko', label: '한국어' },
  ru: { lang: 'ru', label: 'Русский' },
};

const sections = [
  ['开始使用', '開始使用', 'Getting started', 'はじめに', '시작하기', 'Начало работы'],
  ['角色与陪伴', '角色與陪伴', 'Characters', 'キャラクター', '캐릭터', 'Персонажи'],
  ['模型与服务', '模型與服務', 'Models and services', 'モデルとサービス', '모델 및 서비스', 'Модели и сервисы'],
  ['工具与扩展', '工具與擴充', 'Tools and extensions', 'ツールと拡張機能', '도구 및 확장', 'Инструменты и расширения'],
  ['数据与隐私', '資料與隱私', 'Data and privacy', 'データとプライバシー', '데이터 및 개인정보', 'Данные и приватность'],
  ['创作者与开发者', '創作者與開發者', 'Creators and developers', '制作と開発', '제작자 및 개발자', 'Авторам и разработчикам'],
];

export const sidebar = [
  ['start', 'chat', 'troubleshooting'],
  ['characters', 'avatars', 'memory', 'desktop'],
  ['cloud', 'local', 'speech', 'voice-input', 'vision', 'messaging'],
  ['market', 'companions', 'mcp'],
  ['privacy', 'backup'],
  ['creation', 'development'],
].map((items, i) => ({
  label: sections[i][0],
  translations: Object.fromEntries(Object.values(locales).map(({lang}, j) => [lang, sections[i][j]])),
  items,
}));
