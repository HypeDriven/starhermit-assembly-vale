// The packaged game in headless Chrome (playwright-core) at a desktop and a
// phone viewport: the loader starts the pinned engine and the player opens
// First Ford and advances a tick through the visible controls. Run after
// `npm run package` (the web runtime refuses files the index does not list).
//   node tests/browser.mjs [--shots DIR]
// The same server and environment filter as ~/games/tools/engine-web-smoke.mjs.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const shots = args.includes('--shots') ? resolve(args[args.indexOf('--shots') + 1]) : null;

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

const { launchChrome } = await import(new URL('../../tools/gpu-chrome.mjs', import.meta.url));
const { browser, gpu, close } = await launchChrome(chromium);
console.log(`# chrome on ${gpu}`);
let failed = false;
const views = [
  { name: 'desktop', viewport: { width: 1366, height: 768 } },
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 },
  { name: 'landscape', viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 },
];
try {
  for (const v of views.filter((view) => !process.env.AV_VIEW || view.name === process.env.AV_VIEW)) {
    const ctx = await browser.newContext({ viewport: v.viewport, isMobile: v.isMobile, hasTouch: v.hasTouch, deviceScaleFactor: v.deviceScaleFactor });
    const page = await ctx.newPage();
    const problems = [];
    let engineReady = false;
    const environment = /^No available adapters\.$|GL Driver Message|Audio output unavailable or replaced/;
    page.on('console', (m) => {
      // The engine releases the temporary context used to probe its WebGL adapter.
      if (!engineReady && m.text() === 'WebGL: CONTEXT_LOST_WEBGL: loseContext: context lost') return;
      if ((m.type() === 'error' || m.type() === 'warning') && !environment.test(m.text())) problems.push(`${m.type()}: ${m.text()}`);
    });
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('requestfailed', (r) => problems.push(`requestfailed: ${r.url()} ${r.failure()?.errorText}`));
    await page.goto(url, { waitUntil: 'load' });
    const started = await page.waitForFunction(() => {
      const s = document.getElementById('starhermit-status');
      return document.documentElement.dataset.starhermit === 'error' ||
        (s?.hidden && document.querySelector('#starhermit-access [aria-label="Journey"]'));
    }, null, { timeout: 60000 }).then(() => true, () => false);
    engineReady = started;
    const shot = async (name) => { if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: join(shots, `${v.name}-${name}.png`) }); } };
    await shot('title');
    async function press(name, next) {
      const button = page.locator('#starhermit-access [role="button"]').filter({ visible: true }).and(
        page.locator(`[aria-label=${JSON.stringify(name)}]`)).first();
      for (let attempt = 0; attempt < 3 && !(await next.isVisible()); attempt++) {
        await button.waitFor({ timeout: 10000 });
        // The controls' transparent accessibility mirror gives their on-screen bounds.
        const box = await button.boundingBox();
        if (!box) throw new Error(`No visible bounds for ${name}`);
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        if (v.hasTouch) await page.touchscreen.tap(x, y);
        else await page.mouse.click(x, y);
        await next.waitFor({ timeout: 2500 }).catch(() => {});
      }
      try {
        await next.waitFor({ timeout: 10000 });
      } catch {
        throw new Error(`No gameplay response after pressing ${name}`);
      }
    }
    try {
      const boardTick = page.locator('#starhermit-access [aria-label="Run one tick (Space)"]');
      await press('Journey', page.locator('#starhermit-access [aria-label="First Ford"]'));
      await press('First Ford', boardTick);
      await press('Run one tick (Space)', page.locator('#starhermit-access').getByText(/^Tick: 1\s*\/\s*120$/).first());
    } catch (error) {
      problems.push(`First Ford: ${String(error.message).split('\n')[0]}`);
    }
    await shot('game');
    const state = await page.evaluate(() => document.documentElement.dataset.starhermit ?? '');
    const errorText = state === 'error' ? await page.evaluate(() => document.querySelector('[role=alert]')?.textContent ?? '') : '';
    const ok = started && state !== 'error' && problems.length === 0;
    failed ||= !ok;
    console.log(`${ok ? 'ok' : 'not ok'} - ${v.name}: started=${started} state=${state || '-'}${errorText ? ` error="${errorText.trim()}"` : ''}`);
    for (const p of problems) console.log(`  ${p}`);
    await ctx.close();
  }
} finally {
  await close();
  server.close();
}
process.exit(failed ? 1 : 0);
