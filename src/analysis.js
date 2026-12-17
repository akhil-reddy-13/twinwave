// Small DSP helpers that run on the main thread.

// Peer-side NTP-style clock sync against the host's performance.now().
export class ClockSync {
  constructor() { this.samples = []; this.offset = 0; this.rtt = null; this.ready = false; }
  add(t0, th, t1) {
    const rtt = t1 - t0;
    if (rtt < 0 || rtt > 2000) return;
    this.samples.push({ rtt, off: th - (t0 + t1) / 2, at: t1 });
    if (this.samples.length > 40) this.samples.shift();
    // trust the fastest round trips (least queueing)
    const best = [...this.samples].sort((a, b) => a.rtt - b.rtt).slice(0, Math.max(1, Math.ceil(this.samples.length / 4)));
    const off = best.reduce((a, s) => a + s.off, 0) / best.length;
    this.rtt = best[0].rtt;
    if (!this.ready || Math.abs(off - this.offset) > 20) this.offset = off;
    else this.offset += (off - this.offset) * 0.3;
    this.ready = this.samples.length >= 5;
  }
}

// Host-side kick detector on raw captured chunks. Feeds the synced visuals + "on beat" fader.
export class KickDetector {
  constructor() {
    this.lp = 0; this.lp2 = 0; this.hist = []; this.lastKick = -1e9; this.energyAvg = 0;
    this.bpmTimes = [];
  }
  // returns strength (0..1+) when a kick starts in this chunk, else 0
  process(L, R, sr, Tms) {
    const a = 1 - Math.exp((-2 * Math.PI * 140) / sr);
    let e = 0;
    for (let i = 0; i < L.length; i++) {
      const x = (L[i] + R[i]) * 0.5;
      this.lp += a * (x - this.lp);
      this.lp2 += a * (this.lp - this.lp2);
      e += this.lp2 * this.lp2;
    }
    e = Math.sqrt(e / L.length);
    this.hist.push(e);
    if (this.hist.length > 43) this.hist.shift(); // ~1s
    const mean = this.hist.reduce((s, v) => s + v, 0) / this.hist.length;
    const prev = this.hist.length > 2 ? this.hist[this.hist.length - 2] : 0;
    const rising = e - prev;
    const gap = Tms - this.lastKick;
    if (e > 0.02 && e > mean * 1.35 && rising > mean * 0.25 && gap > 280) {
      this.lastKick = Tms;
      this.bpmTimes.push(Tms);
      if (this.bpmTimes.length > 16) this.bpmTimes.shift();
      return Math.min(1.5, e / (mean + 1e-4) - 1);
    }
    return 0;
  }
  bpm() {
    const t = this.bpmTimes;
    if (t.length < 6) return null;
    const d = [];
    for (let i = 1; i < t.length; i++) d.push(t[i] - t[i - 1]);
    d.sort((a, b) => a - b);
    let m = d[Math.floor(d.length / 2)];
    if (!m) return null;
    let bpm = 60000 / m;
    while (bpm < 80) bpm *= 2;
    while (bpm > 180) bpm /= 2;
    return Math.round(bpm);
  }
}

// Find click onsets in a mic recording. Returns times (s, relative to sample 0).
export function findOnsets(samples, sr, minGapS = 0.25) {
  const n = samples.length;
  const env = new Float32Array(n);
  let prev = 0, e = 0;
  const rel = Math.exp(-1 / (0.004 * sr));
  for (let i = 0; i < n; i++) {
    const d = samples[i] - prev; prev = samples[i]; // differentiator = cheap high-pass
    const v = Math.abs(d);
    e = v > e ? v : e * rel;
    env[i] = e;
  }
  const sorted = Float32Array.from(env).sort();
  const floor = sorted[Math.floor(n * 0.5)];
  const peak = sorted[Math.floor(n * 0.9995)];
  const thr = Math.max(floor * 6, floor + (peak - floor) * 0.3);
  const out = [];
  let last = -1e9;
  for (let i = 1; i < n; i++) {
    if (env[i] >= thr && env[i - 1] < thr && (i - last) / sr > minGapS) { out.push(i / sr); last = i; }
  }
  return out;
}
