// Copies what the camera-background feature needs into the web app's public folder, where Angular serves it as
// /mediapipe/: MediaPipe's WebAssembly runtime (from the installed @mediapipe/tasks-vision package) and the selfie
// segmentation model (vendored in scripts/assets, Apache-2.0, from Google's MediaPipe model bucket). Nothing is
// fetched from a CDN at run time (the CSP would block it, and a self-hosted install must work offline).
// Run automatically before `ng build` and `ng serve`, next to copy-print-assets.mjs.
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const target = resolve(root, 'apps/web/public/mediapipe');
const model = resolve(import.meta.dirname, 'assets/selfie_segmenter.tflite');

// npm hoists it to the root node_modules (or leaves it in the web app's own when versions clash).
const wasmDir = ['node_modules', 'apps/web/node_modules']
  .map((base) => resolve(root, base, '@mediapipe/tasks-vision/wasm'))
  .find((dir) => existsSync(resolve(dir, 'vision_wasm_internal.wasm')));
if (!wasmDir) {
  console.error('@mediapipe/tasks-vision is not installed: run `npm install` first.');
  process.exit(1);
}
if (!existsSync(model)) {
  console.error(
    'The MediaPipe files are missing (model: scripts/assets/selfie_segmenter.tflite, runtime: @mediapipe/tasks-vision/wasm).',
  );
  process.exit(1);
}
rmSync(target, { recursive: true, force: true });
mkdirSync(resolve(target, 'wasm'), { recursive: true });
cpSync(wasmDir, resolve(target, 'wasm'), { recursive: true });
cpSync(model, resolve(target, 'selfie_segmenter.tflite'));
console.log('mediapipe assets copied to apps/web/public/mediapipe');
