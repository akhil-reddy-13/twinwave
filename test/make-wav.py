# Generates test/clicks.wav (sharp click every 0.5s) used by sync-test.mjs.
import wave, struct, math
sr = 48000; dur = 20
w = wave.open('clicks.wav', 'wb'); w.setnchannels(2); w.setsampwidth(2); w.setframerate(sr)
out = bytearray()
for n in range(sr * dur):
    t = n / sr
    x = 0.25 * math.sin(2 * math.pi * 55 * t) + 0.1 * math.sin(2 * math.pi * 3000 * t) * (0.5 + 0.5 * math.sin(math.pi * t))
    ph = t % 0.5
    if ph < 0.002: x += 0.9 * (1 - ph / 0.002) * (1 if n % 2 else -1)
    x = max(-1, min(1, x))
    out += struct.pack('<hh', int(x * 32767), int(x * 0.8 * 32767))
w.writeframes(bytes(out)); w.close()
