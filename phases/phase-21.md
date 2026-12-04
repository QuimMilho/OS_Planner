# Phase 21: Camera backgrounds (blur and replacement)

## Goal
People can blur the background of their camera, or replace it with a picture, before and during a call. The segmentation runs **in the browser**: only the processed video leaves the device, and nothing about it is uploaded or stored on the server.

**Depends on:** 16 (voice and video). Independent of phase 20.

## In scope / Out of scope
- In: background blur (light and strong); preset images; the person's own images (kept on that device); a live preview in Settings; a quick menu on the call bar; self-hosted segmentation model and WASM; the CSP change this needs; tests.
- Out: processing of **screen shares** (a blurred background has no meaning there; the options apply to the camera only), server-side processing, video filters (colour, beautify), animated or video backgrounds, uploading backgrounds to the server or sharing them with a team, background noise cancellation (the audio processing options already exist).

## Decisions (answered by the project owner)
- Options: **blur (light/strong)**, **preset images**, **own image**.
- Own images stay on the device.

## Design

### Library and loading
- `@livekit/track-processors` (`BackgroundBlur`, `VirtualBackground`, `supportsBackgroundProcessors()`), pinned to a version that works with the installed `livekit-client` 2.25 (check its peer range when installing). It uses MediaPipe's image segmenter (tasks-vision) in a worker/WASM.
- Loaded only with `await import()` the first time a background is turned on (or the settings preview opens), so it stays out of the initial bundle and out of every route budget (`scripts/check-bundle.mjs` counts only static imports; `import()` chunks are reported as "loaded later").
- `supportsBackgroundProcessors()` false (old browser, no WebGL/worker support) → the background options are hidden and a short line explains why. The camera itself is unaffected.

### Self-hosted model and WASM (no CDN)
- A script `scripts/copy-mediapipe-assets.mjs` (the pattern of `scripts/copy-print-assets.mjs`, which fills the git-ignored `apps/web/public/print`) copies the MediaPipe WASM files and the selfie-segmentation `.tflite` model into `apps/web/public/mediapipe/`; the folder is git-ignored and added to `.dockerignore`/`.prettierignore` like `print/`. It runs before `ng build` (the same hook as the print assets).
- The processor options point at these paths (`assetPaths: { tasksVisionFileSet, modelAssetPath }`), never at a CDN: the CSP would block it, and a self-hosted install must work without the internet.
- `ngsw-config.json` gets a lazy group for `/mediapipe/**` (large files; downloaded only when used, then cached).
- The server must serve `.wasm` as `application/wasm` (needed for streaming compile). Verify in the static handler (`apps/server/src/web`), add the type if the default lacks it.

### CSP (the one server change)
- `apps/server/src/app.setup.ts` (~74): `script-src` becomes `'self' 'wasm-unsafe-eval'`. `worker-src 'self' blob:` (~82) and `img-src ... blob: data:` (~77) already allow the rest; `connect-src 'self'` covers the model files. `'wasm-unsafe-eval'` allows WebAssembly compilation only; it does **not** allow `eval()` of strings.
- Keep every other place in step (rule in `overview §4.3` item 4 and the memory note about the proxy/CSP):
  - `apps/web/e2e/harness.mjs` (~236, the static-host CSP used by `startSite()`);
  - the README static-host paragraph (~282: "If the website is served by a static host with its own Content-Security-Policy…") gets `'wasm-unsafe-eval'` in the list;
  - `apps/server/test/web.test.ts` (~70) asserts the policy: extend it;
  - e2e tests that fail on any CSP violation (`app.e2e.mjs` ~240, `themes.e2e.mjs` ~154) stay green.
- Desktop: the Electron shell sets no CSP of its own (`apps/desktop/src/main.ts` has no `onHeadersReceived`), so the server's applies; WASM works there. Check once in the shell.
- nginx: nothing (the files are plain static responses, covered by the existing gzip types; add `application/wasm` to `gzip_types` in `deploy/nginx/os-planner.conf.template` so the WASM is compressed).

### Preferences and storage
- `data/voice-prefs.ts` gains `background: { kind: 'none' | 'blur' | 'image'; blur: 'light' | 'strong'; image: string }` where `image` is a preset id or `own:<id>`. Defaults to `none`. Stored per device with the other prefs (`os_planner.voice`).
- **Own images** are too big for localStorage: a new Dexie table `voiceBackgrounds` (`id, name, blob, createdAt`; bump the version in `data/db.ts`, the next free number after phase 19). Rules: at most **6** images; each is **downscaled on a canvas** to at most 1280 px on the long side and re-encoded as JPEG/WebP (so a 12 MB photo becomes a few hundred kB), at most 5 MB after that; only `image/*` accepted. Never uploaded. Deleting one that is in use switches the background to `none`.
- **Presets**: 5–6 CC0 or project-made images (a plain office, shelves, a gradient, a blurred room…) in `apps/web/public/backgrounds/`, small (≤ 150 kB each, 1280×720), with `CREDITS.md`.

