import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const base = '/Kokoro-Engine/';
const pages = readdirSync('dist', { recursive: true }).filter(file => file.endsWith('.html'));
const missing = new Set();
for (const file of pages) {
  const html = readFileSync(join('dist', file), 'utf8');
  const page = new URL(base + file.replaceAll('\\', '/'), 'https://chyinan.github.io');
  for (const [, link] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    const url = new URL(link, page);
    if (url.origin !== page.origin) continue;
    const target = decodeURIComponent(url.pathname.slice(base.length));
    if (file === "404.html" && target === "404/") continue; // Astro emits a standalone 404.html on Pages.
    if (!url.pathname.startsWith(base) || !existsSync(join('dist', target, url.pathname.endsWith('/') ? 'index.html' : ''))) {
      missing.add(file + ' → ' + link);
    }
  }
}
if (missing.size) throw new Error([...missing].join('\n'));
console.log('Checked local links and assets on ' + pages.length + ' pages.');
