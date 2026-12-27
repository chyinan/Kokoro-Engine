import { locales, sidebar } from './src/handbook.mjs';
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  site: 'https://chyinan.github.io',
  base: '/Kokoro-Engine',
  trailingSlash: 'always',
  integrations: [starlight({
    title: 'Kokoro Engine',
    favicon: '/media/128x128.png',
    logo: { src: '../src-tauri/icons/128x128.png' },
    defaultLocale: 'root',
    locales,
    social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/chyinan/Kokoro-Engine' }],
    components: {
      Hero: './src/components/Handbook.astro',
      LanguageSelect: './src/components/LanguageSelect.astro',
      ThemeSelect: './src/components/ThemeSelect.astro',
    },
    customCss: ['./src/styles/handbook.css'],
    sidebar,
  })],
});