### Applying a background (`data/voice-service.ts`)
- When the camera starts (`toggleCamera()` → `setCameraEnabled(true, …)`, ~494-505) the processor is passed as `{ processor }` (supported in `VideoCaptureOptions.processor`, `livekit-client` `options.d.ts:184`).
- In a call, changing the choice calls `localVideoTrack.setProcessor(p)` or `stopProcessor()` **without** republishing, and without a gap in the video. Changing the camera device (`applyDevices()` → `switchActiveDevice('videoinput')`, ~528) keeps the processor; if it cannot, the choice is re-applied.
- Selecting `none` calls `stopProcessor()` and releases the model (the segmenter keeps a worker and GPU memory while active).
- **If the processor fails** (model not found, no WebGL, out of memory) the camera keeps running **without** a background and the person sees a notice with the reason; nothing is retried in a loop.
- Self-view: the local tile shows the track that is sent (`cameraTrack`, ~429), so people see what others see.
- Performance guard: with a background on, the camera capture is limited to 720p/30 fps; on `navigator.hardwareConcurrency ≤ 2` the "strong" blur and image options show a hint that the computer may be slow.

### UI
- **Settings → Voice and video** (`features/voice/voice-settings.ts`): a "Camera background" block with a **live preview** (a local camera track opened for the preview only, closed when the section leaves the screen or the tab is hidden) and the choices: None · Blur (light) · Blur (strong) · the presets as thumbnails · the person's own images as thumbnails with a remove button · "Add image".
- **Call bar** (`features/voice/voice-bar.ts`, `VoiceControls`): the camera button gets a small menu "Background" with the same choices (no preview), so it can be changed in a call.
- Accessible names for every choice; the lit choice is `aria-pressed`. Uses the existing theme tokens.
- Privacy line next to the block: "Processed on this device. Nothing is uploaded."

## Data model / API
None on the server (no migration, no route, no setting). Browser: one Dexie version bump.

## i18n keys
`voice.background.title|none|blurLight|blurStrong|presets|own|add|remove|limit|tooBig|preview|privacy|unsupported|failed|slowHint`, preset names `voice.background.preset.<id>`, call-bar label `voice.bar.background`; `en.json` and `pt.json`.

## Security & permissions
- No new permission: choosing a background needs nothing beyond the camera permission already needed for `VIDEO`.
- The processing never sends frames anywhere; the model files are static assets of the same origin.
- `'wasm-unsafe-eval'` widens the CSP slightly (WASM compilation); documented in the README and the security review (`phases/security-review.md`).
- Own images: only decoded in the browser, drawn on a canvas, never inserted as HTML; the file type and size are checked before reading.

## Quota impact
None on the server. Local storage: at most 6 images of a few hundred kB.

## Implementation steps
1. Add the dependency; `scripts/copy-mediapipe-assets.mjs` and the build hook; `.gitignore`/`.dockerignore`/`.prettierignore`; `ngsw-config.json` group; `.wasm` content type and nginx `gzip_types`.
2. CSP change in `app.setup.ts` and every place listed above; update the test.
3. `voice-prefs.ts` fields; Dexie `voiceBackgrounds`; the image import (type/size check, downscale).
4. Processor creation and switching in `VoiceService`; failure handling; the performance guard.
5. Settings block with the live preview; call-bar menu; i18n.
6. Tests; README ("Voice and video": backgrounds, the CSP note for static hosts); `phases/todo.md`.

## Acceptance criteria
1. [server] `web.test.ts`: the policy contains `'wasm-unsafe-eval'` in `script-src` and still has no `'unsafe-eval'` or `'unsafe-inline'` for scripts; `/mediapipe/*.wasm` is served as `application/wasm`.
2. [web e2e, real media server, fake camera] Turning blur on in a call: the local tile reports `data-background="blur"`, the published video track has a processor, the other participant still receives video; switching to a preset and to `none` mid-call works without leaving; **no CSP violation** is logged (the listener used by `app.e2e`/`themes.e2e`).
3. [web e2e] Add an own image (a test PNG): it is downscaled to ≤ 1280 px, listed, usable as a background, survives a reload, and is removed with its button; a 7th image and a non-image file are refused with a message.
4. [web e2e] A forced processor failure (the model path blocked in the test) leaves the camera running and shows the notice.
5. [web] The model/WASM are fetched from the app's own origin only (network log has no third-party request), and only after a background is first chosen.
6. [web] The processor and MediaPipe are in lazy chunks; `node scripts/check-bundle.mjs` passes without a budget change.
7. [web] `supportsBackgroundProcessors()` false hides the options and shows the explanation.
8. [desktop] In the Electron shell the preview and a call with blur work (manual: the CSP and WASM in the shell).
9. [manual] A real webcam on a laptop: edge quality around hair and shoulders, CPU use of strong blur, a room with a window behind.
10. [i18n] `node scripts/i18n-check.mjs` passes.

