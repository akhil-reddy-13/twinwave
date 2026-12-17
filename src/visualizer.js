import * as THREE from 'three';

// One continuous scene stretched across every device in the room. Each laptop
// renders its own slice (camera.setViewOffset), so the terrain, ripples and
// sweeps flow from one screen into the next when they sit side by side.

export const PRESETS = {
  mesh: { label: 'Mesh', a: '#4b2bff', b: '#c77dff', bg: '#000000', sun: false, amp: 6.5 },
  synthwave: { label: 'Synthwave', a: '#ff2a8a', b: '#2ee6ff', bg: '#07000f', sun: true, amp: 6 },
  aurora: { label: 'Aurora', a: '#00ffa8', b: '#3a6bff', bg: '#00040a', sun: false, amp: 7 },
  ember: { label: 'Ember', a: '#ff4d1a', b: '#ffd45c', bg: '#070200', sun: true, amp: 6.5 },
  mono: { label: 'Mono', a: '#9a9a9a', b: '#ffffff', bg: '#000000', sun: false, amp: 6.5 },
};

const COLS = 160; // log-spaced frequency columns
const ROWS = 110; // history rows (front = newest)
const MAX_RIPPLES = 8;
const W = 300, D = 210, Z0 = 34; // plane extents: x in [-W/2, W/2], z in [Z0-D, Z0]
const CAM = new THREE.Vector3(0, 7.5, 26);

const vert = /* glsl */ `
  uniform sampler2D uHist;
  uniform float uTime, uAmp, uKick, uCurve, uFreqDir, uIdle;
  uniform vec4 uRip[${MAX_RIPPLES}];
  uniform vec3 uCam;
  varying float vH;
  varying float vDist;
  varying float vX;
  void main() {
    vec3 p = position;
    float u = p.x / ${(W / 2).toFixed(1)};             // -1..1 across the wall
    float fx = uFreqDir == 0.0 ? abs(u) : (uFreqDir > 0.0 ? (u + 1.0) * 0.5 : (1.0 - u) * 0.5);
    fx = clamp(fx * 1.08, 0.0, 1.0);
    float depth = clamp((${(Z0 - 22).toFixed(1)} - p.z) / ${(D - 22).toFixed(1)}, 0.0, 1.0); // 0 front .. 1 back
    float s = texture2D(uHist, vec2(fx, depth)).r;
    float h = s * uAmp * (1.0 - 0.45 * depth);
    // idle swell so it never looks dead
    h += uIdle * (0.35 * sin(p.x * 0.12 + uTime * 0.7) * sin(p.z * 0.09 - uTime * 0.5) + 0.35);
    // kick bounce
    h += uKick * 1.6 * (0.6 + 0.4 * sin(p.x * 0.05 + p.z * 0.04));
    // shockwaves
    for (int i = 0; i < ${MAX_RIPPLES}; i++) {
      vec4 r = uRip[i];
      float age = uTime - r.z;
      if (r.w <= 0.0 || age < 0.0 || age > 4.0) continue;
      float d = distance(p.xz, r.xy);
      float front = age * 55.0;
      float band = exp(-pow((d - front) / 4.0, 2.0));
      h += r.w * 3.2 * band * exp(-age * 0.9);
    }
    p.y += h;
    vec2 dd = p.xz - uCam.xz;
    p.y -= dot(dd, dd) * uCurve;
    vH = h;
    vDist = length(p - uCam);
    vX = u;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }
`;

const frag = /* glsl */ `
  uniform vec3 uA, uB;
  uniform float uAmp, uGlow, uFlash;
  varying float vH;
  varying float vDist;
  varying float vX;
  void main() {
    float k = clamp(vH / (uAmp * 0.8), 0.0, 1.0);
    vec3 c = mix(uA, uB, k);
    c += vec3(1.0) * pow(k, 4.0) * 0.3;
    float fog = 1.0 - smoothstep(60.0, 230.0, vDist);
    fog *= smoothstep(4.0, 14.0, vDist);
    float a = fog * (0.55 + 0.45 * k) * uGlow;
    gl_FragColor = vec4(c * (1.0 + uFlash * 2.0), a);
  }
`;

