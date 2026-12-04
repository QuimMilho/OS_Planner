// Draws the camera-background pictures that ship with the app (apps/web/public/backgrounds/, 1280x720 JPEG) and writes them.
// They are made by the project (shapes and gradients drawn on a canvas, nothing taken from elsewhere) and released as CC0.
// Run it only when a picture should change: `node scripts/make-backgrounds.mjs` (needs Chrome, like the browser tests).
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';

const out = resolve(import.meta.dirname, '../apps/web/public/backgrounds');
mkdirSync(out, { recursive: true });

/** Runs in the page: draws every picture and returns them as base64 JPEG. */
function draw() {
  const W = 1280;
  const H = 720;
  const rect = (c, color, x, y, w, h, r = 0) => {
    c.fillStyle = color;
    c.beginPath();
    if (r) c.roundRect(x, y, w, h, r);
    else c.rect(x, y, w, h);
    c.fill();
  };
  const linear = (c, x0, y0, x1, y1, stops) => {
    const g = c.createLinearGradient(x0, y0, x1, y1);
    stops.forEach(([at, color]) => g.addColorStop(at, color));
    return g;
  };
  const scenes = {
    office(c) {
      rect(
        c,
        linear(c, 0, 0, 0, H, [
          [0, '#d9dde3'],
          [1, '#c3c9d2'],
        ]),
        0,
        0,
        W,
        H,
      );
      // window
      rect(c, '#f4f6f8', 150, 70, 520, 380, 8);
      rect(
        c,
        linear(c, 0, 90, 0, 430, [
          [0, '#9fd0f5'],
          [1, '#e6f3fc'],
        ]),
        168,
        88,
        484,
        344,
      );
      c.fillStyle = '#ffffffcc';
      for (const [x, y, w] of [
        [230, 160, 150],
        [430, 220, 120],
        [320, 300, 190],
      ]) {
        c.beginPath();
        c.ellipse(x, y, w / 2, 26, 0, 0, Math.PI * 2);
        c.fill();
      }
      rect(c, '#f4f6f8', 405, 88, 14, 344);
      rect(c, '#f4f6f8', 168, 252, 484, 14);
      // desk
      rect(c, '#8a6a4b', 0, 520, W, 40);
      rect(c, '#6f5238', 0, 560, W, 160);
      // shelf with frames
      rect(c, '#8a6a4b', 780, 190, 360, 14);
      rect(c, '#2f5d8a', 810, 100, 70, 90, 4);
      rect(c, '#e3a64a', 900, 120, 60, 70, 4);
      rect(c, '#4c9a77', 985, 90, 80, 100, 4);
      // plant
      rect(c, '#b5654a', 1090, 440, 90, 80, 8);
      c.fillStyle = '#3f8f5a';
      for (const [x, y, r] of [
        [1135, 400, 46],
        [1100, 430, 34],
        [1175, 425, 36],
        [1135, 360, 30],
      ]) {
        c.beginPath();
        c.ellipse(x, y, r * 0.6, r, (0.2 * (x - 1135)) / 40, 0, Math.PI * 2);
        c.fill();
      }
      // lamp
      rect(c, '#444b55', 740, 430, 10, 90);
      c.fillStyle = '#f3d27a';
      c.beginPath();
      c.moveTo(700, 440);
      c.lineTo(790, 440);
      c.lineTo(765, 380);
      c.lineTo(725, 380);
      c.closePath();
      c.fill();
    },
    shelves(c) {
      rect(
        c,
        linear(c, 0, 0, 0, H, [
          [0, '#7a5a3c'],
          [1, '#5e432b'],
        ]),
        0,
        0,
        W,
        H,
      );
      const colors = [
        '#c0504d',
        '#4f81bd',
        '#9bbb59',
        '#f2b84b',
        '#8064a2',
        '#4bacc6',
        '#d9d9d9',
        '#e07b39',
      ];
      let seed = 7;
      const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      for (let row = 0; row < 3; row++) {
        const top = 40 + row * 230;
        rect(c, '#3f2d1d', 0, top + 190, W, 22);
        let x = 20;
        while (x < W - 40) {
          const w = 28 + Math.floor(rnd() * 30);
          const h = 110 + Math.floor(rnd() * 70);
          if (rnd() < 0.12) {
            x += 70;
            continue;
          }
          rect(c, colors[Math.floor(rnd() * colors.length)], x, top + 190 - h, w, h, 3);
          rect(c, '#ffffff40', x + 6, top + 190 - h + 14, w - 12, 5);
          x += w + 3;
        }
      }
    },
    loft(c) {
      rect(c, '#b4684f', 0, 0, W, H);
      // bricks
      for (let y = 0, row = 0; y < 520; y += 40, row++) {
        for (let x = row % 2 ? -60 : 0; x < W; x += 120) {
          rect(c, row % 3 === 0 ? '#a95c45' : '#bb7058', x + 3, y + 3, 114, 34, 3);
        }
      }
      // big window
      rect(c, '#2b2f36', 360, 60, 560, 380, 6);
      rect(
        c,
        linear(c, 0, 76, 0, 424, [
          [0, '#7fb2e0'],
          [1, '#f1d9b0'],
        ]),
        376,
        76,
        528,
        348,
      );
      rect(c, '#2b2f36', 636, 76, 8, 348);
      rect(c, '#2b2f36', 376, 246, 528, 8);
      // floor
      rect(
        c,
        linear(c, 0, 520, 0, H, [
          [0, '#7e6246'],
          [1, '#5c4630'],
        ]),
        0,
        520,
        W,
        200,
      );
      rect(c, '#00000022', 0, 520, W, 6);
      // sofa edge
      rect(c, '#3d5a73', 60, 400, 260, 150, 24);
      rect(c, '#4a6c8a', 60, 450, 260, 100, 18);
    },
    dusk(c) {
      rect(
        c,
        linear(c, 0, 0, W, H, [
          [0, '#2d1b5a'],
          [0.5, '#a24a8d'],
          [1, '#f39a5b'],
        ]),
        0,
        0,
        W,
        H,
      );
      c.fillStyle = '#ffffff22';
      for (const [x, y, r] of [
        [200, 160, 120],
        [1050, 120, 90],
        [900, 520, 160],
        [280, 560, 100],
      ]) {
        c.beginPath();
        c.arc(x, y, r, 0, Math.PI * 2);
        c.fill();
      }
    },
    mint(c) {
      rect(
        c,
        linear(c, 0, 0, W, H, [
          [0, '#c9f1e3'],
          [1, '#6fc7b4'],
        ]),
        0,
        0,
        W,
        H,
      );
      c.fillStyle = '#ffffff35';
      for (const [x, y, r] of [
        [160, 120, 150],
        [1120, 200, 110],
        [960, 600, 180],
        [340, 640, 90],
        [640, 300, 70],
      ]) {
        c.beginPath();
        c.arc(x, y, r, 0, Math.PI * 2);
        c.fill();
      }
    },
    wall(c) {
      rect(
        c,
        linear(c, 0, 0, W, 0, [
          [0, '#ece8e1'],
          [0.5, '#f6f3ee'],
          [1, '#e2ddd5'],
        ]),
        0,
        0,
        W,
        H,
      );
      rect(c, '#d3cdc3', 0, 640, W, 80);
      rect(c, '#00000014', 0, 636, W, 6);
    },
  };
  const result = {};
  for (const [name, scene] of Object.entries(scenes)) {
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    scene(canvas.getContext('2d'));
    result[name] = canvas.toDataURL('image/jpeg', 0.8).split(',')[1];
  }
  return result;
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage();
  const images = await page.evaluate(`(${draw.toString()})()`);
  for (const [name, base64] of Object.entries(images)) {
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length > 150 * 1024)
      throw new Error(`${name}.jpg is ${bytes.length} bytes (limit 150 kB)`);
    writeFileSync(resolve(out, `${name}.jpg`), bytes);
    console.log(`${name}.jpg ${(bytes.length / 1024).toFixed(0)} kB`);
  }
} finally {
  await browser.close();
}
