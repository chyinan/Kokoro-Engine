import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  site: 'https://chyinan.github.io',
  base: '/Kokoro-Engine',
  trailingSlash: 'always',
  integrations: [starlight({
    title: 'Kokoro Engine',
    description: 'Kokoro Engine 简体中文使用手册',
    favicon: '/media/128x128.png',
    logo: { src: '../src-tauri/icons/128x128.png' },
    defaultLocale: 'root',
    locales: { root: { label: '简体中文', lang: 'zh-CN' } },
    social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/chyinan/Kokoro-Engine' }],
    components: {
      Hero: './src/components/Handbook.astro',
      ThemeSelect: './src/components/ThemeSelect.astro',
    },
    customCss: ['./src/styles/handbook.css'],
    sidebar: [
      { label: '开始使用', items: ['start', 'chat', 'troubleshooting'] },
      { label: '角色与陪伴', items: ['characters', 'avatars', 'memory', 'desktop'] },
      { label: '模型与服务', items: ['cloud', 'local', 'speech', 'voice-input', 'vision', 'messaging'] },
      { label: '工具与扩展', items: ['market', 'companions', 'mcp'] },
      { label: '数据与隐私', items: ['privacy', 'backup'] },
      { label: '创作者与开发者', items: ['creation', 'development'] },
    ],
  })],
});
