# Sound credits

All voice-channel sounds come from **Interface Sounds 1.0** by [Kenney](https://www.kenney.nl) (creation date 11-02-2020), released under
**Creative Commons Zero (CC0 1.0)**: <https://creativecommons.org/publicdomain/zero/1.0/>. Credit is not required; it is given here anyway.

- Pack page: <https://kenney.nl/assets/interface-sounds>
- Copy used: <https://github.com/Calinou/kenney-interface-sounds> (the same files as the pack, CC0)

Each file was converted from the original WAV to mono 44.1 kHz MP3 (48 kbit/s) and peak-normalised to -3 dB; nothing else was changed.
The app plays some of them at another speed for related events (see `src/app/data/voice-sounds.ts`).

| File here | Original file in the pack | Used for |
| --- | --- | --- |
| `join.mp3` | `maximize_006` | you or somebody else joins the call (the other person's at a higher pitch) |
| `leave.mp3` | `minimize_006` | you or somebody else leaves |
| `stream-start.mp3` | `confirmation_001` | a screen share starts (yours at a higher pitch) |
| `stream-stop.mp3` | `close_002` | a screen share stops (yours at a higher pitch) |
| `mute.mp3` | `toggle_001` | you mute (at a lower pitch: you deafen) |
| `unmute.mp3` | `toggle_002` | you unmute (at a lower pitch: you undeafen) |
| `moderated.mp3` | `question_001` | a moderator muted, unmuted or moved you |
| `disconnected.mp3` | `error_003` | the connection dropped |
| `reconnected.mp3` | `confirmation_002` | the connection is back |

To replace a sound, keep the file name and keep it short (a few hundred milliseconds, under about 20 kB), and only use CC0 or public-domain
material; add the source here.
