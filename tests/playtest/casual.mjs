// The packaged game in headless Chrome (playwright-core) at a desktop and a
// phone viewport: the loader starts the pinned engine and the player opens
// First Ford and advances a tick through the visible controls. Run after
// `npm run package` (the web runtime refuses files the index does not list).
//   node tests/browser.mjs [--shots DIR]
// The same server and environment filter as ~/games/tools/engine-web-smoke.mjs.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { writeFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);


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
const out = resolve(dir, 'out/playtest/casual'); mkdirSync(out, { recursive: true });
const { browser, close } = await launchChrome(chromium);
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const logs = []; page.on('console', (m) => { if (m.type() === 'error') logs.push(m.text()); });
page.on('pageerror', (e) => logs.push('pageerror ' + e.message));
let n = 0;
const shot = async (note = '') => { n++; const png = await page.screenshot({ timeout: 120000 }); writeFileSync(join(out, String(n).padStart(2, '0') + '.png'), png);
  if (n < 3 || n % 5 == 0) { try { const c = await ctx.newCDPSession(page); const r = await c.send('Page.captureScreenshot', { format: 'png', fromSurface: false }); writeFileSync(join(out, String(n).padStart(2, '0') + 'b.png'), Buffer.from(r.data, 'base64')); await c.detach(); } catch (e) { console.log('cdp', e.message); } }
  console.log('state', await page.evaluate(() => document.documentElement.dataset.starhermit), 'bytes', png.length, 'text', JSON.stringify(await page.evaluate(() => document.getElementById('starhermit-access')?.innerText.replace(/\s+/g, ' ').slice(0, 300)))); console.log('shot', n, note); };
const A = '#starhermit-access ';
async function click(label, exact = true) {
  const b = page.locator(A + '[role="button"]').filter({ visible: true }).and(page.locator(`[aria-label*=${JSON.stringify(label)}]`)).first();
  await b.waitFor({ timeout: 8000 });
  const box = await b.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(350);
}
const tryClick = async (l) => { try { await click(l); return true; } catch { console.log('missing', l); return false; } };
try {
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => document.getElementById('starhermit-status')?.hidden && document.querySelector('#starhermit-access [aria-label="Journey"]'), null, { timeout: 90000 });
  await page.waitForFunction(() => ['running','error'].includes(document.documentElement.dataset.starhermit), null, { timeout: 180000 }).catch(() => {});
  await page.waitForTimeout(3000);
  await shot('title');
  const labels = async () => console.log('LABELS', JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('#starhermit-access [aria-label]')].map((e) => e.getAttribute('aria-label') + '|' + e.getAttribute('role') + '|' + Math.round(e.getBoundingClientRect().x) + ',' + Math.round(e.getBoundingClientRect().y) + ',' + Math.round(e.getBoundingClientRect().width) + ',' + Math.round(e.getBoundingClientRect().height)))));
  await labels();
  await click('Journey'); await shot('journey');
  await click('First Ford'); await page.waitForTimeout(800); await shot('board'); await labels();
  const board = page.locator(A + '[aria-label^="Assembly Vale board"]').first();
  const bb = await board.boundingBox(); console.log('board', JSON.stringify(bb));
  const cols = 6, rows = 4;
  const cell = async (x, y) => { await page.mouse.click(bb.x + bb.width * (x + .5) / cols, bb.y + bb.height * (y + .5) / rows); await page.waitForTimeout(250); };
  // impatient: first just run ticks
  await click('Run one tick'); await click('Run one tick'); await shot('ticks');
  await tryClick('Belt (place)');
  for (let x = 1; x <= 5; x++) { await cell(x, 0); if (x % 2 === 0) await shot('belt' + x); }
  await cell(5, 1); await shot('belts');
  await tryClick('Rotate');
  await cell(5, 0); await cell(5, 1); await shot('rotated');
  for (let i = 0; i < 6; i++) await click('Run one tick');
  await shot('run6');
  await tryClick('Auto-run');
  await page.waitForTimeout(6000); await shot('auto1');
  await page.waitForTimeout(8000); await shot('auto2');
  await page.waitForTimeout(15000); await shot('auto3'); await labels();
  // lose attempt: restart, do nothing, auto
  await tryClick('Restart round'); await page.waitForTimeout(500); await shot('restart');
  await tryClick('Auto-run');
  await page.waitForTimeout(25000); await shot('lose1');
  await page.waitForTimeout(25000); await shot('lose2'); await labels();
  await page.waitForTimeout(25000); await shot('lose3'); await labels();
} catch (e) { console.log('ERR', e.message.split('\n')[0]); await shot('error'); }
console.log('logs', JSON.stringify(logs.slice(0, 10)));
await close(); server.close();
