// Local audio engine: one per device (host included).
// player worklet -> [role chains] -> fader gain -> drop filter -> master -> out
//                 \-> preAnalyser (full-range, drives the shared visuals)

export const ROLES = {
  full: { label: 'Full range', short: 'FULL' },
  bass: { label: 'Bass', short: 'BASS' },
  treble: { label: 'Treble', short: 'TREBLE' },
  left: { label: 'Left channel', short: 'LEFT' },
  right: { label: 'Right channel', short: 'RIGHT' },
  vocals: { label: 'Vocals', short: 'VOCALS' },
  beat: { label: 'Beat', short: 'BEAT' },
};

function lr4(ctx, type, freq) {
  // Linkwitz-Riley 4th order = two cascaded Butterworth biquads. LP+HP sums flat.
  const a = ctx.createBiquadFilter();
  const b = ctx.createBiquadFilter();
  for (const f of [a, b]) { f.type = type; f.frequency.value = freq; f.Q.value = Math.SQRT1_2; }
  a.connect(b);
  return { input: a, output: b, filters: [a, b] };
}

export class Engine {
  constructor() {
    this.ctx = null;
    this.trimMs = 0; // play this much earlier (calibration / manual)
    this.clockOffset = 0; // hostPerf - localPerf (0 on host)
    this.bufferMs = 300;
    this.role = 'full';
    this.crossover = 350;
    this.laptopBass = true;
    this.stats = {};
    this.onStats = null;
    this.lastChunkHeadroom = [];
  }

