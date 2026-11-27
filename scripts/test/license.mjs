/**
 * The subscription / licence, end to end — `npm run test:license`.
 *
 * Serves the built app (dist-native) in headless Edge/Chrome and drives the real
 * licence code (src/guard/offline/license.ts) through window.__ppLicense:
 *   • a fresh install is active until the built-in date;
 *   • a genuine key (minted here with scripts/license-key.mjs) activates and sets its date;
 *   • a key for a past date reads as EXPIRED (new fines would be blocked);
 *   • a forged or garbled key is rejected and never changes the stored state.
 * Run `npx vite build --mode native` first. Needs licensing/ (the signing key).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..', '..');
const webDir = path.join(root, 'dist-native');
const PORT = 4652;
const DEBUG = 9500 + Math.floor(Math.random() * 400);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-lic-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kids = [];
process.on('exit', () => kids.forEach((k) => k.kill()));

if (!fs.existsSync(path.join(webDir, 'index.html'))) throw new Error('build first: npx vite build --mode native');
const mint = (date, note) => execFileSync(process.execPath, [path.join(root, 'scripts', 'license-key.mjs'), 'issue', date, note], { encoding: 'utf8' }).match(/PPL1\.\S+/)[0];

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png' };
http
  .createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
    let file = path.join(webDir, rel);
    if (!rel || (!path.extname(rel) && !fs.existsSync(file))) file = path.join(webDir, 'index.html');
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(fs.readFileSync(file));
  })
  .listen(PORT, '127.0.0.1');

const exe = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome'].find((p) => fs.existsSync(p));
kids.push(spawn(exe, ['--headless=new', `--remote-debugging-port=${DEBUG}`, `--user-data-dir=${path.join(tmp, 'profile')}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' }));
async function wait(url) {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return r;
    } catch {}
    await sleep(300);
  }
  throw new Error(`timeout ${url}`);
}
const { webSocketDebuggerUrl } = await (await wait(`http://127.0.0.1:${DEBUG}/json/version`)).json();
const ws = new WebSocket(webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) pending.get(m.id)(m);
};
const send = (method, params = {}, sessionId) =>
  new Promise((res) => {
    const i = ++id;
    pending.set(i, res);
    ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
const { result: t } = await send('Target.createTarget', { url: `http://127.0.0.1:${PORT}/` });
const { result: a } = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
const sid = a.sessionId;
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid);
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
  return r.result?.result?.value;
};
for (let i = 0; i < 60 && !(await evaluate('Boolean(window.__ppLicense)').catch(() => false)); i++) await sleep(500);

let failed = 0;
const check = (name, cond, got) => {
  console.log(`  ${cond ? 'ok ' : 'FAIL'} ${name}${cond ? '' : `  — got ${JSON.stringify(got)}`}`);
  if (!cond) failed += 1;
};
const lic = (expr) => evaluate(`window.__ppLicense.${expr}`);
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

console.log('');
await lic(`clear()`);
let s = await lic(`status()`);
check('fresh install is active on the built-in date', s.active && !s.keyed, s);

const good = mint('2027-06-30', 'test');
s = await lic(`apply(${JSON.stringify(good)})`);
check('a genuine key activates and sets its date', s && s.keyed && s.active && iso(s.expiry) === '2027-06-30', s);
s = await lic(`status()`);
check('the key persists across a reload of the status', s.keyed && iso(s.expiry) === '2027-06-30', s);

const past = mint('2020-01-01', 'expired');
s = await lic(`apply(${JSON.stringify(past)})`);
check('a key for a past date reads as expired (new fines blocked)', s && !s.active && s.daysLeft < 0, s);

const forged = good.slice(0, -6) + 'AAAAAA';
let before = await lic(`status()`);
let r = await lic(`apply(${JSON.stringify(forged)})`);
let after = await lic(`status()`);
check('a forged key is rejected', r === null, r);
check('a forged key does not change the stored state', JSON.stringify(before) === JSON.stringify(after), { before, after });

check('garbage is rejected', (await lic(`parse("not-a-key")`)) === null);
check('empty is rejected', (await lic(`parse("")`)) === null);

console.log(`\n  ${failed ? `${failed} FAILED` : 'all licence checks passed'}\n`);
await send('Browser.close').catch(() => {});
ws.close();
kids.forEach((k) => k.kill());
await sleep(500);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
} catch {}
process.exit(failed ? 1 : 0);
