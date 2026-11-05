// Copies the browser QR decoder into public/ so Vercel's CDN (and the local server) can serve it.
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
fs.mkdirSync('public/vendor', { recursive: true });
fs.copyFileSync(require.resolve('jsqr/dist/jsQR.js'), 'public/vendor/jsQR.js');
