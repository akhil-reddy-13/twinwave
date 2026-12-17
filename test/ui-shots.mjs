import puppeteer from 'puppeteer-core';
import path from 'node:path';
const URL = process.env.TW_URL || 'http://localhost:4317';
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const args = ['--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const vp = { width: 1280, height: 800 };
const hb = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args, defaultViewport: vp });
const gb = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args, defaultViewport: vp });
try {
  const host = await hb.newPage(), guest = await gb.newPage();
  for (const [n, p] of [['host', host], ['guest', guest]]) p.on('pageerror', (e) => console.log(`[${n}]`, e.message));
  await host.goto(URL); await sleep(400); await host.screenshot({ path: 'ui-1-landing.png' });
  await host.click('#hostBtn');
  await host.waitForFunction(() => /^[A-Z0-9]{4}$/.test(document.querySelector('.roomCode').textContent));
  await sleep(600); await host.screenshot({ path: 'ui-2-setup.png' });
  const code = await host.$eval('.roomCode', (e) => e.textContent);
  await (await host.$('#fileIn')).uploadFile(path.resolve('track.wav'));
  await guest.goto(`${URL}/?join=${code}`); await sleep(300); await guest.screenshot({ path: 'ui-3-join.png' });
  await guest.click('#joinForm button');
  await sleep(1500); await guest.screenshot({ path: 'ui-4-guest-hello.png' });
  await host.mouse.move(600, 400); await sleep(500); await host.screenshot({ path: 'ui-5-host-live.png' });
  await host.click('#gearBtn'); await sleep(500); await host.screenshot({ path: 'ui-6-drawer.png' });
} finally { await hb.close(); await gb.close(); }
