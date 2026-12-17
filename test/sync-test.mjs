// End-to-end sync test: two separate Chrome instances (host + guest) on this machine.
// Host plays a click track; both record their own final output and we compare
// when each click becomes audible (absolute time via performance.timeOrigin).
import puppeteer from 'puppeteer-core';
import path from 'node:path';

const URL = process.env.TW_URL || 'http://localhost:4317';
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const args = ['--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'];
const launch = () => puppeteer.launch({ executablePath: CHROME, headless: 'new', args });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const hostB = await launch(), guestB = await launch();
try {
  const host = await hostB.newPage(), guest = await guestB.newPage();
  for (const [n, p] of [['host', host], ['guest', guest]]) {
    p.on('pageerror', (e) => console.log(`[${n} pageerror]`, e.message));
    p.on('console', (m) => { if (m.type() === 'error') console.log(`[${n} console]`, m.text()); });
  }
  await host.goto(URL);
  await host.click('#hostBtn');
  await host.waitForFunction(() => /^[A-Z0-9]{4}$/.test(document.querySelector('.roomCode').textContent), { timeout: 20000 });
  const code = await host.$eval('.roomCode', (e) => e.textContent);
  console.log('room', code);
  const input = await host.$('#fileIn');
  await input.uploadFile(path.resolve('clicks.wav'));
  await host.waitForFunction(() => !document.querySelector('#hud').classList.contains('hidden'));

  await guest.goto(`${URL}/?join=${code}`);
    await guest.click('#joinForm button');
  await guest.waitForFunction(() => document.querySelector('#roomPillText').textContent.includes('in sync'), { timeout: 20000 });
  console.log('guest:', await guest.$eval('#roomPillText', (e) => e.textContent));
  console.log('host devices:', await host.$eval('#setup .guests', (e) => e.textContent));
  console.log('guest role (split default):', await guest.$eval('#rolePill', (e) => e.textContent), ' host role:', await host.$eval('#rolePill', (e) => e.textContent));

  await host.click('[data-mode="mirror"]');
  await sleep(2500);

  const record = (secs) => async (secs) => {
    const { engine } = window.__tw;
    const ctx = engine.ctx;
    const node = new AudioWorkletNode(ctx, 'tw-capture', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 2, channelCountMode: 'explicit' });
    const onsets = []; let prev = 0, last = -1e9;
    node.port.onmessage = (e) => {
      const { time, sr, L } = e.data;
      for (let i = 0; i < L.length; i++) {
        const d = Math.abs(L[i] - prev); prev = L[i];
        const t = time + i / sr;
        if (d > 0.5 && t - last > 0.2) { last = t; onsets.push(performance.timeOrigin + engine.ctxToPerf(t)); }
      }
    };
    engine.master.connect(node);
    await new Promise((r) => setTimeout(r, secs * 1000));
    engine.master.disconnect(node);
    return { onsets, stats: engine.stats, headroom: engine.headroomMs(), offset: engine.clockOffset };
  };
  const [h, g] = await Promise.all([host.evaluate(record(), 6), guest.evaluate(record(), 6)]);
  console.log(`host clicks ${h.onsets.length}, guest clicks ${g.onsets.length}`);
  const diffs = [];
  for (const t of g.onsets) {
    let best = null;
    for (const u of h.onsets) if (best === null || Math.abs(u - t) < Math.abs(best - t)) best = u;
    if (best !== null && Math.abs(best - t) < 200) diffs.push(t - best);
  }
  diffs.sort((a, b) => a - b);
  const med = diffs[Math.floor(diffs.length / 2)];
  console.log('guest - host (ms): median', med?.toFixed(2), 'min', diffs[0]?.toFixed(2), 'max', diffs.at(-1)?.toFixed(2), 'n', diffs.length);
  console.log('host stats', JSON.stringify(h.stats), 'headroom', h.headroom?.toFixed(1));
  console.log('guest stats', JSON.stringify(g.stats), 'headroom', g.headroom?.toFixed(1), 'offset', g.offset.toFixed(1));

  // exercise the rest of the controls for errors
  await host.click('[data-mode="split"]');
  await host.click('[data-fader="beat"]'); await sleep(1500);
  await host.click('[data-fader="sweep"]'); await sleep(1500);
  await host.evaluate(() => document.querySelector('[data-vis="synthwave"]').click()); await sleep(500);
  console.log('guest vis preset:', await guest.evaluate(() => document.querySelector('#visChips .on')?.dataset.vis));
  console.log('guest role after split:', await guest.$eval('#rolePill', (e) => e.textContent));
  await host.screenshot({ path: 'host.png' });
  await guest.screenshot({ path: 'guest.png' });
} finally {
  await hostB.close(); await guestB.close();
}