export class Visualizer {
  constructor(canvas) {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(58, 1, 0.1, 600);
    this.camera.position.copy(CAM);
    this.camera.lookAt(0, 4, -40);
    this.index = 0; this.count = 1;
    this.analyser = null;
    this.freq = null;
    this.ripples = []; // {x, z, t, s}
    this.kickT = -10; this.kickS = 0;
    this.flashT = -10;
    this.glow = 1; this.glowTarget = 1;
    this.freqDir = 0;
    // Shared timebase (ms) so idle motion + ripples line up across screens.
    this.clock = () => performance.now();

    const hist = new Uint8Array(COLS * ROWS * 4);
    this.histData = hist;
    this.hist = new THREE.DataTexture(hist, COLS, ROWS, THREE.RGBAFormat);
    this.hist.magFilter = THREE.LinearFilter; this.hist.minFilter = THREE.LinearFilter;
    this.hist.needsUpdate = true;

    const geo = new THREE.PlaneGeometry(W, D, 300, 210);
    geo.rotateX(-Math.PI / 2);
    geo.translate(0, 0, Z0 - D / 2);
    this.uniforms = {
      uHist: { value: this.hist }, uTime: { value: 0 }, uAmp: { value: 9 }, uKick: { value: 0 },
      uCurve: { value: 0.0009 }, uFreqDir: { value: 0 }, uIdle: { value: 1 },
      uRip: { value: Array.from({ length: MAX_RIPPLES }, () => new THREE.Vector4()) },
      uCam: { value: CAM.clone() }, uA: { value: new THREE.Color() }, uB: { value: new THREE.Color() },
      uGlow: { value: 1 }, uFlash: { value: 0 },
    };
    this.mesh = new THREE.Mesh(geo, new THREE.ShaderMaterial({
      uniforms: this.uniforms, vertexShader: vert, fragmentShader: frag,
      wireframe: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    }));
    this.scene.add(this.mesh);

    // stars
    const n = 2600, pos = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const th = Math.random() * Math.PI * 2, ph = Math.random() * Math.PI * 0.42;
      const r = 400;
      pos[i * 3] = r * Math.cos(th) * Math.sin(ph + 0.2) * 1.6;
      pos[i * 3 + 1] = r * Math.cos(ph) * 0.5 - 20;
      pos[i * 3 + 2] = -Math.abs(r * Math.sin(th) * Math.sin(ph + 0.2)) - 60;
    }
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.starMat = new THREE.PointsMaterial({ size: 1.3, color: 0xffffff, transparent: true, opacity: 0.7, sizeAttenuation: false, depthWrite: false });
    this.stars = new THREE.Points(sg, this.starMat);
    this.scene.add(this.stars);

    // sun (synthwave / ember)
    this.sunUniforms = { uA: { value: new THREE.Color() }, uB: { value: new THREE.Color() }, uTime: { value: 0 }, uPulse: { value: 0 } };
    this.sun = new THREE.Mesh(new THREE.CircleGeometry(48, 96), new THREE.ShaderMaterial({
      uniforms: this.sunUniforms, transparent: true, depthWrite: false,
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
      fragmentShader: `uniform vec3 uA, uB; uniform float uTime, uPulse; varying vec2 vUv;
        void main(){ float y = vUv.y; vec3 c = mix(uA, uB, y);
          float stripe = step(0.5, fract(y * 14.0 - uTime * 0.6)) + step(0.55, y);
          float a = (y > 0.55 ? 1.0 : clamp(stripe, 0.0, 1.0)) * (0.85 + uPulse * 0.4);
          gl_FragColor = vec4(c * (1.0 + uPulse), a); }`,
    }));
    this.sun.position.set(0, 26, -260);
    this.scene.add(this.sun);

