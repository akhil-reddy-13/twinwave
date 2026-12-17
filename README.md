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

1. **Host:** click *Host a room*, then pick an audio source:
   - **Spotify tab** (Chrome/Edge): pick the open.spotify.com tab and keep *Also share tab audio* on. The tab is muted locally and plays through Twinwave instead.
   - **BlackHole / input** (no screen-share): `brew install blackhole-2ch`, set macOS sound output to *BlackHole 2ch*, and play the Spotify app. In Twinwave, set *Play on* to your real speakers.
   - **Test file**: any audio file.
2. **Other laptops:** open the join link (or type the 4-letter code) on the same Wi-Fi.
3. Optional: **Auto-calibrate** uses the host's mic to hear a click from each laptop and trims any leftover speaker/Bluetooth delay.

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
