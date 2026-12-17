import { Engine, ROLES } from './engine.js';
import { Capture, listDevices, ensureMicPermission, recordMic } from './capture.js';
import { HostRoom, JoinRoom, encodeAudio, decodeAudio, normCode } from './net.js';
import { ClockSync, KickDetector, findOnsets } from './analysis.js';
import { Visualizer, PRESETS } from './visualizer.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const engine = new Engine();
window.__tw = { engine };
let vis = null;

// ---------------- helpers ----------------
let toastTimer;
function toast(msg, ms = 3500) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const show = (el, on = true) => (typeof el === 'string' ? $(el) : el).classList.toggle('hidden', !on);

const MODE_ROLES = { mirror: ['full', 'full'], split: ['bass', 'treble'], wide: ['left', 'right'], vocals: ['vocals', 'beat'] };
function roleFor(mode, index, count, swapped) {
  if (count < 2 || mode === 'mirror') return 'full';
  return (MODE_ROLES[mode] || MODE_ROLES.mirror)[(index + (swapped ? 1 : 0)) % 2];
}
function faderGain(x, index, count) { // equal-power pan across laptops spread 0..1
  if (x == null || count < 2) return 1;
  const d = Math.min(1, Math.abs(x - index / (count - 1)) * (count - 1));
  return Math.cos((d * Math.PI) / 2);
}
const wallX = (x, count) => (count < 2 ? 0.5 : (x * (count - 1) + 0.5) / count);
const ROLE_WORD = { full: 'FULL SONG', bass: 'BASS', treble: 'TREBLE', left: 'LEFT', right: 'RIGHT', vocals: 'VOCALS', beat: 'BEAT' };

// ---------------- stage + shared chrome ----------------
function ensureStage() {
  if (vis) return;
  vis = new Visualizer($('#stage'));
  vis.analyser = engine.preAnalyser;
  vis.clock = () => performance.now() + engine.clockOffset + engine.trimMs;
  buildVisChips();
  wireCommonControls();
  keepAwake();
}

let visPicked = null; // host hook
function pickVis(k, fromHost = false) {
  vis.setPreset(k);
  $$('#visChips button').forEach((b) => b.classList.toggle('on', b.dataset.vis === k));
  const p = PRESETS[k];
  $('#visSwatch').style.background = `linear-gradient(135deg, ${p.a}, ${p.b})`;
  if (!fromHost) visPicked?.(k);
}
function buildVisChips() {
  const box = $('#visChips');
  box.innerHTML = '';
  for (const [k, p] of Object.entries(PRESETS)) {
    const b = document.createElement('button');
    b.dataset.vis = k;
    b.innerHTML = `<i style="background:linear-gradient(135deg,${p.a},${p.b})"></i>${p.label}`;
    b.onclick = () => pickVis(k);
    box.appendChild(b);
  }
  pickVis(vis.preset, true);
}
function cycleVis() {
  const keys = Object.keys(PRESETS);
  const k = keys[(keys.indexOf(vis.preset) + 1) % keys.length];
  pickVis(k);
  toast(PRESETS[k].label, 1200);
}

const drawer = {
  open() { $('#drawer').classList.add('open'); wake(); },
  close() { $('#drawer').classList.remove('open'); },
  toggle() { $('#drawer').classList.contains('open') ? this.close() : this.open(); },
};

// auto-hide the HUD when the mouse is still, so the visuals take over
let idleTimer, liveMode = false;
function wake() {
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (liveMode && !$('#drawer').classList.contains('open') && !$('#dock:hover')) document.body.classList.add('idle');
  }, 3500);
}
['mousemove', 'pointerdown', 'keydown', 'touchstart'].forEach((e) => window.addEventListener(e, wake, { passive: true }));