    this.setPreset('mesh');
    this.resize();
    window.addEventListener('resize', () => this.resize());
    this.loop = this.loop.bind(this);
    this.running = true;
    requestAnimationFrame(this.loop);
  }

  setPreset(name) {
    const p = PRESETS[name] || PRESETS.mesh;
    this.preset = name in PRESETS ? name : 'mesh';
    this.uniforms.uA.value.set(p.a); this.uniforms.uB.value.set(p.b);
    this.uniforms.uAmp.value = p.amp;
    this.sunUniforms.uA.value.set(p.a); this.sunUniforms.uB.value.set(p.b);
    this.sun.visible = p.sun;
    this.scene.background = new THREE.Color(p.bg);
  }
  setWall(index, count) { this.index = index; this.count = Math.max(1, count); this.resize(); }
  setFreqDir(d) { this.uniforms.uFreqDir.value = d; }
  setGlow(g) { this.glowTarget = g; }

  resize() {
    const w = this.canvas.clientWidth || window.innerWidth, h = this.canvas.clientHeight || window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    if (this.count > 1) this.camera.setViewOffset(w * this.count, h, w * this.index, 0, w, h);
    else this.camera.clearViewOffset();
    this.camera.updateProjectionMatrix();
    this.w = w; this.h = h;
  }

  // x01: 0..1 across the whole wall; tShared: shared-clock ms when it should hit
  kick(x01, strength, tShared) {
    const t = tShared / 1000;
    // world x on the plane at ripple depth, so the origin sits under that screen
    const zr = -18;
    const dist = CAM.z - zr;
    const halfH = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * dist;
    const fullAspect = (this.w * this.count) / this.h;
    const x = (x01 - 0.5) * 2 * halfH * fullAspect;
    this.ripples.push({ x, z: zr, t, s: 0.5 + Math.min(1, strength) * 0.7 });
    if (this.ripples.length > MAX_RIPPLES) this.ripples.shift();
    this.pendingKicks = this.pendingKicks || [];
    this.pendingKicks.push({ t, s: strength });
  }
  flash(tShared) { this.flashT = tShared / 1000; }

  loop() {
    if (!this.running) return;
    requestAnimationFrame(this.loop);
    const now = this.clock() / 1000;
    const u = this.uniforms;
    u.uTime.value = now;
    this.sunUniforms.uTime.value = now;

    // audio -> history texture
    let energy = 0, treble = 0;
    if (this.analyser) {
      const a = this.analyser;
      if (!this.freq || this.freq.length !== a.frequencyBinCount) this.freq = new Uint8Array(a.frequencyBinCount);
      a.getByteFrequencyData(this.freq);
      const sr = a.context.sampleRate, binHz = sr / a.fftSize;
      const d = this.histData;
      d.copyWithin(COLS * 4, 0, COLS * (ROWS - 1) * 4); // scroll back one row
      for (let c = 0; c < COLS; c++) {
        const f = 28 * Math.pow(15000 / 28, c / (COLS - 1));
        const b = Math.min(this.freq.length - 1, Math.round(f / binHz));
        let v = this.freq[b] / 255;
        v = Math.max(0, (v - 0.25) / 0.75);
        v = Math.pow(v, 1.5);
        const byte = Math.min(255, v * 255);
        d[c * 4] = byte; d[c * 4 + 1] = byte; d[c * 4 + 2] = byte; d[c * 4 + 3] = 255;
        energy += v;
        if (c > COLS * 0.7) treble += v;
      }
      energy /= COLS; treble /= COLS * 0.3;
      this.hist.needsUpdate = true;
    }
    u.uIdle.value += ((energy < 0.02 ? 1 : 0.15) - u.uIdle.value) * 0.03;

    // kick envelope from scheduled kicks
    let kick = 0;
    this.pendingKicks = (this.pendingKicks || []).filter((k) => now - k.t < 1.5);
    for (const k of this.pendingKicks) { const age = now - k.t; if (age >= 0) kick += Math.min(1.2, k.s) * Math.exp(-age * 7); }
    u.uKick.value = kick;
    this.ripples.forEach((r, i) => u.uRip.value[i].set(r.x, r.z, r.t, r.s));
    for (let i = this.ripples.length; i < MAX_RIPPLES; i++) u.uRip.value[i].set(0, 0, 0, 0);

    const fa = now - this.flashT;
    u.uFlash.value = fa >= 0 && fa < 1 ? Math.exp(-fa * 4) : 0;
    this.glow += (this.glowTarget - this.glow) * 0.08;
    u.uGlow.value = 0.25 + 0.75 * this.glow;
    this.sunUniforms.uPulse.value = kick * 0.5;

    this.starMat.opacity = 0.35 + Math.min(0.65, treble * 1.4 + kick * 0.2);
    this.camera.position.y = CAM.y + kick * 0.35 + Math.sin(now * 0.3) * 0.3;
    this.camera.position.x = Math.sin(now * 0.17) * 0.8;
    this.camera.lookAt(this.camera.position.x * 0.5, 4, -40);

    this.renderer.render(this.scene, this.camera);
  }
}
