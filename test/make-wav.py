"""Generates the test audio used by the scripts in this folder.

clicks.wav: a sharp click every 0.5 s (sync-test.mjs measures click alignment)
track.wav:  a 124 bpm house-style loop (look-test.mjs / ui-shots.mjs)
"""
import math, random, struct, wave


def write(name, sr, left, right):
    w = wave.open(name, 'wb')
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(sr)
    clip = lambda v: int(max(-1, min(1, v)) * 32000)
    w.writeframes(b''.join(struct.pack('<hh', clip(a), clip(b)) for a, b in zip(left, right)))
    w.close()


def clicks(sr=48000, dur=20):
    out = []
    for n in range(sr * dur):
        t = n / sr
        x = 0.25 * math.sin(2 * math.pi * 55 * t) + 0.1 * math.sin(2 * math.pi * 3000 * t) * (0.5 + 0.5 * math.sin(math.pi * t))
        ph = t % 0.5
        if ph < 0.002:
            x += 0.9 * (1 - ph / 0.002) * (1 if n % 2 else -1)
        out.append(x)
    write('clicks.wav', sr, out, [v * 0.8 for v in out])


def track(sr=44100, dur=24, bpm=124):
    random.seed(1)
    beat = 60 / bpm
    N = sr * dur
    L = [0.0] * N; R = [0.0] * N

    def add(i, v, pan=0.5):
        if 0 <= i < N:
            L[i] += v * (1 - pan); R[i] += v * pan

    for b in range(int(dur / beat)):
        s = int(b * beat * sr)
        for k in range(int(0.35 * sr)):  # kick
            t = k / sr
            add(s + k, 0.9 * math.sin(2 * math.pi * (50 + 120 * math.exp(-t * 30)) * t) * math.exp(-t * 7))
        if b % 2:
            for k in range(int(0.18 * sr)):  # clap
                add(s + k, 0.35 * (random.random() * 2 - 1) * math.exp(-k / sr * 25), 0.45)
        hs = s + int(beat / 2 * sr)
        for k in range(int(0.05 * sr)):  # hat
            add(hs + k, 0.18 * (random.random() * 2 - 1) * math.exp(-k / sr * 80) * (1 if k % 2 else -1), 0.65)
    chords = [[220, 261.6, 329.6], [196, 246.9, 293.7], [174.6, 220, 261.6], [196, 246.9, 329.6]]
    for n in range(N):
        t = n / sr
        c = chords[int(t / (beat * 4)) % 4]
        pad = sum(math.sin(2 * math.pi * f * t + i) for i, f in enumerate(c)) * 0.05 * (0.6 + 0.4 * math.sin(2 * math.pi * t / beat))
        bass = 0.22 * math.sin(2 * math.pi * c[0] / 4 * t) * (1 - (t % beat) / beat)
        L[n] += pad * 0.9 + bass; R[n] += pad * 1.1 + bass
    write('track.wav', sr, L, R)


if __name__ == '__main__':
    clicks(); track()
    print('wrote clicks.wav and track.wav')
