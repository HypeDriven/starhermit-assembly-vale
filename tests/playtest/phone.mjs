// The packaged game in headless Chrome (playwright-core) at a desktop and a
// phone viewport: the loader starts the pinned engine and the player opens
// First Ford and advances a tick through the visible controls. Run after
// `npm run package` (the web runtime refuses files the index does not list).
//   node tests/browser.mjs [--shots DIR]
// The same server and environment filter as ~/games/tools/engine-web-smoke.mjs.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const shots = resolve(dir, 'out/playtest/phone');

function findPlaywright() {
  for (const r of [dir, '/', resolve(dir, '..'), ...readdirSync(resolve(dir, '..')).map((d) => resolve(dir, '..', d))]) {
    const p = join(r, 'node_modules', 'playwright-core');
    if (existsSync(p)) return createRequire(join(r, 'package.json'))('playwright-core');
  }
  throw new Error('playwright-core not found');
}
const { chromium } = findPlaywright();
const types = { '.html': 'text/html', '.js': 'text/javascript', '.ts': 'text/plain', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.opus': 'audio/ogg' };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^\/+/, '') || 'index.html';
  const parts = path.split('/');
  if (parts.some((p) => p.startsWith('.') || p === '..') || ['tests', 'tools', 'node_modules'].includes(parts[0])) { res.writeHead(404).end(); return; }
  const file = join(dir, path);
  if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;


const { launchChrome } = await import(new URL('../../../tools/gpu-chrome.mjs', import.meta.url));
const { browser, close } = await launchChrome(chromium);
mkdirSync(shots, { recursive: true });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE', m.text().slice(0, 200)); });
let n = 0;
const cdp = await ctx.newCDPSession(page);
const shot = async (note) => { n++; const f = join(shots, String(n).padStart(2, '0') + '.png');
  const png = await page.screenshot({ timeout: 120000, scale: 'css' });
  if (png.length < 20000) { const r = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }); writeFileSync(f, Buffer.from(r.data, 'base64')); console.log('cdp shot', n, note ?? ''); }
  else { writeFileSync(f, png); console.log('shot', n, note ?? ''); } };
const tap = async (x, y) => { await page.touchscreen.tap(x, y); await page.waitForTimeout(350); };
const nodes = async () => page.evaluate(() => [...document.querySelectorAll('#starhermit-access [aria-label], #starhermit-access [role], #starhermit-access *')].map((e) => {
  const r = e.getBoundingClientRect(); return { l: e.getAttribute('aria-label') || e.textContent.trim().slice(0, 50), role: e.getAttribute('role'), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
}).filter((o) => o.w > 0 && o.h > 0));
const dump = async (t) => { console.log('--- nodes', t); for (const o of await nodes()) console.log(JSON.stringify(o)); };
const tapLabel = async (label) => {
  const o = (await nodes()).find((q) => q.l === label || (q.l && q.l.startsWith(label)));
  if (!o) { console.log('NO NODE', label); return false; }
  await tap(o.x + o.w / 2, o.y + o.h / 2); return true;
};
try {
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => document.getElementById('starhermit-status')?.hidden && document.querySelector('#starhermit-access [aria-label="Journey"]'), null, { timeout: 90000 });
  await page.waitForFunction(() => ['running', 'error'].includes(document.documentElement.dataset.starhermit), null, { timeout: 180000 }).catch(() => {});
  await page.waitForTimeout(3000);
  await page.waitForTimeout(1500);
  await shot('title'); await dump('title');
  await tapLabel('Journey'); await page.waitForTimeout(800);
  await shot('journey'); await dump('journey');
  await tapLabel('First Ford'); await page.waitForTimeout(1000);
  await shot('stage'); await dump('stage');

  const texts = async () => (await nodes()).filter((o) => !o.role && o.l).map((o) => o.l);
  const sel = async () => ((await texts()).find((t) => t.startsWith('Selected:')) ?? '');
  const status = async () => (await texts()).filter((t) => /^(Tick|Gold|Contract|Score)/.test(t)).join(' | ');
  const board = (await nodes()).find((o) => o.role === 'application');
  console.log('board', JSON.stringify(board));
  const cell = async (c, r) => { await tap(board.x + (c - 0.5) * 55, board.y + (r - 0.5) * 61); };
  const gold = async () => console.log(await status(), '|', await sel());
  await shot('fresh board');
  // first-timer: tap the (default) tool on the cells right of the source
  for (let c = 2; c <= 6; c++) { await cell(c, 1); await gold(); if (c % 2 === 1) await shot('belt ' + c); }
  await tapLabel('Run one tick'); await gold();
  for (let i = 0; i < 12; i++) { await tapLabel('Run one tick'); }
  await gold(); await shot('after 13 ticks');
  // try rotating and removing a cell as a curious newcomer
  await tapLabel('Rotate'); await cell(3, 1); await gold(); await tapLabel('Belt'); await shot('rotate try');
  await tapLabel('Remove'); await cell(3, 1); await gold(); await shot('remove try');
  await tapLabel('Belt'); await cell(3, 1); await gold();
  await tapLabel('Help'); await page.waitForTimeout(500); await shot('help'); console.log(JSON.stringify((await texts()).slice(0, 25)));
  await tapLabel('Pause'); await page.waitForTimeout(500); await shot('pause'); console.log(JSON.stringify((await nodes()).filter((o) => o.role === 'button').map((o) => o.l)));
  await tapLabel('Resume'); await tapLabel('Close');
  await tapLabel('Auto-run'); 
  for (let i = 0; i < 8; i++) { await page.waitForTimeout(4000); await gold(); await shot('auto ' + i); }
  console.log(JSON.stringify((await nodes()).filter((o) => o.role === 'button').map((o) => o.l)));
  console.log(JSON.stringify((await texts()).slice(0, 30)));
} catch (e) { console.log('ERR', e.message); await shot('err').catch(() => {}); }
await close(); server.close();
