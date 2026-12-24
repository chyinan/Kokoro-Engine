import { copyFileSync, mkdirSync } from 'node:fs';

mkdirSync('public/media', { recursive: true });
for (const file of [
  'pictures/Homepage.png', 'pictures/Settings.png', 'src-tauri/icons/128x128.png',
  'public/avatar-previews/hiyori-bust.png', 'public/avatar-previews/vrm-bust.png',
  'public/fonts/rajdhani/OFL.txt',
]) copyFileSync('../' + file, 'public/media/' + file.split('/').pop());