## Definition of done
See [overview §4.3](overview.md#43-definition-of-done-all-phases).

## Result (2026-12-03)

Built: `data/voice-background-ids.ts` (pure rules: stored choice reader, presets, limits, `fitWithin`, `checkSource`, slow-computer hint, `backgroundsSupported()`), `data/voice-background.ts` (`VoiceBackground`: own pictures in Dexie v11 `voiceBackgrounds`, downscale on a canvas to WebP/JPEG, lazy `import('@livekit/track-processors')`, `apply(track, pref)` that switches/sets/stops the processor with queued calls), hooks in `VoiceService` (`startCamera`, `applyBackground`, `background` signal, `VoiceTile.background`), `features/voice/background-choices.ts` (shared choices) and `background-block.ts` (Settings block with the live preview), the call-bar background button (a small popover next to the camera) in `voice-bar.ts`, `data-background` on the local tile.
Server/build: CSP `script-src 'self' 'wasm-unsafe-eval'` (`app.setup.ts`, e2e `harness.mjs`, README), `scripts/copy-mediapipe-assets.mjs` (run by `prepare:assets`; output `apps/web/public/mediapipe/` is git-ignored, in `.dockerignore` and `.prettierignore`), `mediapipe` lazy group in `ngsw-config.json`, `application/wasm` in nginx `gzip_types`. Express already serves `.wasm` as `application/wasm` (asserted in `web.test.ts`).

Decisions and deviations:
- The segmentation model `selfie_segmenter.tflite` (250 kB, Apache-2.0) is **vendored in `scripts/assets/`**, because the npm package carries only the WASM runtime and the library's default is a CDN URL; the copy script takes it from there, so builds need no internet.
- The preset pictures are drawn by `scripts/make-backgrounds.mjs` (canvas shapes, CC0, 8-48 kB, `apps/web/public/backgrounds/CREDITS.md`): six of them (`office`, `shelves`, `loft`, `dusk`, `mint`, `wall`). They are simple illustrations; swap in photographs (same names) if wanted.
- Own pictures live in the per-user database (so they are wiped on an explicit sign-out), not a device-wide one. A source file over 40 MB is refused unread; the result must be at most 5 MB; SVG is refused as a type.
- The Settings preview is started by a button (not by opening the page): a camera light that comes on by itself would surprise people. It closes when the block scrolls out of view, the tab is hidden or the page is left.
- With a background chosen, the camera starts **with** the processor passed in the capture options, so the unprocessed picture is never published; when that fails the camera is started again plain, once, with the notice. In a call, switching blur↔picture uses the processor's `switchTo` (no gap); none → on sets a processor on the live track; on → none `stopProcessor()`.
- "The published track has a processor" (acceptance 2) is checked through the local tile's `data-background`, which is set only after the processor was set on the track; there is no direct handle to the track from the page.
- Support is judged by a quick synchronous check (OffscreenCanvas, VideoFrame, createImageBitmap, WebGL 2, frame source) so the options can be hidden without loading the library; the library repeats the check when it starts.
- A real MediaPipe/GPU run works in headless Chrome (software GL), so the e2e exercises the real segmentation, not a stub.
- e2e gotcha: a test that blocks `/mediapipe/**` must use a context with `serviceWorkers: 'block'`, because the service worker fetches the lazy group itself, out of reach of `page.route`.

Checked: `ng build` + `node scripts/check-bundle.mjs` (initial 237.3 kB, no budget change; the processor and MediaPipe are in a lazy chunk), web unit 16/16 (`voice-background-ids.spec.ts` 8), `i18n-check` ok, server `web.test.ts` 11/11 (CSP policy, `application/wasm`), web e2e in `voice.e2e.mjs`: own pictures + preview + refusals, unsupported browser, blur/picture/none/blur-before-camera in a real LiveKit call with a fake camera (other person keeps receiving video; model files only from the site's origin, none before the first choice; no CSP violation), forced model failure (camera keeps running, notice, no retries).
Open: manual acceptance 8 (Electron shell: the server's CSP applies there, not checked in the shell) and 9 (real webcam: edges, CPU of strong blur, window behind); the settings block was not run through axe.
