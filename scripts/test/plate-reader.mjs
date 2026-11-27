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
import http from 'node:http';
import { spawn } from 'node:child_process';
import { unzipSync } from 'fflate';

const root = path.resolve(import.meta.dirname, '..', '..');
const PLATES = path.join(root, 'test-plates');
const PORT = 4651;
// A fresh port each run: a browser left over from an earlier run must never be reused
// (it would carry cached reader files and hide a missing one).
const DEBUG = 9400 + Math.floor(Math.random() * 500);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-plates-'));

/*
 * APK=release/ParkPatrol.apk reads with the files INSIDE the APK (assets/public),
 * not dist-native. The Android build changes files on the way in (it un-gzips
 * *.gz and renames them), so only this proves the reader starts on a phone.
 * scripts/android-build.mjs runs it after every build and fails the build if
 * either reader cannot start or plates stop being read.
 */
let webDir = path.join(root, 'dist-native');
if (process.env.APK) {
  webDir = path.join(tmp, 'apk-web');
  const files = unzipSync(fs.readFileSync(process.env.APK), { filter: (f) => f.name.startsWith('assets/public/') });
  for (const [name, data] of Object.entries(files)) {
    if (name.endsWith('/')) continue;
    const dest = path.join(webDir, name.slice('assets/public/'.length));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
  }
  console.log(`\n  reading with the files inside ${path.basename(process.env.APK)} (${Object.keys(files).length} files)`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kids = [];
process.on('exit', () => kids.forEach((k) => k.kill()));

const exe = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => fs.existsSync(p));
/* APK mode serves the files the way the app's WebView does (Capacitor's local server):
   a missing FILE is a 404 — never index.html, which a web server's SPA fallback would hide it behind. */
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png' };
if (process.env.APK)
  http
    .createServer((req, res) => {
      const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
      let file = path.join(webDir, rel);
      if (!rel || (!path.extname(rel) && !fs.existsSync(file))) file = path.join(webDir, 'index.html');
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return res.writeHead(404).end();
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(fs.readFileSync(file));
    })
    .listen(PORT, '127.0.0.1');
else kids.push(spawn(process.execPath, ['server/index.js'], { cwd: root, env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', WEB_DIR: webDir, DATA_DIR: path.join(tmp, 'data'), OPEN_BROWSER: '0', ADB_PATH: path.join(tmp, 'none') }, stdio: 'ignore' }));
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
await wait(`http://127.0.0.1:${PORT}/${process.env.APK ? '' : 'api/health'}`);
const { webSocketDebuggerUrl } = await (await wait(`http://127.0.0.1:${DEBUG}/json/version`)).json();
const ws = new WebSocket(webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) pending.get(m.id)(m);
  // The readers' own warnings (why one could not start) are printed with the results.
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type !== 'log') {
    const text = m.params.args.map((x) => x.value ?? x.description ?? '').join(' ');
    if (/plate|tesseract|onnx|ort/i.test(text)) console.log(`  [page ${m.params.type}] ${text.slice(0, 300)}`);
  }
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
await send('Runtime.enable', {}, sid);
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
// Both readers must START — a reader that silently fails reads nothing and fills nothing wrong.
const status = await evaluate(`window.__ppReaderStatus ? window.__ppReaderStatus() : { tesseract: 'unknown (build has no self-check)', net: 'unknown' }`);
console.log(`\n  text reader: ${status.tesseract} · plate network: ${status.net}`);
const files0 = await evaluate(`(async () => { const o = []; for (const u of ['/ocr/eng.traineddata.gz', '/ocr/eng.traineddata']) { const r = await fetch(u, { cache: 'no-store' }); o.push(u + ' ' + r.status + ' ' + (await r.arrayBuffer()).byteLength + ' B'); } return o.join(' · '); })()`);
console.log(`  language file: ${files0}`);
const startFailed = status.tesseract !== 'ready' || status.net !== 'ready';
let wrongFilled = 0;
let numberRight = 0;
let readErrors = 0;
const files = listed ? listed.map((x) => x.p) : fs.readdirSync(PLATES).filter((f) => f.endsWith('.jpg')).sort();
console.log('');
for (const f of files) {
  const b64 = fs.readFileSync(listed ? f : path.join(PLATES, f)).toString('base64');
  const r = await evaluate(`(async () => { const b = await (await fetch('data:image/jpeg;base64,${b64}')).blob(); const t0 = performance.now(); const r = await window.__ppReadPlate(b); return { ...r, ms: Math.round(performance.now() - t0) }; })()`).catch((e) => {
    readErrors += 1; // a read that throws is a failure, not a crash (the browser must still be closed below)
    return { verdict: 'error', code: '', number: '', ms: 0, raw: e.message.slice(0, 120) };
  });
  const w = listed ? listed.find((x) => x.p === f) : want(f);
  const ok = r.number === w.number;
  if (ok) numberRight += 1;
  if (r.verdict === 'read' && !ok) wrongFilled += 1;
  console.log(`  ${ok ? 'ok ' : r.verdict === 'read' ? 'BAD' : '-- '} ${path.basename(f).padEnd(38)} ${r.verdict.padEnd(6)} ${(r.code || '·').padStart(2)} ${(r.number || '—').padEnd(6)} (want ${w.code} ${w.number})  ${r.ms} ms   ${r.raw ?? ''}`);
}
console.log(`\n  number right ${numberRight}/${files.length} · wrong number filled in: ${wrongFilled}\n`);
// MIN_RIGHT (default: all test plates but one) catches a reader that starts but reads badly.
const minRight = Number(process.env.MIN_RIGHT ?? (listed ? 0 : files.length - 1));
const tooFew = numberRight < minRight;
if (startFailed) console.error('  FAIL: a plate reader did not start — the app would say "not available on this phone".\n');
if (readErrors) console.error(`  FAIL: ${readErrors} reads threw an error.
`);
if (tooFew) console.error(`  FAIL: only ${numberRight} plates read right (need ${minRight}).\n`);
await send("Browser.close").catch(() => {}); // closes every Edge process of this run (kill() alone left them running on Windows)
ws.close();
kids.forEach((k) => k.kill());
await sleep(800);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
} catch {
  /* the browser still holds its profile folder — the OS temp cleanup removes it */
}
process.exit(wrongFilled || startFailed || tooFew || readErrors ? 1 : 0);