  async init() {
    if (this.ctx) return;
    const ctx = new AudioContext({ latencyHint: 'playback' });
    this.ctx = ctx;
    await ctx.audioWorklet.addModule('/worklets.js');
    if (ctx.state !== 'running') await ctx.resume().catch(() => {});

    this.player = new AudioWorkletNode(ctx, 'tw-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
    this.player.port.onmessage = (e) => {
      if (e.data.type === 'stats') { Object.assign(this.stats, e.data); this.onStats?.(this.stats); }
    };

    this.preAnalyser = ctx.createAnalyser();
    this.preAnalyser.fftSize = 2048;
    this.preAnalyser.smoothingTimeConstant = 0.72;
    this.player.connect(this.preAnalyser);

    this.roleOut = ctx.createGain();
    this.buildRoles();

    this.fader = ctx.createGain();
    this.roleOut.connect(this.fader);
    this.drop = ctx.createBiquadFilter();
    this.drop.type = 'highpass';
    this.drop.frequency.value = 10;
    this.drop.Q.value = 0.9;
    this.fader.connect(this.drop);
    this.master = ctx.createGain();
    this.drop.connect(this.master);
    this.postAnalyser = ctx.createAnalyser();
    this.postAnalyser.fftSize = 1024;
    this.master.connect(this.postAnalyser);
    this.master.connect(ctx.destination);

    this.setRole(this.role, 0);
  }

  buildRoles() {
    const ctx = this.ctx;
    const src = this.player;
    this.roleGains = {};
    this.xoverFilters = [];
    const out = (name) => { const g = ctx.createGain(); g.gain.value = 0; g.connect(this.roleOut); this.roleGains[name] = g; return g; };

    // full
    src.connect(out('full'));

    // bass / treble: LR4 crossover
    const lp = lr4(ctx, 'lowpass', this.crossover);
    const hp = lr4(ctx, 'highpass', this.crossover);
    const bassOut = out('bass');
    src.connect(lp.input); lp.output.connect(bassOut);
    // Laptop bass: laptop speakers can't play much below ~150 Hz, so add faint
    // overtones of the bass notes. The ear fills in the missing low note.
    const deep = lr4(ctx, 'lowpass', 160);
    src.connect(deep.input);
    const drive = ctx.createGain(); drive.gain.value = 4;
    const shaper = ctx.createWaveShaper();
    const curve = new Float32Array(2048);
    for (let i = 0; i < curve.length; i++) { const x = (i / (curve.length - 1)) * 2 - 1; curve[i] = Math.tanh(2.5 * x) * 0.7 + 0.45 * x * x; }
    shaper.curve = curve; shaper.oversample = '2x';
    const hHP = lr4(ctx, 'highpass', 170);
    const hLP = lr4(ctx, 'lowpass', 900);
    this.enhance = ctx.createGain(); this.enhance.gain.value = this.laptopBass ? 0.5 : 0;
    deep.output.connect(drive); drive.connect(shaper); shaper.connect(hHP.input); hHP.output.connect(hLP.input); hLP.output.connect(this.enhance);
    this.enhance.connect(bassOut);
    // also lift the low-mids a little so the bass laptop isn't drowned out
    this.bassLift = ctx.createGain(); this.bassLift.gain.value = this.laptopBass ? 1.4 : 1;
    bassOut.disconnect(); bassOut.connect(this.bassLift); this.bassLift.connect(this.roleOut);
    src.connect(hp.input); hp.output.connect(out('treble'));
    this.xoverFilters.push(...lp.filters, ...hp.filters);

    // left / right: one channel to both speakers
    const split = ctx.createChannelSplitter(2);
    src.connect(split);
    for (const [name, ch] of [['left', 0], ['right', 1]]) {
      const merge = ctx.createChannelMerger(2);
      split.connect(merge, ch, 0);
      split.connect(merge, ch, 1);
      merge.connect(out(name));
    }

    // mid = (L+R)/2, side = (L-R)/2
    const mid = ctx.createGain(); mid.gain.value = 0.5; mid.channelCount = 1; mid.channelCountMode = 'explicit'; mid.channelInterpretation = 'discrete';
    // Down-mixing stereo->mono with 'speakers' interpretation already averages; use a merger to sum exactly.
    const midSum = ctx.createChannelMerger(1);
    split.connect(midSum, 0, 0); split.connect(midSum, 1, 0); // merger input sums both connections
    midSum.connect(mid);
    const sideL = ctx.createGain(); sideL.gain.value = 0.5;
    const sideRneg = ctx.createGain(); sideRneg.gain.value = -0.5;
    const side = ctx.createChannelMerger(1);
    split.connect(sideL, 0); split.connect(sideRneg, 1);
    sideL.connect(side, 0, 0); sideRneg.connect(side, 0, 0);

    // vocals: band-passed center, mono to both speakers
    const vHP = lr4(ctx, 'highpass', 250);
    const vLP = lr4(ctx, 'lowpass', 4500);
    mid.connect(vHP.input); vHP.output.connect(vLP.input);
    const vMerge = ctx.createChannelMerger(2);
    vLP.output.connect(vMerge, 0, 0); vLP.output.connect(vMerge, 0, 1);
    const vBoost = ctx.createGain(); vBoost.gain.value = 1.6;
    vMerge.connect(vBoost); vBoost.connect(out('vocals'));

    // beat: lows + highs of the center, plus all of the sides
    const bLP = lr4(ctx, 'lowpass', 250);
    const bHP = lr4(ctx, 'highpass', 4500);
    mid.connect(bLP.input); mid.connect(bHP.input);
    const center = ctx.createGain();
    bLP.output.connect(center); bHP.output.connect(center);
    const sideNeg = ctx.createGain(); sideNeg.gain.value = -1;
    side.connect(sideNeg);
    const bMerge = ctx.createChannelMerger(2);
    center.connect(bMerge, 0, 0); center.connect(bMerge, 0, 1);
    side.connect(bMerge, 0, 0); sideNeg.connect(bMerge, 0, 1);
    bMerge.connect(out('beat'));
  }

  // ---- clock mapping ----
  stamp() {
    const ctx = this.ctx;
    let ts = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null;
    if (!ts || !ts.performanceTime || !ts.contextTime) {
      ts = { contextTime: ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0), performanceTime: performance.now() };
    }
    return ts;
  }
  perfToCtx(perf) { const ts = this.stamp(); return ts.contextTime + (perf - ts.performanceTime) / 1000; }
  ctxToPerf(t) { const ts = this.stamp(); return ts.performanceTime + (t - ts.contextTime) * 1000; }
  hostNow() { return performance.now() + this.clockOffset; }
  // shared (host perf ms) -> local ctx time at which to render
  sharedToCtx(sharedMs) { return this.perfToCtx(sharedMs - this.clockOffset - this.trimMs); }

