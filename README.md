# Twinwave

**Play Spotify on two laptops at once, perfectly in sync, then split the song between them.**

Live: **https://twinwave-chi.vercel.app**

Spotify Jam lets everyone pick songs, but the music still plays on one device. Twinwave turns every laptop in the room into one speaker system: bass on one laptop and treble on the other, or left and right channels, with sound that can bounce between them on the beat. A single visualizer stretches across all the screens.

## Using it

1. **Host laptop:** click **Start a room**, open Spotify in another Chrome tab, then click **Connect Spotify tab**. Pick the Spotify tab and click **Share**. Only the sound is used, and nothing needs installing.
2. **Other laptops:** on the same Wi-Fi, open the site and enter the 4-letter code.
3. **Controls:** use the bottom bar.

| Control | What it does |
| --- | --- |
| **Same** | Full song on every laptop |
| **Bass + Treble** | Crossover split (adjustable split point, plus an optional laptop bass boost) |
| **Left + Right** | The song's own stereo channels, one per laptop |
| **Voice + Beat** | Center mid-range (vocals) vs. lows, highs, and sides (drums, bass, ambience) |
| **Bounce / Sweep** | Moves the sound between laptops, either on every Nth kick or as a smooth glide |
| **DROP** (or hold space) | Cuts the bass while held. Let go for the drop. |

To use the Spotify desktop app instead of the web player, click "Using the Spotify app or another source?" and use [BlackHole](https://github.com/ExistentialAudio/BlackHole) (`brew install blackhole-2ch`).

## How the sync works

No microphone is involved. It's all clocks and timestamps:

- **Shared clock.** Guests ping the host over a WebRTC data channel, NTP-style, and keep the lowest-latency samples. That puts every guest within about a millisecond of the host's clock.
- **Timestamped audio.** The host captures the tab in an AudioWorklet and stamps every ~21 ms chunk with host time *T*. It sends the chunks peer-to-peer as 16-bit PCM. PeerJS's public server is used only to connect the laptops; audio never goes through a server.
- **Same moment everywhere.** Every device, host included, renders each chunk so it's audible at *T + buffer* (300 ms by default). `AudioContext.getOutputTimestamp()` converts between audio time and wall time, so output latency is included.
- **Drift correction.** A player worklet resamples with cubic interpolation and nudges its rate by up to ±0.2% to stay locked. It only jumps if it falls more than 30 ms out of sync.
- **Scheduled effects.** Kicks, bounces, drops, and mode changes all carry shared timestamps, so they land on the same sample on every laptop.
- **Optional mic calibration.** *Fix sync with mic* times a click from each laptop to cancel speaker delay, which helps with Bluetooth speakers.

Each laptop applies its own filters: Linkwitz-Riley crossovers, mid/side extraction, and a waveshaper harmonic exciter for the bass boost. The visualizer is one three.js scene; each screen renders its own slice using `camera.setViewOffset`, so shockwaves roll from one laptop into the next.

## Development

```sh
npm install
npm run dev              # local dev server

# end-to-end sync test: two headless Chromes, measures click alignment
npm run test:audio       # generates test/clicks.wav + test/track.wav
npm run build && npm run preview &
npm run test:sync
```

The tests use your installed Google Chrome (override with `CHROME=/path/to/chrome`) and need internet access for PeerJS signaling. On one machine, the two browsers stay within about 0.2 ms of each other.

```
src/main.js        UI, host and guest logic
src/engine.js      per-device audio graph: player, role filters, fader, drop
src/net.js         PeerJS rooms + audio packet format
src/capture.js     tab / input / file capture, mic recording
src/analysis.js    clock sync, kick detection, click onsets
src/visualizer.js  three.js mesh terrain split across screens
public/worklets.js capture + clock-locked player AudioWorklets
```

Built with Vite, three.js, and PeerJS. Deployed on Vercel.
