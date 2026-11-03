/**
 * Generates every app icon from the vector logo, so one source drives web and mobile.
 *   npm run build-icons
 * The mark: scan brackets (scanning) + person (selfie) + check badge ("present").
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VIOLET = '#6253C9';
const MINT = '#D7F3E6';

/** The mark on a 1024 grid. mono = single colour with cut-outs (Android themed icons). */
function mark({ color = VIOLET, check = '#FFFFFF', mono = false } = {}): string {
  return `
  <defs>
    <mask id="ring" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">
      <rect width="1024" height="1024" fill="#fff"/>
      <circle cx="697" cy="628" r="160" fill="#000"/>
    </mask>
    <mask id="tick" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">
      <rect width="1024" height="1024" fill="#fff"/>
      <path d="M636 628 L680 672 L762 588" fill="none" stroke="#000" stroke-width="46" stroke-linecap="round" stroke-linejoin="round"/>
    </mask>
  </defs>
  <g fill="none" stroke="${color}" stroke-width="66" stroke-linecap="round" stroke-linejoin="round">
    <path d="M161 327 V252 A84 84 0 0 1 245 168 H327"/>
    <path d="M697 168 H779 A84 84 0 0 1 863 252 V327"/>
    <path d="M161 697 V772 A84 84 0 0 0 245 856 H327"/>
    <path d="M697 856 H779 A84 84 0 0 0 863 772 V697"/>
  </g>
  <g mask="url(#ring)" fill="${color}">
    <circle cx="512" cy="394" r="138"/>
    <path d="M268 700 C268 606 380 538 512 538 C644 538 756 606 756 700 V706 Q756 724 738 724 H286 Q268 724 268 706 Z"/>
  </g>
  ${
    mono
      ? `<circle cx="697" cy="628" r="132" fill="${color}" mask="url(#tick)"/>`
      : `<circle cx="697" cy="628" r="132" fill="${color}"/>
  <path d="M636 628 L680 672 L762 588" fill="none" stroke="${check}" stroke-width="46" stroke-linecap="round" stroke-linejoin="round"/>`
  }`;
}

const svg = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">${body}</svg>`;
const scaled = (s: number, body: string) => `<g transform="translate(${512 - 512 * s} ${512 - 512 * s}) scale(${s})">${body}</g>`;

// Rounded mint badge with the mark: the logo as people will see it in the app and on the web.
const badge = svg(`<rect x="40" y="40" width="944" height="944" rx="236" fill="${MINT}"/>${scaled(0.86, mark())}`);
// Full-bleed square: iOS and stores apply their own corner mask.
const fullBleed = svg(`<rect width="1024" height="1024" fill="${MINT}"/>${scaled(0.86, mark())}`);
// Android adaptive icons crop to ~61% (a circle or squircle), so keep the mark inside that zone.
const adaptiveFg = svg(scaled(0.58, mark()));
const adaptiveBg = svg(`<rect width="1024" height="1024" fill="${MINT}"/>`);
const monochrome = svg(scaled(0.58, mark({ color: '#FFFFFF', mono: true })));

function png(svgText: string, size: number, out: string) {
  const data = new Resvg(svgText, { fitTo: { mode: 'width', value: size } }).render().asPng();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, data);
  console.log(`${path.relative(root, out)}  ${size}px`);
}

const m = (p: string) => path.join(root, 'mobile', 'assets', p);
const w = (p: string) => path.join(root, 'public', p);

fs.writeFileSync(path.join(root, 'branding', 'hadir-logo.svg'), badge);
fs.writeFileSync(path.join(root, 'branding', 'hadir-icon.svg'), fullBleed);
fs.writeFileSync(w('logo.svg'), badge);
fs.writeFileSync(w('favicon.svg'), badge);

png(fullBleed, 1024, m('icon.png'));
png(adaptiveFg, 1024, m('android-icon-foreground.png'));
png(adaptiveBg, 1024, m('android-icon-background.png'));
png(monochrome, 1024, m('android-icon-monochrome.png'));
png(badge, 1024, m('splash-icon.png'));
png(badge, 512, m('logo.png'));
png(badge, 196, m('favicon.png'));
png(fullBleed, 180, w('icons/apple-touch-icon.png'));
png(badge, 192, w('icons/icon-192.png'));
png(badge, 512, w('icons/icon-512.png'));
png(badge, 48, w('favicon.png'));
