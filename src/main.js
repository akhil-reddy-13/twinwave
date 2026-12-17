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
let toastTimer;
function toast(msg, ms = 3200) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

const MODE_ROLES = {
  mirror: ['full', 'full'],
  split: ['bass', 'treble'],
  wide: ['left', 'right'],
  vocals: ['vocals', 'beat'],
};
function roleFor(mode, index, count, swapped) {
  if (count < 2 || mode === 'mirror') return 'full';
  const pair = MODE_ROLES[mode] || MODE_ROLES.mirror;
  return pair[(index + (swapped ? 1 : 0)) % 2];
}
// Equal-power crossfade across devices spread evenly from 0..1.
function faderGain(x, index, count) {
  if (x == null || count < 2) return 1;
  const p = index / (count - 1);
  const d = Math.min(1, Math.abs(x - p) * (count - 1));
  return Math.cos((d * Math.PI) / 2);
}
const wallX = (x, count) => (count < 2 ? 0.5 : (x * (count - 1) + 0.5) / count);

// ---------- shared UI ----------
function startStage() {
  if (!vis) {
    vis = new Visualizer($('#stage'));
    vis.analyser = engine.preAnalyser;
    vis.clock = () => performance.now() + engine.clockOffset + engine.trimMs;
  }
  $('#landing').classList.add('hidden');
  $('#live').classList.remove('hidden');
  buildVisChips();
  wireDeviceControls();
  keepAwake();
}

function buildVisChips() {
  const box = $('#visChips');
  box.innerHTML = '';
  for (const [k, p] of Object.entries(PRESETS)) {
    const b = document.createElement('button');
    b.dataset.vis = k;
    b.innerHTML = `<i style="background:linear-gradient(135deg,${p.a},${p.b})"></i>${p.label}`;
    b.onclick = () => { vis.setPreset(k); markVis(k); visPicked?.(k); };
    box.appendChild(b);
  }
  markVis(vis.preset);
}
let visPicked = null;
function markVis(k) { $$('#visChips button').forEach((b) => b.classList.toggle('on', b.dataset.vis === k)); }

function wireDeviceControls() {
  const vol = $('#vol'), trim = $('#trim');
  const savedTrim = Number(localStorageGet('tw-trim') || 0);
  trim.value = savedTrim; engine.trimMs = savedTrim;
  const show = () => {
    $('#volOut').textContent = `${Math.round(vol.value * 100)}%`;
    $('#trimOut').textContent = `${trim.value > 0 ? '+' : ''}${trim.value} ms`;
  };
  vol.oninput = () => { engine.setVolume(Number(vol.value)); show(); };
  trim.oninput = () => { engine.trimMs = Number(trim.value); localStorageSet('tw-trim', trim.value); show(); onTrimChanged?.(); };
  show();

  const panel = $('#panel');
  const setHidden = (h) => {
    panel.classList.toggle('collapsed', h);
    $('#showBtn').classList.toggle('hidden', !h);
    document.body.classList.toggle('ui-hidden', h);
  };
  $('#hideBtn').onclick = () => setHidden(true);
  $('#showBtn').onclick = () => setHidden(false);
  $('#fsBtn').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen().catch(() => {}));
  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' && e.target.type !== 'range') return;
    if (e.key === 'h' || e.key === 'H') setHidden(!panel.classList.contains('collapsed'));
    if (e.key === 'f' || e.key === 'F') $('#fsBtn').click();
  });
}
let onTrimChanged = null;
function setTrimUI(ms) {
  ms = Math.max(-250, Math.min(250, Math.round(ms)));
  $('#trim').value = ms; engine.trimMs = ms; localStorageSet('tw-trim', ms);
  $('#trimOut').textContent = `${ms > 0 ? '+' : ''}${ms} ms`;
  onTrimChanged?.();
}

