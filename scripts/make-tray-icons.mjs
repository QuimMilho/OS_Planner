// Renders the notification-area (tray) icons of the desktop app from the app icon (apps/web/public/favicon.svg).
// The generated files are committed (apps/desktop/resources/tray.ico, tray.png, tray@2x.png), so building the
// desktop app does not need an image library. Run it again after changing the SVG:  node scripts/make-tray-icons.mjs
//   tray.ico        Windows: 16, 24, 32 and 48 px (PNG entries, which Windows Vista and later read)
//   tray.png        Linux: 24 px;  tray@2x.png: 48 px (Electron picks the @2x file on dense screens)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const require = createRequire(resolve(import.meta.dirname, '../apps/server/package.json'));
const sharp = require('sharp');

const svg = readFileSync(resolve(import.meta.dirname, '../apps/web/public/favicon.svg'));
const out = resolve(import.meta.dirname, '../apps/desktop/resources');
mkdirSync(out, { recursive: true });

const render = (size) => sharp(svg, { density: 384 }).resize(size, size).png().toBuffer();

/** An .ico file holding one PNG image per size. */
function ico(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);
  let offset = 6 + images.length * 16;
  const entries = images.map(({ size, data }) => {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt16LE(1, 4); // colour planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += data.length;
    return entry;
  });
  return Buffer.concat([header, ...entries, ...images.map((i) => i.data)]);
}

const sizes = [16, 24, 32, 48];
writeFileSync(
  join(out, 'tray.ico'),
  ico(await Promise.all(sizes.map(async (size) => ({ size, data: await render(size) })))),
);
writeFileSync(join(out, 'tray.png'), await render(24));
writeFileSync(join(out, 'tray@2x.png'), await render(48));
console.log('tray icons written to', out);
