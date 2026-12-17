# Twinwave

Turn two (or more) laptops into one synced speaker system. One laptop captures the music, every laptop plays it at the same shared-clock moment, and each one applies its own filter:

- **Bass | Treble**: Linkwitz-Riley crossover (adjustable 80–1200 Hz)
- **Wide stereo**: left channel on one laptop, right on the other
- **Vocals | Beat**: band-passed center vs. kick/hats/sides
- **Mirror**: full song everywhere
- **Crossfader**: manual, hop on the beat (every N kicks), or a sweep across the room
- **Hold to cut bass** (or hold space): high-pass sweep, then release for the drop

The visualizer is one three.js scene split across every screen (`camera.setViewOffset`), so terrain and kick shockwaves flow from one laptop into the next when they sit side by side.

## Use it

1. **Host:** click *Start a room*, open Spotify in another Chrome tab, click *Connect Spotify tab*, pick the Spotify tab, and click *Share*. Only the audio is used, and nothing needs installing.
2. **Other laptop:** on the same Wi-Fi, open the site and enter the 4-letter code (or use *Copy link*).
3. Use the bottom bar to pick a mode (Same, Bass + Treble, Left + Right, Voice + Beat) and a motion (Still, Bounce, Sweep). Hold *DROP* or the space bar to cut the bass. The gear icon opens everything else.

To use the Spotify desktop app instead, use the BlackHole option under "Using the Spotify app or another source?". That needs `brew install blackhole-2ch`.

## How the sync works

- Guests run NTP-style pings over the WebRTC data channel and keep the lowest-RTT samples, which gives each guest the host's clock.
- The host captures audio in an AudioWorklet and stamps each 1024-frame chunk with host time *T*. Chunks are sent as 16-bit PCM over a peer-to-peer data channel (PeerJS is used only for signaling).
- Every device, host included, renders the chunk so it's audible at *T + buffer*. `AudioContext.getOutputTimestamp()` maps context time to wall time, including output latency.
- A player worklet resamples with cubic interpolation and nudges its rate by up to ±0.2% to track clock drift. It jumps only if it falls more than 30 ms out of sync.
- Kicks, fader moves, drops, and mode changes all carry shared timestamps, so they land on the same sample everywhere.

## Dev

```
npm install
npm run dev
(cd test && python3 make-wav.py) && npm run build && npx vite preview --port 4317 &
npm run test:sync   # two headless Chromes, measures click alignment
```