async function keepAwake() {
  try {
    let lock = await navigator.wakeLock?.request('screen');
    document.addEventListener('visibilitychange', async () => {
      if (document.visibilityState === 'visible' && (!lock || lock.released)) lock = await navigator.wakeLock?.request('screen').catch(() => null);
    });
  } catch {}
}
function localStorageGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function localStorageSet(k, v) { try { localStorage.setItem(k, v); } catch {} }

async function fillOutputs(sel, preferBuiltIn) {
  if (!engine.ctx?.setSinkId) { sel.closest('label').classList.add('hidden'); return; }
  const { outputs } = await listDevices();
  if (!outputs.some((d) => d.label)) { sel.closest('label').classList.add('hidden'); return; }
  sel.closest('label').classList.remove('hidden');
  sel.innerHTML = '';
  for (const d of outputs) {
    const o = document.createElement('option');
    o.value = d.deviceId; o.textContent = d.label || 'Output';
    sel.appendChild(o);
  }
  if (preferBuiltIn) {
    const pick = outputs.find((d) => !/blackhole|aggregate|multi-output/i.test(d.label) && /speaker|macbook|built-in|headphone|airpods/i.test(d.label))
      || outputs.find((d) => !/blackhole/i.test(d.label) && d.deviceId !== 'default');
    if (pick) { sel.value = pick.deviceId; await engine.setSink(pick.deviceId).catch(() => {}); }
  }
  sel.onchange = () => engine.setSink(sel.value).catch((e) => toast(`Could not switch output: ${e.message}`));
}