  // ---- audio in ----
  // T = host perf time (ms) of chunk's first frame
  pushChunk(frame, T, sr, L, R) {
    if (!this.ctx) return;
    const ideal = this.sharedToCtx(T + this.bufferMs);
    const c = ideal - frame / sr;
    const headroom = (ideal - this.ctx.currentTime) * 1000;
    this.lastChunkHeadroom.push(headroom);
    if (this.lastChunkHeadroom.length > 100) this.lastChunkHeadroom.shift();
    this.player.port.postMessage({ type: 'chunk', frame, c, sr, L, R }, [L.buffer, R.buffer]);
  }
  headroomMs() {
    const h = this.lastChunkHeadroom;
    if (!h.length) return null;
    return Math.min(...h);
  }
  resetPlayer() { this.player?.port.postMessage({ type: 'reset' }); }

  // ---- controls (all scheduled on the shared clock) ----
  atCtx(sharedMs) { return Math.max(this.ctx.currentTime, this.sharedToCtx(sharedMs)); }

  setRole(role, sharedAt) {
    if (!ROLES[role]) role = 'full';
    this.role = role;
    if (!this.ctx) return;
    const t = sharedAt ? this.atCtx(sharedAt) : this.ctx.currentTime;
    for (const [name, g] of Object.entries(this.roleGains)) {
      g.gain.cancelScheduledValues(t);
      g.gain.setTargetAtTime(name === role ? 1 : 0, t, 0.04);
    }
  }
  setCrossover(freq) {
    this.crossover = freq;
    if (!this.ctx) return;
    for (const f of this.xoverFilters) f.frequency.setTargetAtTime(freq, this.ctx.currentTime, 0.05);
  }
  setFader(gain, sharedAt, glideMs = 60) {
    if (!this.ctx) return;
    const t = sharedAt ? this.atCtx(sharedAt) : this.ctx.currentTime;
    this.fader.gain.cancelScheduledValues(t);
    this.fader.gain.setTargetAtTime(gain, t, Math.max(0.005, glideMs / 3000));
    this.faderGain = gain;
  }
  setDrop(on, sharedAt) {
    if (!this.ctx) return;
    const t = sharedAt ? this.atCtx(sharedAt) : this.ctx.currentTime;
    const f = this.drop.frequency;
    f.cancelScheduledValues(t);
    if (on) { f.setValueAtTime(Math.max(10, f.value), t); f.exponentialRampToValueAtTime(700, t + 0.6); }
    else { f.setValueAtTime(10, t); }
  }
  setLaptopBass(on) {
    this.laptopBass = on;
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.enhance.gain.setTargetAtTime(on ? 0.5 : 0, t, 0.05);
    this.bassLift.gain.setTargetAtTime(on ? 1.4 : 1, t, 0.05);
  }
  setVolume(v) { if (this.ctx) this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.03); }
  setMuted(on, sharedAt) {
    if (!this.ctx) return;
    const t = sharedAt ? this.atCtx(sharedAt) : this.ctx.currentTime;
    this.roleOut.gain.cancelScheduledValues(t);
    this.roleOut.gain.setTargetAtTime(on ? 0 : 1, t, 0.02);
  }
  click(sharedAt) {
    // Calibration click: loud, mid-high, bypasses roles so even a bass laptop plays it.
    const ctx = this.ctx;
    const t = this.sharedToCtx(sharedAt);
    if (t < ctx.currentTime) return false;
    const osc = ctx.createOscillator();
    osc.frequency.value = 2200;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.9, t + 0.0008);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.03);
    osc.connect(g); g.connect(ctx.destination);
    osc.start(t); osc.stop(t + 0.04);
    return true;
  }
  async setSink(deviceId) {
    if (!this.ctx?.setSinkId) return false;
    await this.ctx.setSinkId(deviceId || '');
    return true;
  }
}
