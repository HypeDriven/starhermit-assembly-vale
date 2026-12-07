// Desktop playtest: real UI via mouse/keyboard, screenshots to out/playtest/desktop/NN.png
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const out = join(dir, 'out/playtest/desktop'); mkdirSync(out, { recursive: true });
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
  if (parts.some((p) => p.startsWith('.') || p === '..') || ['tests', 'tools', 'node_modules', 'out'].includes(parts[0])) { res.writeHead(404).end(); return; }
  const file = join(dir, path);
  if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;
const { launchChrome } = await import(new URL('../../../tools/gpu-chrome.mjs', import.meta.url));
const { browser, close } = await launchChrome(chromium);
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const log = [];
page.on('console', (m) => { if (m.type() === 'error') log.push('console: ' + m.text()); });
page.on('pageerror', (e) => log.push('pageerror: ' + e.message));
let n = 0;
const shot = async (tag = '') => {
  await page.waitForFunction(() => document.documentElement.dataset.starhermit === 'running', null, { timeout: 30000 }).catch(() => {});
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
  n++; const f = join(out, String(n).padStart(2, '0') + '.png');
  const png = await page.screenshot({ timeout: 120000 });
  if (png.length < 20000) { // looks blank: try a raw CDP capture
    const c = await ctx.newCDPSession(page);
    const r = await c.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    writeFileSync(f, Buffer.from(r.data, 'base64')); log.push(`shot ${n}: page.screenshot ${png.length}b blank, used CDP`);
  } else writeFileSync(f, png);
};
const mirror = async () => page.evaluate(() => [...document.querySelectorAll('#starhermit-access *')].map((e) => (e.getAttribute('aria-label') || '') + '|' + (e.children.length ? '' : e.textContent.trim())).filter((s) => s !== '|').join('\n'));
const say = async (t) => { const m = await mirror(); log.push(`## ${t}\n${m}`); };
const press = async (name) => {
  const b = page.locator('#starhermit-access [role="button"]').filter({ visible: true }).and(page.locator(`[aria-label=${JSON.stringify(name)}]`)).first();
  await b.waitFor({ timeout: 15000 });
  const box = await b.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(600);
};
const key = async (k, wait = 150) => { await page.keyboard.press(k); await page.waitForTimeout(wait); };
try {
  await page.goto(url);
  await page.waitForFunction(() => { const s = document.getElementById('starhermit-status'); return s?.hidden && document.querySelector('#starhermit-access [aria-label="Journey"]'); }, null, { timeout: 90000 });
  await page.waitForFunction(() => ['running', 'error'].includes(document.documentElement.dataset.starhermit), null, { timeout: 180000 }).catch(() => {});
  await page.waitForTimeout(3000);
  await page.waitForTimeout(1000);
  await shot(); await say('title');
  await press('Journey'); await shot(); await say('journey');
  await press('First Ford'); await page.waitForTimeout(800); await shot(); await say('board');
  await key('KeyB');
  const status = async () => (await mirror()).split('\n').filter((l) => /^\|/.test(l) && !/^\|(Source|Belt|Machine|Exchange|Rock)/.test(l)).slice(-2).join(' / ').slice(0, 200);
  const sel = async () => { const m = (await mirror()).match(/Selected: \((\d+), (\d+)\)/); return m ? [Number(m[1]), Number(m[2])] : null; };
  const goto = async (x, y) => {
    for (let g = 0; g < 20; g++) {
      const p = await sel(); if (!p) return;
      if (p[0] === x && p[1] === y) return;
      await key(p[0] < x ? 'ArrowRight' : p[0] > x ? 'ArrowLeft' : p[1] < y ? 'ArrowDown' : 'ArrowUp', 80);
    }
  };
  const doAt = async (x, y, k, label) => { await goto(x, y); if (k) await key(k, 150); await key('Enter', 300); log.push(`${label} (${x},${y}): ` + await status()); };
  for (const [x, y] of [[2, 1], [3, 1], [4, 1], [5, 1], [6, 1], [6, 2]]) { await doAt(x, y, null, 'belt'); await shot(); }
  await doAt(6, 1, 'KeyR', 'rotate'); await shot();
  await key('KeyB');
  await say('after builds');
  for (let i = 0; i < 40; i++) {
    await key('Space', 200);
    if (i % 4 === 3) log.push('tick: ' + (await mirror()).split('\n').filter((l) => /Tick:|Contract|Score:|sold|Sold/i.test(l)).join(' / '));
    if (i % 6 === 5) await shot();
  }
  await say('after ticks'); await shot();
  await key('KeyA', 3000); await shot(); await say('auto');
  await page.waitForTimeout(8000); await shot(); await say('end');
} catch (e) { log.push('ERROR ' + e.message); await shot().catch(() => {}); }
writeFileSync(join(out, 'log.txt'), log.join('\n'));
console.log(log.join('\n'));
await close(); server.close();
