/**
 * The plate reader on the test plates — `npm run test:plates`.
 *
 * Serves the Android app's bundle (dist-native: run `npx vite build --mode native`
 * first), opens it in headless Edge/Chrome and reads every photo in
 * test-plates/ with the app's own reader (Tesseract + the plate network,
 * src/guard/offline/plateOcr.ts). Checks that the number is right, and above
 * all that a WRONG number is never filled in (verdict "read").
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..', '..');
const PLATES = path.join(root, 'test-plates');
const PORT = 4651;
const DEBUG = 9361;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-plates-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kids = [];
process.on('exit', () => kids.forEach((k) => k.kill()));

const exe = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => fs.existsSync(p));
kids.push(spawn(process.execPath, ['server/index.js'], { cwd: root, env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', WEB_DIR: path.join(root, 'dist-native'), DATA_DIR: path.join(tmp, 'data'), OPEN_BROWSER: '0', ADB_PATH: path.join(tmp, 'none') }, stdio: 'ignore' }));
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
await wait(`http://127.0.0.1:${PORT}/api/health`);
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
for (let i = 0; i < 60 && !(await evaluate('Boolean(window.__ppReadPlate)').catch(() => false)); i++) {
  // The reader module loads with the capture screen's code; sign in to load it.
  await sleep(500);
  if (i === 6) await evaluate(`(async () => { const set=(s,v)=>{const el=document.querySelector(s); if(!el) return; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,v); el.dispatchEvent(new Event('input',{bubbles:true}))}; set('#u','guard1'); set('#p','Astrikos2026'); document.querySelector('form')?.requestSubmit(); return true })()`).catch(() => {});
}

const want = (f) => {
  const m = /-(\d{1,2}|[A-Z]{1,2})-(\d{1,5})/.exec(f);
  return { code: m[1], number: m[2] };
};
// PLATES_CSV=path/to/list.csv (columns: path,code,number) reads those photos instead of test-plates/.
const listFile = process.env.PLATES_CSV;
const listed = listFile ? fs.readFileSync(listFile, 'utf8').trim().split(/\r?\n/).slice(1).map((l) => l.split(',')).map(([p, code, number]) => ({ p, code, number })) : null;
let wrongFilled = 0;
let numberRight = 0;
const files = listed ? listed.map((x) => x.p) : fs.readdirSync(PLATES).filter((f) => f.endsWith('.jpg')).sort();
console.log('');
for (const f of files) {
  const b64 = fs.readFileSync(listed ? f : path.join(PLATES, f)).toString('base64');
  const r = await evaluate(`(async () => { const b = await (await fetch('data:image/jpeg;base64,${b64}')).blob(); const t0 = performance.now(); const r = await window.__ppReadPlate(b); return { ...r, ms: Math.round(performance.now() - t0) }; })()`);
  const w = listed ? listed.find((x) => x.p === f) : want(f);
  const ok = r.number === w.number;
  if (ok) numberRight += 1;
  if (r.verdict === 'read' && !ok) wrongFilled += 1;
  console.log(`  ${ok ? 'ok ' : r.verdict === 'read' ? 'BAD' : '-- '} ${path.basename(f).padEnd(38)} ${r.verdict.padEnd(6)} ${(r.code || '·').padStart(2)} ${(r.number || '—').padEnd(6)} (want ${w.code} ${w.number})  ${r.ms} ms   ${r.raw ?? ''}`);
}
console.log(`\n  number right ${numberRight}/${files.length} · wrong number filled in: ${wrongFilled}\n`);
ws.close();
kids.forEach((k) => k.kill());
await sleep(800);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
} catch {
  /* the browser still holds its profile folder — the OS temp cleanup removes it */
}
process.exit(wrongFilled ? 1 : 0);
