import puppeteer from 'puppeteer-core';
import path from 'node:path';
const URL = process.env.TW_URL || 'http://localhost:4317';
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const args = ['--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--use-angle=metal', '--enable-gpu'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const vp = { width: 1280, height: 800 };
const preset = process.argv[2] || 'mesh';
const hb = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args, defaultViewport: vp });
const gb = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args, defaultViewport: vp });
try {
  const host = await hb.newPage(), guest = await gb.newPage();
  for (const [n, p] of [['host', host], ['guest', guest]]) p.on('pageerror', (e) => console.log(`[${n}]`, e.message));
  await host.goto(URL); await host.click('#hostBtn');
  await host.waitForFunction(() => /^[A-Z0-9]{4}$/.test(document.querySelector('.roomCode').textContent));
  const code = await host.$eval('.roomCode', (e) => e.textContent);
  await (await host.$('#fileIn')).uploadFile(path.resolve('track.wav'));
  await guest.goto(`${URL}/?join=${code}`); await guest.click('#joinForm button');
  await guest.waitForFunction(() => document.querySelector('#roomPillText').textContent.includes('in sync'), { timeout: 20000 });
  await host.evaluate((k) => document.querySelector(`[data-vis="${k}"]`).click(), preset);
  await sleep(4500); // HUD auto-hides when idle
  for (let i = 0; i < 3; i++) {
    await sleep(1300 + i * 370);
    await Promise.all([host.screenshot({ path: `look-h${i}.png` }), guest.screenshot({ path: `look-g${i}.png` })]);
  }
  console.log(await host.$eval('#syncStats', (e) => e.textContent));
} finally { await hb.close(); await gb.close(); }
