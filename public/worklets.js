// AudioWorklet processors for Twinwave.
//
// tw-capture: taps an input (tab / BlackHole / file / mic) and posts blocks of
//   interleaved-by-channel Float32 audio with an absolute frame counter and the
//   context time of the first frame.
//
// tw-player: a jitter-buffered, clock-locked player. Chunks arrive tagged with an
//   absolute source frame index and an estimate of the local context time at
//   which source frame 0 should be rendered. The player resamples (cubic) and
//   nudges its rate by up to ±0.2% to stay locked, or jumps on big errors.

class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = 1024;
    this.L = new Float32Array(this.block);
    this.R = new Float32Array(this.block);
    this.fill = 0;
    this.frame = 0; // absolute frame index of next sample
    this.chunkStartFrame = 0;
    this.chunkStartTime = 0;
  }
  process(inputs) {
    const input = inputs[0];
    const n = 128;
    const l = input && input[0];
    const r = input && (input[1] || input[0]);
    for (let i = 0; i < n; i++) {
      if (this.fill === 0) {
        this.chunkStartFrame = this.frame;
        this.chunkStartTime = currentTime + i / sampleRate;
      }
      this.L[this.fill] = l ? l[i] : 0;
      this.R[this.fill] = r ? r[i] : 0;
      this.fill++;
      this.frame++;
      if (this.fill === this.block) {
        this.port.postMessage({
          frame: this.chunkStartFrame,
          time: this.chunkStartTime,
          sr: sampleRate,
          L: this.L,
          R: this.R,
        }, [this.L.buffer, this.R.buffer]);
        this.L = new Float32Array(this.block);
        this.R = new Float32Array(this.block);
        this.fill = 0;
      }
    }
    return true;
  }
}

const RING = 1 << 18; // ~5.4s @ 48k
const MASK = RING - 1;

class PlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.L = new Float32Array(RING);
    this.R = new Float32Array(RING);
    this.maxFrame = -1; // highest absolute source frame written
    this.minFrame = 0;
    this.srcRate = sampleRate;
    this.c = null; // smoothed local ctx time of source frame 0
    this.pos = null; // fractional absolute source frame position
    this.underruns = 0;
    this.jumps = 0;
    this.lastErr = 0;
    this.lastRate = 1;
    this.lastReport = 0;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'chunk') this.addChunk(m);
      else if (m.type === 'reset') { this.c = null; this.pos = null; this.maxFrame = -1; }
    };
  }
  addChunk(m) {
    const { frame, c, sr, L, R } = m;
    if (sr !== this.srcRate) { this.srcRate = sr; this.c = null; this.pos = null; }
    if (this.maxFrame >= 0 && frame > this.maxFrame + RING / 2) { this.pos = null; } // stream restarted
    if (this.maxFrame >= 0 && frame + L.length < this.maxFrame - RING / 2) { this.maxFrame = -1; this.pos = null; this.c = null; }
    for (let i = 0; i < L.length; i++) {
      const k = (frame + i) & MASK;
      this.L[k] = L[i];
      this.R[k] = R[i];
    }
    const end = frame + L.length - 1;
    if (end > this.maxFrame) {
      // zero any gap so stale ring data never plays
      if (this.maxFrame >= 0 && frame > this.maxFrame + 1) {
        for (let f = this.maxFrame + 1; f < frame && f < this.maxFrame + RING; f++) { this.L[f & MASK] = 0; this.R[f & MASK] = 0; }
      }
      this.maxFrame = end;
    }
    this.minFrame = Math.max(0, this.maxFrame - RING + 4096);
    // Smooth the clock mapping. Big jumps (new trim / resync) reset it.
    if (this.c === null || Math.abs(c - this.c) > 0.02) this.c = c;
    else this.c += (c - this.c) * 0.02;
  }
  sample(buf, p) {
    const i = Math.floor(p);
    const t = p - i;
    const y0 = buf[(i - 1) & MASK], y1 = buf[i & MASK], y2 = buf[(i + 1) & MASK], y3 = buf[(i + 2) & MASK];
    // Catmull-Rom
    return y1 + 0.5 * t * (y2 - y0 + t * (2 * y0 - 5 * y1 + 4 * y2 - y3 + t * (3 * (y1 - y2) + y3 - y0)));
  }
  process(_inputs, outputs) {
    const out = outputs[0];
    const oL = out[0], oR = out[1] || out[0];
    const n = oL.length;
    if (this.c === null || this.maxFrame < 0) { oL.fill(0); oR.fill(0); return true; }
    const sr = this.srcRate;
    const target = (currentTime - this.c) * sr; // where we should be right now
    if (this.pos === null || Math.abs(this.pos - target) > 0.03 * sr) {
      if (this.pos !== null) this.jumps++;
      this.pos = target;
    }
    const err = (this.pos - target) / sr; // seconds; + means we're ahead (early)
    let corr = -err * 0.5;
    corr = Math.max(-0.002, Math.min(0.002, corr));
    const step = (sr / sampleRate) * (1 + corr);
    this.lastErr = err;
    this.lastRate = 1 + corr;
    let starved = false;
    for (let i = 0; i < n; i++) {
      const p = this.pos;
      if (p < this.minFrame + 2 || p > this.maxFrame - 2) { oL[i] = 0; oR[i] = 0; starved = starved || p > this.maxFrame - 2; }
      else { oL[i] = this.sample(this.L, p); oR[i] = this.sample(this.R, p); }
      this.pos += step;
    }
    if (starved) this.underruns++;
    if (currentTime - this.lastReport > 0.5) {
      this.lastReport = currentTime;
      this.port.postMessage({
        type: 'stats',
        errMs: this.lastErr * 1000,
        rate: this.lastRate,
        underruns: this.underruns,
        jumps: this.jumps,
        aheadMs: ((this.maxFrame - this.pos) / sr) * 1000,
      });
    }
    return true;
  }
}

registerProcessor('tw-capture', CaptureProcessor);
registerProcessor('tw-player', PlayerProcessor);