let onTrimChanged = null;
function setTrim(ms) {
  ms = Math.max(-250, Math.min(250, Math.round(ms)));
  $('#trim').value = ms; engine.trimMs = ms; store.set('tw-trim', ms);
  $('#trimOut').textContent = `${ms > 0 ? '+' : ''}${ms} ms`;
  onTrimChanged?.();
}
function wireCommonControls() {
  const vol = $('#vol');
  const showVol = () => ($('#volOut').textContent = `${Math.round(vol.value * 100)}%`);
  vol.oninput = () => { engine.setVolume(Number(vol.value)); showVol(); };
  showVol();
  setTrim(Number(store.get('tw-trim') || 0));
  $('#trim').oninput = (e) => setTrim(Number(e.target.value));
  $('#gearBtn').onclick = $('#gearBtnGuest').onclick = () => drawer.toggle();
  $('#closeDrawer').onclick = () => drawer.close();
  $('#visBtn').onclick = cycleVis;
  const fs = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen().catch(() => {}));
  $('#fsBtn').onclick = fs;
  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox') return;
    if (e.key === 'f' || e.key === 'F') fs();
    if (e.key === 'v' || e.key === 'V') cycleVis();
    if (e.key === 'Escape') drawer.close();
  });
}

async function keepAwake() {
  try {
    let lock = await navigator.wakeLock?.request('screen');
    document.addEventListener('visibilitychange', async () => {
      if (document.visibilityState === 'visible' && (!lock || lock.released)) lock = await navigator.wakeLock?.request('screen').catch(() => null);
    });
  } catch {}
}

async function fillOutputs(sel, row, preferBuiltIn) {
  if (!engine.ctx?.setSinkId) { show(row, false); return; }
  const { outputs } = await listDevices();
  if (!outputs.some((d) => d.label)) { show(row, false); return; }
  show(row, true);
  sel.innerHTML = outputs.map((d) => `<option value="${esc(d.deviceId)}">${esc(d.label || 'Speakers')}</option>`).join('');
  // Never play into BlackHole by accident (e.g. Mac output left on it from an earlier session).
  const def = outputs.find((d) => d.deviceId === 'default');
  if (preferBuiltIn || /blackhole/i.test(def?.label || '')) {
    const pick = outputs.find((d) => !/blackhole|aggregate|multi-output/i.test(d.label) && /speaker|macbook|built-in|headphone|airpods/i.test(d.label))
      || outputs.find((d) => !/blackhole/i.test(d.label) && d.deviceId !== 'default');
    if (pick) { sel.value = pick.deviceId; await engine.setSink(pick.deviceId).catch(() => {}); }
  }
  sel.onchange = () => engine.setSink(sel.value).catch((e) => toast(`Couldn't switch speakers: ${e.message}`));
}