// ======================================================================
// HOST
// ======================================================================
async function startHost() {
  const err = $('#landingErr');
  err.textContent = '';
  $('#hostBtn').disabled = true; $('#hostBtn').textContent = 'Opening room…';
  const room = new HostRoom();
  try {
    await engine.init();
    await room.open();
  } catch (e) {
    err.textContent = `Could not open a room: ${e.message || e.type || e}`;
    $('#hostBtn').disabled = false; $('#hostBtn').textContent = 'Host a room';
    return;
  }
  document.body.classList.remove('guest');
  startStage();

  const S = {
    mode: 'split', swapped: false, crossover: 250, buffer: 300, visual: 'mesh',
    fader: 'off', faderX: 0.5, beatEvery: 2, sweepSec: 4,
  };
  const HOST = 'host';
  const devices = new Map([[HOST, { id: HOST, name: 'You (host)', trim: engine.trimMs, stats: {}, lastSeen: Infinity }]]);
  const order = [HOST];
  const capture = new Capture(engine, onChunk);
  const kicks = new KickDetector();
  let kickCount = 0;
  let dropOn = false;
  let calibrating = false;

  $('#roomCode').textContent = room.code;
  $('#roomChip').textContent = `ROOM ${room.code}`;
  history.replaceState(null, '', `?host=${room.code}`);
  const joinLink = `${location.origin}/?join=${room.code}`;
  $('#copyLink').onclick = async () => {
    try { await navigator.clipboard.writeText(joinLink); toast('Link copied. Send it to the other laptop.'); }
    catch { toast(joinLink, 8000); }
  };

  // ---- state fan-out ----
  const indexOf = (id) => order.indexOf(id);
  const freqDirFor = (count) => {
    if (S.mode !== 'split' || count < 2) return 0;
    return roleFor('split', 0, count, S.swapped) === 'bass' ? 1 : -1;
  };
  function pushState(soon = 80) {
    const count = order.length;
    const at = engine.hostNow() + soon;
    const fx = S.fader === 'off' ? null : S.faderX;
    for (const id of order) {
      const index = indexOf(id);
      const msg = {
        type: 'state', at, index, count, role: roleFor(S.mode, index, count, S.swapped),
        crossover: S.crossover, buffer: S.buffer, visual: S.visual, freqDir: freqDirFor(count), faderX: fx,
      };
      if (id === HOST) applyState(msg);
      else room.send(id, msg);
    }
    renderHostUI();
  }
  function sendFader(x, glide, soon = 60) {
    const at = engine.hostNow() + soon;
    S.faderX = x ?? S.faderX;
    const msg = { type: 'fader', at, x, glide };
    room.broadcast(msg);
    applyFader(msg, indexOf(HOST), order.length);
    if (x != null) $('#fader').value = x;
  }
  function broadcast(msg) { room.broadcast(msg); handleCommon(msg, indexOf(HOST), order.length); }

  // ---- peers ----
  room.onJoin = (id, meta) => {
    const n = order.length + 1;
    devices.set(id, { id, name: (meta.name || '').trim() || `Laptop ${n}`, trim: 0, stats: {}, lastSeen: performance.now() });
    order.push(id);
    toast(`${devices.get(id).name} joined`);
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
    renderDevices();
  }, 1000);

  // ---- audio in ----
  function onChunk(frame, T, sr, L, R) {
    const s = kicks.process(L, R, sr, T);
    if (s > 0) {
      kickCount++;
      const count = order.length;
      let x01;
      if (S.fader !== 'off') x01 = wallX(S.faderX, count);
      else x01 = (kickCount % count + 0.5) / count;
      broadcast({ type: 'kick', at: T + S.buffer, x: x01, s });
      if (S.fader === 'beat' && count > 1 && kickCount % S.beatEvery === 0) {
        // hop to the next laptop, landing exactly on the kick as everyone hears it
        const cur = Math.round(S.faderX * (count - 1));
        const next = (cur + 1) % count;
        S.faderX = next / (count - 1);
        const at = T + S.buffer - 15;
        const msg = { type: 'fader', at, x: S.faderX, glide: 40 };
        room.broadcast(msg); applyFader(msg, indexOf(HOST), count);
        $('#fader').value = S.faderX;
      }
    }
    if (room.conns.size) room.sendAudio(encodeAudio(T, frame, sr, L, R));
    engine.pushChunk(frame, T, sr, L, R);
  }

  // sweep: host streams the fader position slightly ahead of time
  setInterval(() => {
    if (S.fader !== 'sweep' || order.length < 2) return;
    const t = engine.hostNow() + 120;
    const ph = (t / 1000 / S.sweepSec) % 1;
    const tri = ph < 0.5 ? ph * 2 : 2 - ph * 2;
    const x = 0.5 - 0.5 * Math.cos(Math.PI * tri);
    S.faderX = x;
    const msg = { type: 'fader', at: t, x, glide: 60 };
    room.broadcast(msg); applyFader(msg, indexOf(HOST), order.length);
    $('#fader').value = x;
  }, 50);

  capture.onEnded = () => setSource(null, 'Audio source stopped');
  function setSource(kind, label) {
    $$('#srcSeg button').forEach((b) => b.classList.toggle('on', b.dataset.src === kind));
    const st = $('#srcStatus');
    st.className = `status${kind ? '' : ' off'}`;
    st.textContent = kind ? `Live: ${label}` : label || 'No audio connected';
    $('#tabHint').classList.toggle('hidden', kind !== 'tab');
    if (kind !== 'input') $('#inputOpts').classList.add('hidden');
  }

  $$('#srcSeg button').forEach((b) => (b.onclick = async () => {
    const kind = b.dataset.src;
    try {
      if (kind === 'tab') {
        if (!navigator.mediaDevices.getDisplayMedia) throw new Error('Tab audio capture needs desktop Chrome or Edge.');
        await engine.setSink('').catch(() => {});
        const label = await capture.fromTab();
        setSource('tab', label.replace(/^web-contents-media-stream:\/\//, '') || 'Shared tab');
      } else if (kind === 'input') {
        await ensureMicPermission();
        const { inputs } = await listDevices();
        const sel = $('#inputSel');
        sel.innerHTML = '';
        for (const d of inputs) { const o = document.createElement('option'); o.value = d.deviceId; o.textContent = d.label || 'Input'; sel.appendChild(o); }
        const bh = inputs.find((d) => /blackhole/i.test(d.label));
        if (bh) sel.value = bh.deviceId;
        $('#inputOpts').classList.remove('hidden');
        $('#bhHint').innerHTML = bh
          ? 'In macOS Sound settings, set Output to <b>BlackHole 2ch</b>, then press play in Spotify. Below, choose your real speakers so this page doesn\'t record itself.'
          : 'BlackHole isn\'t installed. Run <code>brew install blackhole-2ch</code>, restart your browser, and set macOS sound output to BlackHole 2ch.';
        await fillOutputs($('#outputSel'), true);
        const go = async () => {
          if (/blackhole/i.test(sel.selectedOptions[0]?.textContent || '') && !engine.ctx.setSinkId)
            toast('This browser can\'t pick an output device, so it may echo. Use Chrome.', 6000);
          const label = await capture.fromInput(sel.value);
          setSource('input', label);
          $('#inputOpts').classList.remove('hidden');
        };
        sel.onchange = () => go().catch((e) => toast(e.message));
        await go();
      } else if (kind === 'file') {
        $('#fileIn').click();
      }
    } catch (e) {
      if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') toast(e.message || String(e), 6000);
    }
  }));
  $('#fileIn').onchange = async () => {
    const f = $('#fileIn').files[0];
    if (!f) return;
    try { await engine.setSink('').catch(() => {}); setSource('file', await capture.fromFile(f)); }
    catch (e) { toast(e.message); }
    $('#fileIn').value = '';
  };

  // ---- mode / crossover ----
  $$('#modes button').forEach((b) => (b.onclick = () => { S.mode = b.dataset.mode; pushState(); }));
  $('#swapBtn').onclick = () => { S.swapped = !S.swapped; pushState(); };
  const xover = $('#xover');
  xover.value = S.crossover;
  xover.oninput = () => { S.crossover = Number(xover.value); pushState(30); };

  // ---- fader ----
  $$('#faderSeg button').forEach((b) => (b.onclick = () => {
    S.fader = b.dataset.fader;
    if (S.fader === 'off') sendFader(null, 200);
    else if (S.fader === 'manual') sendFader(Number($('#fader').value), 120);
    else if (S.fader === 'beat') sendFader(0, 120);
    renderHostUI();
  }));
  $('#fader').oninput = (e) => {
    if (S.fader !== 'manual') { S.fader = 'manual'; renderHostUI(); }
    sendFader(Number(e.target.value), 40, 40);
  };
  const beatEvery = $('#beatEvery'), sweepSec = $('#sweepSec');
  beatEvery.oninput = () => { S.beatEvery = Number(beatEvery.value); renderHostUI(); };
  sweepSec.oninput = () => { S.sweepSec = Number(sweepSec.value); renderHostUI(); };

  // ---- drop ----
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
  window.addEventListener('keydown', (e) => { if (e.code === 'Space' && !e.repeat && e.target.tagName !== 'INPUT') { e.preventDefault(); setDrop(true); } });
  window.addEventListener('keyup', (e) => { if (e.code === 'Space') setDrop(false); });

  // ---- buffer / visuals / trim ----
  const buf = $('#buffer');
  buf.value = S.buffer;
  const showBuf = () => ($('#bufferOut').textContent = `${S.buffer} ms`);
  buf.oninput = () => { S.buffer = Number(buf.value); showBuf(); };
  buf.onchange = () => pushState();
  showBuf();
  visPicked = (k) => { S.visual = k; pushState(); };
  onTrimChanged = () => { devices.get(HOST).trim = engine.trimMs; };

  // ---- calibration ----
  $('#calBtn').onclick = async () => {
    if (calibrating) return;
    if (order.length < 2) { $('#calMsg').textContent = 'Calibration needs at least one other laptop in the room.'; return; }
    calibrating = true;
    const msgEl = $('#calMsg');
    msgEl.textContent = 'Listening… keep the room quiet for a few seconds.';
    try {
      const ids = [...order];
      const N = ids.length, ROUNDS = 3, GAP = 450;
      broadcast({ type: 'mute', on: true, at: engine.hostNow() + 30 });
      const total = 0.6 + (ROUNDS * N * GAP) / 1000 + 0.8;
      const rec = recordMic(engine.ctx, total);
      await new Promise((r) => setTimeout(r, 250));
      const base = engine.hostNow() + 450;
      const sched = []; // {id, at}
      for (let r = 0; r < ROUNDS; r++) for (let i = 0; i < N; i++) sched.push({ id: ids[i], at: base + (r * N + i) * GAP });
      for (const id of ids) {
        const ats = sched.filter((s) => s.id === id).map((s) => s.at);
        if (id === HOST) ats.forEach((at) => engine.click(at));
        else room.send(id, { type: 'clicks', ats });
      }
      const { samples, sr, t0 } = await rec;
      broadcast({ type: 'mute', on: false, at: engine.hostNow() + 30 });
      const onsets = findOnsets(samples, sr);
      // Clicks are expected at fixed intervals. Find the latency that best explains the onsets, then the per-device residuals.
      const rel = sched.map((s) => (s.at - sched[0].at) / 1000);
      const recStartShared = engine.ctxToPerf(t0); // approx, only used to bound the search
      const firstExpected = (sched[0].at - recStartShared) / 1000;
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
      const ref = resid.get(HOST);
      if (!ref.length) throw new Error('Could not hear this laptop\'s own click. Turn the volume up and try again.');
      const refMed = med(ref);
      const out = [];
      for (const id of ids) {
        if (id === HOST) continue;
        const r = resid.get(id);
        const d = devices.get(id);
        if (!r.length) { out.push(`${d.name}: didn't hear it (too quiet?)`); continue; }
        const lateMs = (med(r) - refMed) * 1000;
        room.send(id, { type: 'trimAdjust', ms: lateMs });
        out.push(`${d.name}: ${lateMs >= 0 ? 'was late' : 'was early'} by ${Math.abs(lateMs).toFixed(1)} ms, fixed`);
      }
      msgEl.textContent = out.join(' · ') || 'Done.';
    } catch (e) {
      broadcast({ type: 'mute', on: false, at: engine.hostNow() + 30 });
      msgEl.textContent = e.name === 'NotAllowedError' ? 'Calibration needs mic access.' : e.message;
    }
    calibrating = false;
  };

  // ---- render ----
  function renderDevices() {
    const box = $('#devices');
    const count = order.length;
    const rows = order.map((id, i) => {
      const d = devices.get(id);
      const role = roleFor(S.mode, i, count, S.swapped);
      let cls = '', meta = 'local';
      if (id !== HOST) {
        const st = d.stats;
        const h = st.headroom;
        cls = h == null ? 'warn' : h < 15 || (st.underrunsRecent ?? 0) > 0 ? 'bad' : h < 50 ? 'warn' : '';
        meta = h == null ? 'syncing…' : `${Math.round(st.rtt ?? 0)}ms rtt · ${Math.round(h)}ms spare`;
      }
      return `<div class="dev"><span class="dot ${cls}"></span><span>${escapeHtml(d.name)}<br><span class="meta">${meta}</span></span><span class="meta">${d.trim ? `${d.trim > 0 ? '+' : ''}${Math.round(d.trim)}ms` : ''}</span><span class="badge">${ROLES[role].short}</span></div>`;
    });
    if (count < 2) rows.push(`<div class="dev empty">Waiting for another laptop… open ${location.host}/?join=${room.code} on it.</div>`);
    box.innerHTML = rows.join('');
  }
  function renderHostUI() {
    $$('#modes button').forEach((b) => b.classList.toggle('on', b.dataset.mode === S.mode));
    $$('#faderSeg button').forEach((b) => b.classList.toggle('on', b.dataset.fader === S.fader));
    $('#xoverRow').classList.toggle('hidden', S.mode !== 'split');
    $('#xoverOut').textContent = `${S.crossover} Hz`;
    $('#faderWrap').classList.toggle('disabled', S.fader === 'off');
    $('#beatRow').classList.toggle('hidden', S.fader !== 'beat');
    $('#sweepRow').classList.toggle('hidden', S.fader !== 'sweep');
    $('#beatOut').textContent = `${S.beatEvery} kick${S.beatEvery > 1 ? 's' : ''}`;
    $('#sweepOut').textContent = `${S.sweepSec}s`;
    const names = order.map((id) => devices.get(id)?.name.replace(' (host)', '') || '?');
    $('#faderL').textContent = names[0] || 'YOU';
    $('#faderR').textContent = names.length > 1 ? names[names.length - 1] : '—';
    markVis(S.visual);
    renderDevices();
  }

  setInterval(() => {
    const h = engine.headroomMs();
    const st = engine.stats;
    const kb = kicks.bpm();
    $('#syncStats').textContent = [
      `audio buffer ${h == null ? '—' : `${Math.round(h)} ms ahead`}`,
      `drift ${st.errMs != null ? st.errMs.toFixed(2) : '—'} ms · dropouts ${st.underruns ?? 0}`,
      kb ? `tempo ≈ ${kb} bpm` : '',
    ].filter(Boolean).join('\n');
  }, 500);

  setSource(null);
  pushState(0);
}

// ======================================================================
// GUEST
// ======================================================================
async function startGuest(code, name) {
  const err = $('#landingErr');
  err.textContent = '';
  const btn = $('#joinForm button');
  btn.disabled = true; btn.textContent = '…';
  const room = new JoinRoom();
  const clock = new ClockSync();
  try {
    await engine.init();
    await room.connect(code, name);
  } catch (e) {
    err.textContent = e.message || String(e);
    btn.disabled = false; btn.textContent = 'Join';
    return;
  }
  document.body.classList.add('guest');
  startStage();
  history.replaceState(null, '', `?join=${code}`);
  $('#roomChip').textContent = `ROOM ${code}`;
  localStorageSet('tw-name', name);

  let me = { index: 1, count: 2, role: 'full' };
  let connected = true;
  let underrunsLast = 0;

  const status = (txt, cls = '') => { const s = $('#guestStatus'); s.textContent = txt; s.className = `status ${cls}`; };
  status('Syncing clocks…', 'wait');

  let pendingState = null;
  room.onMessage = (msg) => {
    if (msg.type === 'pong') {
      clock.add(msg.t0, msg.th, performance.now());
      engine.clockOffset = clock.offset;
      if (clock.ready && pendingState) { applyState({ ...pendingState, at: 0 }); pendingState = null; }
      return;
    }
    // Until clocks agree, shared timestamps mean nothing here, so hold scheduled events.
    if (!clock.ready) { if (msg.type === 'state') { me = msg; pendingState = msg; } return; }
    if (msg.type === 'state') { me = msg; applyState(msg); return; }
    if (msg.type === 'fader') { applyFader(msg, me.index, me.count); return; }
    if (msg.type === 'clicks') { msg.ats.forEach((at) => engine.click(at)); return; }
    if (msg.type === 'trimAdjust') { setTrimUI(engine.trimMs + msg.ms); toast(`Calibrated: trim now ${Math.round(engine.trimMs)} ms`); return; }
    handleCommon(msg, me.index, me.count);
  };
  room.onAudio = (buf) => {
    if (!clock.ready) return;
    const { T, frame, sr, L, R } = decodeAudio(buf);
    engine.pushChunk(frame, T, sr, L, R);
  };
  const reconnect = async () => {
    connected = false;
    status('Lost the host. Reconnecting…', 'off');
    engine.resetPlayer();
    while (!connected) {
      await new Promise((r) => setTimeout(r, 2500));
      try { await room.connect(code, name); connected = true; status('Reconnected', ''); } catch {}
    }
  };
  room.onClose = () => { if (connected) reconnect(); };

  // clock sync: fast burst, then steady
  let pings = 0;
  const ping = () => { room.send({ type: 'ping', t0: performance.now() }); pings++; setTimeout(ping, pings < 15 ? 80 : 1000); };
  ping();

  onTrimChanged = () => {};
  fillOutputs($('#guestOutSel'), false).catch(() => $('#guestOutRow').classList.add('hidden'));

  setInterval(() => {
    const h = engine.headroomMs();
    const st = engine.stats;
    const recent = (st.underruns ?? 0) - underrunsLast;
    underrunsLast = st.underruns ?? 0;
    room.send({ type: 'stats', headroom: h, rtt: clock.rtt, err: st.errMs, underrunsRecent: recent, trim: engine.trimMs });
    if (connected && clock.ready) {
      if (h == null) status('Connected. Waiting for the host to start the music.', 'wait');
      else if (h < 10) status('Wi-Fi is struggling. Ask the host to raise the buffer.', 'off');
      else status(`Locked in sync (±${(clock.rtt / 2).toFixed(1)} ms)`);
    }
    $('#syncStats').textContent = [
      `clock offset ${clock.offset.toFixed(1)} ms (rtt ${clock.rtt?.toFixed(1) ?? '—'} ms)`,
      `audio buffer ${h == null ? '—' : `${Math.round(h)} ms ahead`}`,
      `drift ${st.errMs != null ? st.errMs.toFixed(2) : '—'} ms · dropouts ${st.underruns ?? 0}`,
    ].join('\n');
  }, 1000);
}

// ---------- applied on every device ----------
function applyState(m) {
  engine.bufferMs = m.buffer;
  engine.setCrossover(m.crossover);
  engine.setRole(m.role, m.at);
  applyFader({ x: m.faderX, at: m.at, glide: 150 }, m.index, m.count);
  if (vis) {
    vis.setWall(m.index, m.count);
    vis.setFreqDir(m.freqDir);
    if (vis.preset !== m.visual) vis.setPreset(m.visual);
    markVis(m.visual);
  }
  $('#roleBig').textContent = m.count > 1 ? `${ROLES[m.role].short} · SCREEN ${m.index + 1}/${m.count}` : 'WAITING FOR A 2ND LAPTOP';
  $('#guestRole').textContent = ROLES[m.role].short;
}
function applyFader(m, index, count) {
  const g = faderGain(m.x, index, count);
  engine.setFader(g, m.at, m.glide);
  vis?.setGlow(m.x == null ? 1 : g);
}
function handleCommon(msg, index, count) {
  if (msg.type === 'kick') vis?.kick(msg.x, msg.s, msg.at);
  else if (msg.type === 'drop') { engine.setDrop(msg.on, msg.at); if (!msg.on) vis?.flash(msg.at); }
  else if (msg.type === 'mute') engine.setMuted(msg.on, msg.at);
}

function escapeHtml(s) { return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]); }

// ---------- landing ----------
const params = new URLSearchParams(location.search);
const joinCode = normCode(params.get('join'));
$('#joinName').value = localStorageGet('tw-name') || '';
if (joinCode) { $('#joinCode').value = joinCode; setTimeout(() => ($('#joinName').value ? $('#joinForm button') : $('#joinName')).focus(), 50); }
$('#joinCode').addEventListener('input', (e) => { e.target.value = normCode(e.target.value); });
$('#hostBtn').onclick = startHost;
$('#joinForm').onsubmit = (e) => {
  e.preventDefault();
  const code = normCode($('#joinCode').value);
  if (code.length !== 4) { $('#landingErr').textContent = 'Room codes are 4 characters.'; return; }
  startGuest(code, $('#joinName').value.trim() || 'Guest');
};
