// Host-side audio sources. Every source ends up in a tw-capture worklet.

const RAW = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

export async function listDevices() {
  const devs = await navigator.mediaDevices.enumerateDevices();
  return {
    inputs: devs.filter((d) => d.kind === 'audioinput'),
    outputs: devs.filter((d) => d.kind === 'audiooutput'),
  };
}

export async function ensureMicPermission() {
  const s = await navigator.mediaDevices.getUserMedia({ audio: true });
  s.getTracks().forEach((t) => t.stop());
}

export class Capture {
  constructor(engine, onChunk) {
    this.engine = engine;
    this.onChunk = onChunk;
    this.node = null;
    this.source = null;
    this.stream = null;
    this.audioEl = null;
    this.kind = null;
    this.onEnded = null;
  }

  async attach(sourceNode, kind) {
    const ctx = this.engine.ctx;
    this.kind = kind;
    this.node = new AudioWorkletNode(ctx, 'tw-capture', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 2, channelCountMode: 'explicit' });
    this.node.port.onmessage = (e) => {
      const { frame, time, sr, L, R } = e.data;
      // label each chunk with host perf time (the shared clock)
      this.onChunk(frame, this.engine.ctxToPerf(time), sr, L, R);
    };
    this.source = sourceNode;
    sourceNode.connect(this.node);
  }

  async fromTab() {
    this.stop();
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: 'browser' },
      audio: { ...RAW, suppressLocalAudioPlayback: true },
      preferCurrentTab: false,
      monitorTypeSurfaces: 'exclude',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
      systemAudio: 'include',
    });
    const audio = stream.getAudioTracks();
    if (!audio.length) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error('No sound came through. Pick the Spotify tab (under Chrome Tab) and keep "Also share tab audio" on.');
    }
    // We only want sound. Dropping the video track keeps the audio flowing.
    stream.getVideoTracks().forEach((t) => t.stop());
    this.stream = stream;
    audio[0].addEventListener('ended', () => this.onEnded?.());
    await this.attach(this.engine.ctx.createMediaStreamSource(new MediaStream(audio)), 'tab');
    return audio[0].label || 'Shared tab';
  }

  async fromInput(deviceId) {
    this.stop();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { ...RAW, deviceId: deviceId ? { exact: deviceId } : undefined, channelCount: { ideal: 2 } },
    });
    this.stream = stream;
    const track = stream.getAudioTracks()[0];
    track.addEventListener('ended', () => this.onEnded?.());
    await this.attach(this.engine.ctx.createMediaStreamSource(stream), 'input');
    return track.label || 'Audio input';
  }

  async fromFile(file) {
    this.stop();
    const el = new Audio();
    el.src = URL.createObjectURL(file);
    el.loop = true;
    el.crossOrigin = 'anonymous';
    this.audioEl = el;
    const node = this.engine.ctx.createMediaElementSource(el);
    await this.attach(node, 'file');
    await el.play();
    return file.name;
  }

  stop() {
    try { this.source?.disconnect(); } catch {}
    try { this.node?.port.close(); this.node?.disconnect(); } catch {}
    this.stream?.getTracks().forEach((t) => t.stop());
    if (this.audioEl) { this.audioEl.pause(); URL.revokeObjectURL(this.audioEl.src); }
    this.node = this.source = this.stream = this.audioEl = null;
    this.kind = null;
  }
}

// Mic recorder for calibration. Returns { samples, sr, t0 } where t0 is the ctx time of sample 0.
export async function recordMic(ctx, seconds) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { ...RAW, channelCount: 1 } });
  const src = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'tw-capture', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' });
  const chunks = [];
  let t0 = null, sr = ctx.sampleRate;
  node.port.onmessage = (e) => {
    if (t0 === null) { t0 = e.data.time; sr = e.data.sr; }
    chunks.push(e.data.L);
  };
  src.connect(node);
  await new Promise((r) => setTimeout(r, seconds * 1000));
  src.disconnect(); node.port.close();
  stream.getTracks().forEach((t) => t.stop());
  const total = chunks.reduce((a, c) => a + c.length, 0);
  const samples = new Float32Array(total);
  let o = 0; for (const c of chunks) { samples.set(c, o); o += c.length; }
  return { samples, sr, t0 };
}