// =====================================================================
// HOST
// =====================================================================
async function startHost() {
  const err = $('#landingErr');
  err.textContent = '';
  const btn = $('#hostBtn');
  btn.disabled = true; btn.textContent = 'Starting…';
  const room = new HostRoom();
  try { await engine.init(); await room.open(); }
  catch (e) {
    err.textContent = `Couldn't start a room: ${e.message || e.type || e}`;
    btn.disabled = false; btn.textContent = 'Start a room';
    return;
  }
  document.body.classList.remove('guest');
  ensureStage();
  show('#landing', false);
  show('#setup', true);

  const S = { mode: 'split', swapped: false, crossover: engine.crossover, buffer: 300, visual: vis.preset, fader: 'off', faderX: 0.5, beatEvery: 2, sweepSec: 4 };
  const HOST = 'host';
  const devices = new Map([[HOST, { id: HOST, name: 'This laptop', trim: 0, stats: {}, lastSeen: Infinity }]]);
  const order = [HOST];
  const capture = new Capture(engine, onChunk);
  const kicks = new KickDetector();
  let kickCount = 0, dropOn = false, calibrating = false, sourceLive = false, quietSince = null, warnedQuiet = false;

  const joinUrl = `${location.host}`;
  const joinLink = `${location.origin}/?join=${room.code}`;
  $$('.roomCode').forEach((e) => (e.textContent = room.code));
  $$('.joinUrl').forEach((e) => (e.textContent = joinUrl));
  history.replaceState(null, '', '/');
  $$('.copyLink').forEach((b) => (b.onclick = async () => {
    try { await navigator.clipboard.writeText(joinLink); toast('Link copied. Open it on the other laptop.'); }
    catch { toast(joinLink, 8000); }
  }));

  // ---------- state fan-out ----------
  const indexOf = (id) => order.indexOf(id);
  const freqDir = (count) => (S.mode !== 'split' || count < 2 ? 0 : roleFor('split', 0, count, S.swapped) === 'bass' ? 1 : -1);
  function pushState(soon = 80) {
    const count = order.length, at = engine.hostNow() + soon;
    const fx = S.fader === 'off' ? null : S.faderX;
    for (const id of order) {
      const index = indexOf(id);
      const msg = { type: 'state', at, index, count, role: roleFor(S.mode, index, count, S.swapped), crossover: S.crossover, buffer: S.buffer, visual: S.visual, freqDir: freqDir(count), faderX: fx, laptopBass: engine.laptopBass };
      if (id === HOST) applyState(msg); else room.send(id, msg);
    }
    render();
  }
  function sendFader(x, glide, soon = 60) {
    if (x != null) S.faderX = x;
    const msg = { type: 'fader', at: engine.hostNow() + soon, x, glide };
    room.broadcast(msg);
    applyFader(msg, indexOf(HOST), order.length);
    if (x != null) $('#fader').value = x;
  }
  function broadcast(msg) { room.broadcast(msg); handleCommon(msg); }

  // ---------- guests ----------
  room.onJoin = (id, meta) => {
    devices.set(id, { id, name: (meta.name || '').trim() || `Laptop ${order.length + 1}`, trim: 0, stats: {}, lastSeen: performance.now() });
    order.push(id);
    toast(`${devices.get(id).name} joined. It's on the ${order.length === 2 ? 'right' : 'far right'}.`);
    pushState(150);
  };
  room.onLeave = (id) => {
    const d = devices.get(id);
    devices.delete(id);
    const i = order.indexOf(id); if (i >= 0) order.splice(i, 1);
    if (d) toast(`${d.name} left`);
    pushState();
  };
  room.onMessage = (id, msg) => {
    const d = devices.get(id);
    if (!d) return;
    d.lastSeen = performance.now();
    if (msg.type === 'ping') room.send(id, { type: 'pong', t0: msg.t0, th: performance.now() });
    else if (msg.type === 'stats') { d.stats = msg; d.trim = msg.trim ?? d.trim; }
  };
  setInterval(() => {
    const now = performance.now();
    for (const [id, d] of devices) if (id !== HOST && now - d.lastSeen > 8000) room.onLeave(id);
    renderGuests();
  }, 1000);

  // ---------- audio in ----------
  function onChunk(frame, T, sr, L, R) {
    // gentle nudge if the tab is connected but silent
    let e = 0; for (let i = 0; i < L.length; i += 8) e += L[i] * L[i];
    if (e < 1e-7) { quietSince ??= T; if (!warnedQuiet && T - quietSince > 4000 && sourceLive) { warnedQuiet = true; toast('Connected, but no sound yet. Press play in Spotify.', 5000); } }
    else { quietSince = null; warnedQuiet = false; }

    const s = kicks.process(L, R, sr, T);
    if (s > 0) {
      kickCount++;
      const count = order.length;
      const x01 = S.fader !== 'off' ? wallX(S.faderX, count) : (kickCount % count + 0.5) / count;
      broadcast({ type: 'kick', at: T + S.buffer, x: x01, s });
      if (S.fader === 'beat' && count > 1 && kickCount % S.beatEvery === 0) {
        const next = (Math.round(S.faderX * (count - 1)) + 1) % count;
        S.faderX = next / (count - 1);
        const msg = { type: 'fader', at: T + S.buffer - 15, x: S.faderX, glide: 40 }; // lands right on the kick
        room.broadcast(msg); applyFader(msg, indexOf(HOST), count);
        $('#fader').value = S.faderX;
      }
    }
    if (room.conns.size) room.sendAudio(encodeAudio(T, frame, sr, L, R));
    engine.pushChunk(frame, T, sr, L, R);
  }
  setInterval(() => { // sweep
    if (S.fader !== 'sweep' || order.length < 2) return;
    const t = engine.hostNow() + 120;
    const ph = (t / 1000 / S.sweepSec) % 1;
    const x = 0.5 - 0.5 * Math.cos(Math.PI * (ph < 0.5 ? ph * 2 : 2 - ph * 2));
    S.faderX = x;
    const msg = { type: 'fader', at: t, x, glide: 60 };
    room.broadcast(msg); applyFader(msg, indexOf(HOST), order.length);
    $('#fader').value = x;
  }, 50);

  // ---------- source ----------
  function sourceConnected(label) {
    sourceLive = true;
    $('#srcErr').textContent = '';
    const st = $('#srcStatus'); st.className = 'status'; st.textContent = label;
    $('#step1').classList.add('done'); $('#step2').classList.add('done');
    setTimeout(goLive, 700);
  }
  function sourceLost(msg) {
    sourceLive = false;
    const st = $('#srcStatus'); st.className = 'status off'; st.textContent = 'Not connected';
    $('#step1').classList.remove('done'); $('#step2').classList.remove('done');
    goSetup();
    if (msg) toast(msg);
  }
  capture.onEnded = () => sourceLost('Music source disconnected');

  $('#connectTab').onclick = async () => {
    $('#srcErr').textContent = '';
    try {
      if (!navigator.mediaDevices.getDisplayMedia) throw new Error('This needs Chrome or Edge on a computer.');
      await fillOutputs($('#outSel'), $('#outRow'), false).catch(() => {});
      await capture.fromTab();
      sourceConnected('Spotify tab');
    } catch (e) {
      if (e.name === 'NotAllowedError' || e.name === 'AbortError') return;
      $('#srcErr').textContent = e.message || String(e);
    }
  };
  $('#useFile').onclick = () => $('#fileIn').click();
  $('#fileIn').onchange = async () => {
    const f = $('#fileIn').files[0];
    if (!f) return;
    try { await fillOutputs($('#outSel'), $('#outRow'), false).catch(() => {}); sourceConnected(await capture.fromFile(f)); }
    catch (e) { $('#srcErr').textContent = e.message; }
    $('#fileIn').value = '';
  };
  $('#useInput').onclick = async () => {
    try {
      await ensureMicPermission();
      const { inputs } = await listDevices();
      const sel = $('#inputSel');
      sel.innerHTML = inputs.map((d) => `<option value="${esc(d.deviceId)}">${esc(d.label || 'Input')}</option>`).join('');
      const bh = inputs.find((d) => /blackhole/i.test(d.label));
      show('#inputOpts', true);
      if (!bh) {
        $('#bhHint').innerHTML = 'BlackHole isn\'t installed yet. It\'s a free virtual audio cable for Mac: run <code>brew install blackhole-2ch</code>, then restart your Mac.';
        return;
      }
      sel.value = bh.deviceId;
      $('#bhHint').textContent = 'Set your Mac\'s sound output to BlackHole 2ch, then press play in the Spotify app. "Play on" should be your real speakers.';
      await fillOutputs($('#outputSel'), $('#outputSel').closest('label'), true);
      const go = async () => sourceConnected(await capture.fromInput(sel.value));
      sel.onchange = () => go().catch((e) => ($('#srcErr').textContent = e.message));
      await go();
    } catch (e) {
      $('#srcErr').textContent = e.name === 'NotAllowedError' ? 'Chrome needs audio-input permission for BlackHole.' : e.message;
    }
  };
  $('#changeSrc').onclick = () => { drawer.close(); capture.stop(); sourceLost(); };

  function goLive() {
    if (!sourceLive) return;
    show('#setup', false); show('#hud', true);
    liveMode = true; wake();
    if (order.length < 2) toast(`Now open ${joinUrl} on the other laptop and enter ${room.code}`, 6000);
  }
  function goSetup() { liveMode = false; document.body.classList.remove('idle'); show('#hud', false); show('#setup', true); }
  $('#roomPill').onclick = () => drawer.open();

  // ---------- dock ----------
  $$('#modeSeg button').forEach((b) => (b.onclick = () => {
    S.mode = b.dataset.mode; pushState();
    if (order.length < 2) toast('Modes kick in once the second laptop joins');
  }));
  $$('#motionSeg button').forEach((b) => (b.onclick = () => {
    S.fader = b.dataset.fader;
    if (S.fader === 'off') sendFader(null, 200);
    else if (S.fader === 'beat') sendFader(0, 120);
    if (S.fader !== 'off' && order.length < 2) toast('Motion needs a second laptop');
    render();
  }));
  const dropBtn = $('#dropBtn');
  const setDrop = (on) => {
    if (on === dropOn) return;
    dropOn = on;
    dropBtn.classList.toggle('active', on);
    broadcast({ type: 'drop', on, at: engine.hostNow() + 50 });
  };
  dropBtn.addEventListener('pointerdown', (e) => { e.preventDefault(); dropBtn.setPointerCapture(e.pointerId); setDrop(true); });
  dropBtn.addEventListener('pointerup', () => setDrop(false));
  dropBtn.addEventListener('pointercancel', () => setDrop(false));
  window.addEventListener('keydown', (e) => { if (liveMode && e.code === 'Space' && !e.repeat && e.target.tagName !== 'INPUT') { e.preventDefault(); setDrop(true); } });
  window.addEventListener('keyup', (e) => { if (e.code === 'Space') setDrop(false); });

  // ---------- drawer controls ----------
  $('#swapBtn').onclick = () => { S.swapped = !S.swapped; pushState(); };
  const xover = $('#xover');
  xover.value = S.crossover;
  xover.oninput = () => { S.crossover = Number(xover.value); pushState(30); };
  $('#laptopBass').onchange = (e) => { engine.setLaptopBass(e.target.checked); pushState(); };
  const beatEvery = $('#beatEvery'), sweepSec = $('#sweepSec');
  beatEvery.oninput = () => { S.beatEvery = Number(beatEvery.value); render(); };
  sweepSec.oninput = () => { S.sweepSec = Number(sweepSec.value); render(); };
  $('#fader').oninput = (e) => { S.fader = 'manual'; sendFader(Number(e.target.value), 40, 40); render(); };
  const buf = $('#buffer');
  buf.value = S.buffer;
  buf.oninput = () => { S.buffer = Number(buf.value); $('#bufferOut').textContent = `${S.buffer} ms`; };
  buf.onchange = () => pushState();
  $('#bufferOut').textContent = `${S.buffer} ms`;
  visPicked = (k) => { S.visual = k; pushState(); };
  onTrimChanged = () => { devices.get(HOST).trim = engine.trimMs; };
  fillOutputs($('#outSel'), $('#outRow'), false).catch(() => show('#outRow', false));

  // ---------- mic calibration ----------
  $('#calBtn').onclick = async () => {
    if (calibrating) return;
    const msgEl = $('#calMsg');
    if (order.length < 2) { msgEl.textContent = 'Needs the other laptop in the room first.'; return; }
    calibrating = true;
    msgEl.textContent = 'Listening… keep the room quiet for 3 seconds.';
    try {
      const ids = [...order], N = ids.length, ROUNDS = 3, GAP = 450;
      broadcast({ type: 'mute', on: true, at: engine.hostNow() + 30 });
      const rec = recordMic(engine.ctx, 0.6 + (ROUNDS * N * GAP) / 1000 + 0.8);
      await new Promise((r) => setTimeout(r, 250));
      const base = engine.hostNow() + 450;
      const sched = [];
      for (let r = 0; r < ROUNDS; r++) for (let i = 0; i < N; i++) sched.push({ id: ids[i], at: base + (r * N + i) * GAP });
      for (const id of ids) {
        const ats = sched.filter((s) => s.id === id).map((s) => s.at);
        if (id === HOST) ats.forEach((at) => engine.click(at)); else room.send(id, { type: 'clicks', ats });
      }
      const { samples, sr, t0 } = await rec;
      broadcast({ type: 'mute', on: false, at: engine.hostNow() + 30 });
      const onsets = findOnsets(samples, sr);
      const rel = sched.map((s) => (s.at - sched[0].at) / 1000);
      const firstExpected = (sched[0].at - engine.ctxToPerf(t0)) / 1000;
      let bestL = 0, bestScore = -1;
      for (let L = firstExpected - 0.1; L < firstExpected + 0.6; L += 0.001) {
        let score = 0;
        for (const e of rel) if (onsets.some((o) => Math.abs(o - (e + L)) < 0.04)) score++;
        if (score > bestScore) { bestScore = score; bestL = L; }
      }
      const resid = new Map(ids.map((id) => [id, []]));
      sched.forEach((s, k) => {
        const e = rel[k] + bestL;
        let best = null;
        for (const o of onsets) if (Math.abs(o - e) < 0.12 && (best === null || Math.abs(o - e) < Math.abs(best - e))) best = o;
        if (best !== null) resid.get(s.id).push(best - e);
      });
      const med = (a) => { const b = [...a].sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
      if (!resid.get(HOST).length) throw new Error('Couldn\'t hear this laptop\'s click. Turn the volume up and try again.');
      const refMed = med(resid.get(HOST));
      const out = [];
      for (const id of ids) {
        if (id === HOST) continue;
        const r = resid.get(id), d = devices.get(id);
        if (!r.length) { out.push(`Couldn't hear ${d.name}. Turn it up?`); continue; }
        const lateMs = (med(r) - refMed) * 1000;
        room.send(id, { type: 'trimAdjust', ms: lateMs });
        out.push(Math.abs(lateMs) < 3 ? `${d.name} was already in sync.` : `${d.name} was ${Math.abs(lateMs).toFixed(0)} ms ${lateMs > 0 ? 'late' : 'early'}. Fixed.`);
      }
      msgEl.textContent = out.join(' ');
    } catch (e) {
      broadcast({ type: 'mute', on: false, at: engine.hostNow() + 30 });
      msgEl.textContent = e.name === 'NotAllowedError' ? 'This needs microphone access.' : e.message;
    }
    calibrating = false;
  };

  // ---------- render ----------
  function renderGuests() {
    const count = order.length;
    const rows = order.filter((id) => id !== HOST).map((id) => {
      const d = devices.get(id), st = d.stats, h = st.headroom;
      const cls = h == null ? 'warn' : h < 15 || (st.underrunsRecent ?? 0) > 0 ? 'bad' : h < 50 ? 'warn' : '';
      const meta = h == null ? 'syncing…' : cls === 'bad' ? 'cutting out. Raise Buffer under Connection details' : 'in sync';
      return `<div class="guest"><span class="dot ${cls}"></span><span>${esc(d.name)} <span class="meta">· ${meta}</span></span><span class="role">${ROLE_WORD[roleFor(S.mode, indexOf(id), count, S.swapped)]}</span></div>`;
    });
    const html = rows.length ? rows.join('') : '<div class="waiting">Waiting for the other laptop…</div>';
    $$('.guests').forEach((e) => (e.innerHTML = html));
    $('#step3').classList.toggle('done', rows.length > 0);
    const bad = order.some((id) => id !== HOST && (devices.get(id).stats.underrunsRecent ?? 0) > 0);
    $('#roomPill .dot').className = `dot ${count < 2 ? 'warn' : bad ? 'bad' : ''}`;
    $('#roomPillText').textContent = count < 2 ? `Invite: ${room.code}` : `${room.code} · ${count} laptops`;
  }
  function render() {
    $$('#modeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === S.mode));
    $$('#motionSeg button').forEach((b) => b.classList.toggle('on', b.dataset.fader === S.fader));
    show('#xoverRow', S.mode === 'split');
    $('#xoverOut').textContent = `${S.crossover} Hz`;
    $('#beatOut').textContent = `${S.beatEvery} kick${S.beatEvery > 1 ? 's' : ''}`;
    $('#sweepOut').textContent = `${S.sweepSec}s`;
    $('#faderOut').textContent = S.fader === 'off' ? 'even' : S.fader === 'manual' ? `${Math.round((1 - S.faderX) * 100)}/${Math.round(S.faderX * 100)}` : 'auto';
    renderGuests();
  }

  setInterval(() => {
    const h = engine.headroomMs(), st = engine.stats, bpm = kicks.bpm();
    $('#syncStats').textContent = [
      `buffer ahead: ${h == null ? '—' : `${Math.round(h)} ms`}`,
      `drift: ${st.errMs != null ? st.errMs.toFixed(2) : '—'} ms · dropouts: ${st.underruns ?? 0}`,
      bpm ? `tempo ≈ ${bpm} bpm` : '',
    ].filter(Boolean).join('\n');
  }, 700);

  pushState(0);
}

// =====================================================================
// GUEST
// =====================================================================
async function startGuest(code) {
  const err = $('#landingErr');
  err.textContent = '';
  const btn = $('#joinForm button');
  btn.disabled = true; btn.textContent = '…';
  const room = new JoinRoom();
  const clock = new ClockSync();
  const name = store.get('tw-name') || '';
  try { await engine.init(); await room.connect(code, name); }
  catch (e) {
    err.textContent = e.message || String(e);
    btn.disabled = false; btn.textContent = 'Join';
    return;
  }
  document.body.classList.add('guest');
  ensureStage();
  show('#landing', false); show('#hud', true);
  liveMode = true; wake();
  history.replaceState(null, '', '/');

  let me = { index: 1, count: 2, role: 'full' }, connected = true, underrunsLast = 0, greeted = false, pendingState = null;
  const pill = (txt, cls = '') => { $('#roomPillText').textContent = `${code} · ${txt}`; $('#roomPill .dot').className = `dot ${cls}`; };
  pill('connecting…', 'warn');
  $('#roomPill').onclick = () => drawer.open();

  room.onMessage = (msg) => {
    if (msg.type === 'pong') {
      clock.add(msg.t0, msg.th, performance.now());
      engine.clockOffset = clock.offset;
      if (clock.ready && pendingState) { applyState({ ...pendingState, at: 0 }); greet(pendingState); pendingState = null; }
      return;
    }
    // Shared timestamps are meaningless until the clocks agree, so hold events until then.
    if (!clock.ready) { if (msg.type === 'state') { me = msg; pendingState = msg; } return; }
    if (msg.type === 'state') { me = msg; applyState(msg); greet(msg); return; }
    if (msg.type === 'fader') return applyFader(msg, me.index, me.count);
    if (msg.type === 'clicks') return msg.ats.forEach((at) => engine.click(at));
    if (msg.type === 'trimAdjust') { setTrim(engine.trimMs + msg.ms); toast('Sync fine-tuned'); return; }
    handleCommon(msg);
  };
  function greet(m) {
    if (greeted) return;
    greeted = true;
    const h = $('#hello');
    h.innerHTML = `<b>${ROLE_WORD[m.role]}</b><span>Connected. Put this laptop to the ${m.index === 0 ? 'left' : 'right'} of the host's.</span>`;
    show(h, true);
    setTimeout(() => show(h, false), 5200);
  }
  room.onAudio = (buf) => {
    if (!clock.ready) return;
    const { T, frame, sr, L, R } = decodeAudio(buf);
    engine.pushChunk(frame, T, sr, L, R);
  };
  room.onClose = async () => {
    if (!connected) return;
    connected = false;
    pill('reconnecting…', 'bad');
    engine.resetPlayer();
    while (!connected) {
      await new Promise((r) => setTimeout(r, 2500));
      try { await room.connect(code, name); connected = true; toast('Reconnected'); } catch {}
    }
  };

  let pings = 0;
  const ping = () => { room.send({ type: 'ping', t0: performance.now() }); pings++; setTimeout(ping, pings < 15 ? 80 : 1000); };
  ping();
  onTrimChanged = () => {};
  fillOutputs($('#outSel'), $('#outRow'), false).catch(() => show('#outRow', false));

  setInterval(() => {
    const h = engine.headroomMs(), st = engine.stats;
    const recent = (st.underruns ?? 0) - underrunsLast;
    underrunsLast = st.underruns ?? 0;
    room.send({ type: 'stats', headroom: h, rtt: clock.rtt, err: st.errMs, underrunsRecent: recent, trim: engine.trimMs });
    if (connected && clock.ready) {
      if (h == null) pill('waiting for music', 'warn');
      else if (recent > 0 || h < 10) pill('Wi-Fi struggling', 'bad');
      else pill('in sync');
    }
    $('#syncStats').textContent = [
      `clock offset: ${clock.offset.toFixed(1)} ms (round trip ${clock.rtt?.toFixed(1) ?? '—'} ms)`,
      `buffer ahead: ${h == null ? '—' : `${Math.round(h)} ms`}`,
      `drift: ${st.errMs != null ? st.errMs.toFixed(2) : '—'} ms · dropouts: ${st.underruns ?? 0}`,
    ].join('\n');
  }, 1000);
}

// ---------------- applied on every laptop ----------------
function applyState(m) {
  engine.bufferMs = m.buffer;
  engine.setCrossover(m.crossover);
  if (m.laptopBass != null && m.laptopBass !== engine.laptopBass) engine.setLaptopBass(m.laptopBass);
  engine.setRole(m.role, m.at);
  applyFader({ x: m.faderX, at: m.at, glide: 150 }, m.index, m.count);
  if (vis) {
    vis.setWall(m.index, m.count);
    vis.setFreqDir(m.freqDir);
    if (vis.preset !== m.visual) pickVis(m.visual, true);
  }
  $('#rolePill').textContent = m.count > 1 ? ROLE_WORD[m.role] : '';
}
function applyFader(m, index, count) {
  const g = faderGain(m.x, index, count);
  engine.setFader(g, m.at, m.glide);
  vis?.setGlow(m.x == null ? 1 : g);
}
function handleCommon(msg) {
  if (msg.type === 'kick') vis?.kick(msg.x, msg.s, msg.at);
  else if (msg.type === 'drop') { engine.setDrop(msg.on, msg.at); if (!msg.on) vis?.flash(msg.at); }
  else if (msg.type === 'mute') engine.setMuted(msg.on, msg.at);
}

// ---------------- landing ----------------
const joinCode = normCode(new URLSearchParams(location.search).get('join'));
if (joinCode) { $('#joinCode').value = joinCode; setTimeout(() => $('#joinForm button').focus(), 50); }
$('#joinCode').addEventListener('input', (e) => { e.target.value = normCode(e.target.value); });
$('#hostBtn').onclick = startHost;
$('#joinForm').onsubmit = (e) => {
  e.preventDefault();
  const code = normCode($('#joinCode').value);
  if (code.length !== 4) { $('#landingErr').textContent = 'Room codes are 4 letters.'; return; }
  startGuest(code);
};
