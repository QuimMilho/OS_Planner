# Phase 20: Voice sound effects

## Goal
Short sounds that tell people what is happening in a voice channel without looking at the screen: someone joins or leaves, someone starts or stops sharing their screen, you mute or deafen yourself, a moderator acts on you, the connection drops and returns. Every sound can be switched off, and there is one volume.

**Depends on:** 16 (voice channels, `VoiceService`, `voice-prefs`). The real-media tests of phase 16/17 (LiveKit in Docker) are used here.

## In scope / Out of scope
- In: a small set of CC0 sound files shipped with the website; a `VoiceSounds` helper; hooks in `VoiceService`; per-device settings (master volume, one toggle per event, preview); respects the chosen speaker and deafen; offline availability; tests.
- Out: custom sounds uploaded by people, per-user or per-channel sounds, text-to-speech announcements ("Anna joined"), sounds for chat messages or notifications (a separate decision: there are none today either), a "sound pack" setting.

## Decisions (answered by the project owner)
- The sounds are **audio files** (CC0), not generated tones.
- Each event can be switched on or off per device; default is all on.

## Design

### Files
- `apps/web/public/sounds/*.mp3` (small: each under about 20 kB, mono, a few hundred milliseconds), plus `apps/web/public/sounds/CREDITS.md` naming the source and licence of every file. Only CC0 / public-domain material (for example the Kenney "Interface Sounds" and "UI Audio" packs); the author and URL go in `CREDITS.md`.
- Sound ids: `self_join`, `self_leave`, `other_join`, `other_leave`, `stream_start`, `stream_stop` (other people's screen share), `self_stream_start`, `self_stream_stop`, `mute`, `unmute`, `deafen`, `undeafen`, `moderated` (a moderator muted, unmuted or moved you), `disconnected`, `reconnected`. Related ids may share a file at a different pitch if two files are enough.
- `apps/web/ngsw-config.json` gets a lazy asset group for `/sounds/**` (`installMode: lazy`, like the `print` group) so the sounds also work offline after the first use. The current "assets" group covers only images and fonts.

### `data/voice-sounds.ts` (loaded lazily with the first join, never in the initial bundle)
- Fetches and decodes a file on first use (`AudioContext.decodeAudioData`) and keeps the buffer.
- Plays on the **chosen speaker**: `AudioContext.setSinkId(prefs.speakerId)` when supported, else an `HTMLAudioElement` with `setSinkId` (the support check already exists at `features/voice/voice-settings.ts` ~255).
- Gain = master volume × the effect's own level.
- **Coalesces bursts**: at most one sound per kind per 250 ms, and at most two sounds at once (ten people joining at the same moment must not become noise).
- **Deafen**: while deafened, only the sounds of **your own** actions play (mute, undeafen, leave…); other people's join/leave/stream sounds do not. (`VoiceService` only mutes the elements in its `audioHost` when deafened, so a separate `AudioContext` would otherwise keep playing.)
- Dispatches `window` event `os-planner:sound` (`detail: { id }`) every time a sound is **requested and allowed**, played or not (autoplay), so tests need no audio capture.
- A suspended `AudioContext` is resumed on the join click (a user gesture); nothing plays before the first join.

### Hooks in `data/voice-service.ts` (event → sound)
| Moment | Where | Sound |
| --- | --- | --- |
| you connected | right after `state.set('connected')` (~233) | `self_join` |
| you left | in `leave()` (~252) **before** `dispose()`, which removes every listener (~266) | `self_leave` |
| somebody joined / left | `ParticipantConnected` / `ParticipantDisconnected` in `wire()` (~314-327); these do not fire for people already there when you connect | `other_join` / `other_leave` |
| somebody started / stopped sharing | `TrackPublished` / `TrackUnpublished` with `source === ScreenShare` | `stream_start` / `stream_stop` |
| you started / stopped sharing | `LocalTrackPublished` / `LocalTrackUnpublished` with `ScreenShare`, or in `toggleShare()` (~507) | `self_stream_start` / `self_stream_stop` |
| you muted / unmuted, deafened / undeafened | the toggles (~479-505) | `mute`, `unmute`, `deafen`, `undeafen` |
| a moderator acted on you | the `voice.moderated` handler (~611) | `moderated` |
| connection lost / back | `Reconnecting` / `Reconnected` / `Disconnected` (~341-349) | `disconnected` / `reconnected` |
- **Do not replay `self_join`** on reconnect: `connect()` runs again on retries (~380) and a moderator "move" calls `join()` (~611), which leaves and re-joins. Keep a flag "this join already announced"; a move to another channel plays `self_join` once for the new channel and no `self_leave`.
- Camera on/off is **not** a sound (people turn it on and off often); it can be added later from the same table.
- Push-to-talk clicks are out of scope.

### Preferences
`data/voice-prefs.ts` (`VoicePrefsData` :5-18, `DEFAULTS` :20-31, key `os_planner.voice`) gains `sounds: { volume: number; events: Partial<Record<SoundId, boolean>> }`. `read()` merges saved values over `DEFAULTS` (:41), so existing devices keep working. Missing event = on.

### Settings → Voice and video (`features/voice/voice-settings.ts`)
A "Sounds" block under the existing options: a master volume slider, one checkbox per **group** of events (people joining and leaving, screen sharing, your own mute/deafen, moderation, connection), and a ▶ preview for each group. New keys under `voice.settings.sounds.*` next to the existing `voice.settings.*` (`i18n/en.json` ~1965 and `pt.json`).

### Accessibility
- Sounds never replace a visual signal: every event already changes the participant list, tiles or call bar (and live regions).
- A person who turns everything off loses nothing else.
- Honour the OS "reduce sound"/silent mode as far as the browser exposes it (nothing standard: the master switch is the control).

## Data model / API
None on the server. No migration, no new route, no new setting.

## i18n keys
`voice.settings.sounds.title|volume|preview`, one label per group (`voice.settings.sounds.group.people|stream|self|moderation|connection`); `en.json` and `pt.json`.

## Security & permissions
No new permissions; nothing leaves the device. Sound files are static assets served like the rest of `public/`. The CSP already allows `media-src 'self'` (and blob/data as configured); check that fetching `/sounds/*.mp3` needs nothing new in `connect-src` for the service worker.

## Quota impact
None.

## Implementation steps
1. Choose and convert the CC0 files; `CREDITS.md`; `ngsw-config.json` group.
2. `voice-prefs.ts` fields; `VoiceSounds` helper (decode, play, speaker, coalesce, deafen rule, test event).
3. Hooks in `VoiceService` with the "already announced" flag.
4. Settings block, i18n.
5. Tests; README ("Voice and video" → a paragraph on sounds and where they come from); `phases/todo.md`.

## Acceptance criteria
1. [web e2e, real media server] User A joins: the event log has `self_join`. User B joins: A logs `other_join`. B shares the screen: A logs `stream_start`, then `stream_stop` when B stops. B leaves: A logs `other_leave`. A leaves: `self_leave`. (The `os-planner:sound` events are the log.)
2. [web e2e] A reconnect (the existing network-drop helper) logs `disconnected` then `reconnected` and **no** second `self_join`; a moderator move logs exactly one `self_join`.
3. [web e2e] A disabled event is never requested; the master volume 0 requests nothing; deafened, B's join and leave log nothing for A but A's own `undeafen` does.
4. [web] Bursts: five `ParticipantConnected` events in 100 ms log one `other_join`.
5. [web] The sound files are in the production build, are in the service worker's lazy group, and the helper is **not** in the initial bundle (`node scripts/check-bundle.mjs`).
6. [web] `read()` of an old stored `os_planner.voice` without `sounds` yields all-on at default volume.
7. [manual] Audible on a headset and on a non-default speaker; not played to the wrong device; sensible loudness against voices.
8. [i18n] `node scripts/i18n-check.mjs` passes.

## Definition of done
See [overview §4.3](overview.md#43-definition-of-done-all-phases).

## Result (2026-12-03, in progress)

Built: `data/voice-sound-ids.ts` (ids, groups, stored settings reader, `SoundGate`: switched-off events, volume 0, other people's sounds while deafened, one sound per kind per 250 ms), `data/voice-sounds.ts` (lazy chunk: fetch + decode once, chosen speaker through `AudioContext.setSinkId` or an audio element, at most two sounds at once, `os-planner:sound` event with `detail { id, preview }`), hooks in `VoiceService`, the Sounds block in Settings, `sounds` lazy group in `ngsw-config.json`, a sounds check in `scripts/check-bundle.mjs`.

Decisions and deviations:
- Mute/unmute are announced only from the mute button (not push to talk, not the microphone going off with deafen, which has its own sound). `deafen`/`undeafen` reuse the mute files at a lower pitch; `other_*`, `self_stream_*` reuse join/leave and stream files at a higher pitch: nine files in all (`join`, `leave`, `stream-start`, `stream-stop`, `mute`, `unmute`, `moderated`, `disconnected`, `reconnected`).
- `self_leave` is not played when switching channels or being moved (one `self_join` only); a moderator "disconnect" plays `self_leave`, being removed by the server plays `disconnected`.
- A preview plays even when its group is off (volume 0 disables it) and is announced with `preview: true` (the e2e log shows it as `id*`).
- Volume is 0–100 % (default 70), the gain is volume × the effect's own level.

Sound files (2026-12-03): nine mono 48 kbit/s mp3 files in `apps/web/public/sounds/` (1.3 to 3.8 kB each), converted from Kenney's **Interface Sounds 1.0** (CC0), taken from the copy at github.com/Calinou/kenney-interface-sounds; `CREDITS.md` lists the source, the licence and which original each file is (`join` = maximize_006, `leave` = minimize_006, `stream-start` = confirmation_001, `stream-stop` = close_002, `mute` = toggle_001, `unmute` = toggle_002, `moderated` = question_001, `disconnected` = error_003, `reconnected` = confirmation_002). They were chosen by name and length, not by ear: judge them in the manual check and swap any file (same name) if one sounds wrong.

Checked: `ng build` + `node scripts/check-bundle.mjs` (initial bundle 237 kB, "sounds: 9 files expected: ok"), `voice-sound-ids.spec.ts` 8/8, `i18n-check`.
Open: the real-media e2e ("voice sounds" in `voice.e2e.mjs`, acceptance 1-3) did not run: `docker create`/`docker start` of the LiveKit container timed out twice (`docker ps` and the MySQL containers work, so it is the known Docker Desktop hang with that container); the manual checks (acceptance 7).

Update 2026-12-04: the three real-media e2e (`voice sounds` in `voice.e2e.mjs`) ran with the LiveKit container (it starts now) and pass 3 of 3. Running them found two mistakes in the tests, not in the app, fixed: Ben, who joined before Cleo, also hears `other_join` (the expected list was cleared after it), and the "dropped connection" test closed only the signalling socket, which LiveKit resumes without a word on a healthy network; the test now restarts the media server (`docker restart`), where the app says `disconnected` and then `reconnected` once each and no second `self_join`; Ben also hears the others leave and return, so the check looks at his own connection sounds only. Still open: the manual check (acceptance 7, headset and non-default speaker).
