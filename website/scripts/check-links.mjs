import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { locales } from '../src/handbook.mjs';

const base = '/Kokoro-Engine/';
const pages = readdirSync('dist', { recursive: true }).filter(file => file.endsWith('.html'));
const missing = new Set();
// A missing translation silently falls back to Chinese in Starlight.
const source = 'src/content/docs';
const articles = readdirSync(source).filter(file => /\.mdx?$/.test(file));
for (const code of Object.keys(locales)) {
  if (code === 'root') continue;
  for (const file of articles) {
    if (!existsSync(join(source, code, file))) missing.add(code + '/' + file);
  }
}
for (const file of pages) {
  const html = readFileSync(join('dist', file), 'utf8');
  const page = new URL(base + file.replaceAll('\\', '/'), 'https://chyinan.github.io');
  for (const [, link] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    const url = new URL(link, page);
    if (url.origin !== page.origin) continue;
    const target = decodeURIComponent(url.pathname.slice(base.length));
    // Starlight generates alternate metadata for 404, but Pages serves a single 404.html.
    if (file === '404.html' && /^(?:[a-z-]+\/)?404\/$/.test(target)) continue;
    if (!url.pathname.startsWith(base) || !existsSync(join('dist', target, url.pathname.endsWith('/') ? 'index.html' : ''))) {
      missing.add(file + ' → ' + link);
    }
  }
}
if (missing.size) throw new Error([...missing].join('\n'));
console.log('Checked local links and assets on ' + pages.length + ' pages.');
